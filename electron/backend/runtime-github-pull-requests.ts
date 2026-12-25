import { exactGitHubRestId, gitHubPullRequestLockKeys } from "./github-utils.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { GitHubHttpError } from "./github-http-error.js";
import {
  GitHubPullRequestCreationUnconfirmed,
  resolveGitHubPullRequestReference,
  type GitHubManager,
} from "./github-manager.js";
import { createHash, randomUUID } from "node:crypto";
import { findWorkspace } from "./runtime-utils.js";
import { carryOverPrePrBaseline } from "../shared/review-source-identity.js";
import { errorMessage } from "../shared/error-message.js";
import { findOwnedConnection } from "./shared/connection-secret.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { parseGitHubRepositoryRemote, resolveGitHubTrackingSource } from "../shared/github-repository-remote.js";
import {
  gitHubWorkspacePullRequestChangeSchema,
  gitHubWorkspacePullRequestSchema,
  gitHubWorkspacePullRequestUrl,
  sameGitHubWorkspacePullRequest,
  type GitHubWorkspacePullRequest,
} from "../shared/github-workspace-pr.js";
import {
  githubPullRequestLookupSchema,
  githubStackBasePreviewSchema,
  githubStackRegistrationRetrySchema,
  githubPullRequestFollowSchema,
  githubClosedPullRequestsSchema,
  githubPullRequestSearchSchema,
  githubForkTargetSchema,
  githubPullRequestTemplateSchema,
  githubPullRequestCreationSchema,
  githubBranchListSchema,
  githubPullRequestLabelsSchema,
  githubPullRequestAssigneesSchema,
  githubPullRequestReviewerSchema,
  type GitHubPullRequestLookupRequest,
} from "./ipc-schemas.js";
import type {
  GitHubPullRequestLookup,
  GitHubPullRequestLabelsResult,
  GitHubPullRequestAssigneesResult,
  GitHubPullRequestReviewerResult,
  GitHubPullRequestLabelsRequest,
  GitHubConfirmedStackBase,
  GitHubPendingStackRegistration,
  GitHubStackBasePreview,
} from "../shared/github-pr-lookup.js";
import type { AppState, ReviewSourceRepository } from "../shared/types/state.js";
import type { GitHubHandlerCtx, GitHubHandlerHelpers } from "./runtime-github-handlers.js";

interface GitHubPullRequestCtx
  extends
    Pick<
      GitHubHandlerCtx,
      | "log"
      | "getState"
      | "store"
      | "github"
      | "git"
      | "azureReviewStore"
      | "getPayload"
      | "broadcastState"
      | "refreshGitHub"
      | "refreshGit"
      | "resolveGitWorkspace"
      | "getGitHubConnections"
      | "getViewerProfileId"
      | "assertWorkspaceInViewerProfile"
      | "operations"
    >,
    Pick<
      GitHubHandlerHelpers,
      | "resolveRootPath"
      | "resolveGitHubRepository"
      | "getViewerGitHubConnection"
      | "gitHubLookupConnectionScope"
      | "readGitHub"
    > {
  agentGitHubSession: (
    _connectionId: string,
    _windowId: string | undefined,
  ) => ReturnType<GitHubHandlerHelpers["getViewerGitHubConnection"]> & { profileId: string };
}

/** GitHub pull request handlers: lookup, follow, stacks, metadata and creation. */
export function createGitHubPullRequestHandlers(ctx: GitHubPullRequestCtx) {
  const {
    log,
    getState,
    store,
    github,
    git,
    azureReviewStore,
    getPayload,
    broadcastState,
    refreshGitHub,
    refreshGit,
    resolveGitWorkspace,
    getGitHubConnections,
    getViewerProfileId,
    assertWorkspaceInViewerProfile,
    resolveRootPath,
    resolveGitHubRepository,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    agentGitHubSession,
  } = ctx;

  async function submitGitHubPullRequest(
    request: Parameters<GitHubManager["createPullRequestForWorkspace"]>[0],
    journal: {
      profileId: string;
      workspaceId: string;
      creationKey: string;
      host: string;
      rootPath: string;
      account: string;
      accountId: string | undefined;
      stackRegistration?: GitHubPendingStackRegistration;
      assertCurrent: () => void;
    },
  ) {
    const operations = ctx.operations;
    if (!operations) {
      journal.assertCurrent();
      const result = await github.createPullRequestForWorkspace(request);
      journal.assertCurrent();
      return { result, stackRegistration: journal.stackRegistration };
    }
    const { profileId, workspaceId, creationKey, host, rootPath, account, accountId, assertCurrent } = journal;
    const idempotencyKey = JSON.stringify(["github-pr-create", gitHubWorkItemOrigin(host), creationKey]);
    const assertOwnership = (intent: Record<string, unknown>) => {
      const sameAccount = intent.accountId === undefined ? intent.account === account : intent.accountId === accountId;
      if (!sameAccount || intent.connectionId !== request.connectionId || intent.rootPath !== rootPath) {
        throw new Error(
          "A previous creation request used another checkout or account. Review it in GitHub before retrying.",
        );
      }
      if (
        (intent.targetRepositoryId !== undefined && intent.targetRepositoryId !== request.targetRepositoryId) ||
        (intent.sourceRepositoryId !== undefined && intent.sourceRepositoryId !== request.sourceRepository?.id)
      ) {
        throw new Error(
          "A previous creation request used a different GitHub repository identity. Review it in GitHub before retrying.",
        );
      }
    };
    let failed: unknown;
    const previous = operations.findByKey(profileId, workspaceId, idempotencyKey);
    if (
      previous &&
      !operations.isRunning(previous.operationId) &&
      (previous.artifacts.submissionStatus === "rejected" ||
        (previous.intent.submissionJournalVersion === 1 && previous.artifacts.submissionStatus === undefined))
    ) {
      assertOwnership(previous.intent);
      assertCurrent();
      await operations.discard(previous.operationId, profileId);
    }
    const { record, replayed } = await operations.accept(
      {
        kind: "github-pr-create",
        profileId,
        originWorkspaceId: workspaceId,
        idempotencyKey,
        inputHash: idempotencyKey,
        initialStep: "submitting",
        intent: {
          rootPath,
          connectionId: request.connectionId,
          accountId,
          submissionJournalVersion: 1,
          isDraft: request.isDraft ?? false,
          ...(request.targetRepositoryId && { targetRepositoryId: request.targetRepositoryId }),
          ...(request.sourceRepository?.id && { sourceRepositoryId: request.sourceRepository.id }),
        },
      },
      async (operation) => {
        let result;
        try {
          assertCurrent();
        } catch (error) {
          failed = error;
          await operation.update({ artifacts: { submissionStatus: "rejected" } });
          throw error;
        }
        await operation.update({ artifacts: { submissionStatus: "pending" } });
        try {
          assertCurrent();
        } catch (error) {
          failed = error;
          await operation.update({ artifacts: { submissionStatus: "rejected" } });
          throw error;
        }
        try {
          result = await github.createPullRequestForWorkspace(request);
        } catch (error) {
          failed = error;
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            await operation.update({ artifacts: { submissionStatus: "rejected" } });
          }
          throw new Error(
            error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408
              ? "GitHub refused to create the pull request."
              : "GitHub did not confirm pull request creation. Check the repository before discarding this operation.",
            { cause: error },
          );
        }
        await operation.update({
          artifacts: {
            submissionStatus: "confirmed",
            receipt: result,
            ...(journal.stackRegistration && {
              stackRegistration: {
                ...journal.stackRegistration,
                ...(result.nodeId && { pullRequestNodeId: result.nodeId }),
                ...(result.restId !== undefined && { pullRequestRestId: result.restId }),
                ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
                ...(result.sourceRepositoryId !== undefined && { sourceRepositoryId: result.sourceRepositoryId }),
              },
            }),
          },
        });
        return { pullRequestNumber: result.pullRequestNumber, url: result.url };
      },
    );
    if (!replayed) await operations.waitForCompletion(record.operationId);
    if (!replayed && failed !== undefined && record.artifacts.submissionStatus === "rejected") throw failed;
    if (operations.isRunning(record.operationId))
      throw new Error("A pull request is already being created for these branches.");
    assertOwnership(record.intent);
    assertCurrent();
    const receipt = z
      .object({
        pullRequestNumber: z.number().int().positive(),
        url: z.string(),
        title: z.string(),
        nodeId: z.string().min(1).max(500).optional(),
        restId: z.number().int().positive().optional(),
        sourceRepositoryId: z.number().int().positive().optional(),
        repositoryId: z
          .string()
          .regex(/^[1-9]\d*$/)
          .optional(),
      })
      .safeParse(record.artifacts.receipt).data;
    const expectedOrigin = gitHubWorkItemOrigin(host);
    const matchesReceiptUrl = (url: string, number: number) => {
      const parsed = URL.parse(url);
      return Boolean(
        parsed &&
        expectedOrigin &&
        gitHubWorkItemOrigin(parsed.href) === expectedOrigin &&
        parsed.pathname.toLowerCase() === `/${request.owner}/${request.repo}/pull/${number}`.toLowerCase(),
      );
    };
    const receiptMatches =
      record.artifacts.submissionStatus === "confirmed" &&
      record.status !== "failed" &&
      receipt &&
      matchesReceiptUrl(receipt.url, receipt.pullRequestNumber);
    const expectedDraft = receiptMatches
      ? undefined
      : typeof record.intent.isDraft === "boolean"
        ? record.intent.isDraft
        : request.isDraft;
    const observed = replayed
      ? await github.findOpenPullRequestForWorkspace({ ...request, isDraft: expectedDraft }).catch(() => null)
      : failed instanceof GitHubPullRequestCreationUnconfirmed
        ? failed.observed
        : null;
    assertCurrent();
    const verifiedObservation =
      observed &&
      matchesReceiptUrl(observed.url, observed.pullRequestNumber) &&
      (!receipt ||
        (matchesReceiptUrl(receipt.url, receipt.pullRequestNumber) &&
          observed.pullRequestNumber === receipt.pullRequestNumber &&
          (receipt.restId === undefined || observed.restId === receipt.restId) &&
          (receipt.repositoryId === undefined || observed.repositoryId === receipt.repositoryId) &&
          (receipt.sourceRepositoryId === undefined || observed.sourceRepositoryId === receipt.sourceRepositoryId) &&
          (!receipt.nodeId || observed.nodeId === receipt.nodeId)))
        ? observed
        : null;
    if (!receiptMatches || (replayed && !verifiedObservation)) {
      const repositoryUrl = new URL(`${request.owner}/${request.repo}/pulls`, `${host.replace(/\/+$/, "")}/`).href;
      const hint = verifiedObservation
        ? ` Open PR #${verifiedObservation.pullRequestNumber} matches these branches.`
        : "";
      return {
        recovery: {
          operationId: record.operationId,
          url: verifiedObservation?.url || repositoryUrl,
          summary: `GitHub did not confirm pull request creation.${hint} Check GitHub before clearing the creation record.`,
        },
      };
    }
    return {
      result: receipt,
      operationId: record.operationId,
      stackRegistration: record.artifacts.stackRegistration as GitHubPendingStackRegistration | undefined,
    };
  }

  function isGitHubRepositoryInScope(
    connection: ReturnType<typeof getViewerGitHubConnection>["connection"],
    slug: string,
  ): boolean {
    const repository = slug.toLowerCase();
    const owner = repository.split("/")[0];
    return (
      (!connection.repositoryFilters?.length ||
        connection.repositoryFilters.some(
          (name: unknown) => typeof name === "string" && name.toLowerCase() === repository,
        )) &&
      (!connection.ownerFilters?.length ||
        connection.ownerFilters.some((name: unknown) => typeof name === "string" && name.toLowerCase() === owner))
    );
  }

  function assertGitHubRepositoryScope(
    connection: ReturnType<typeof getViewerGitHubConnection>["connection"],
    slug: string,
  ) {
    if (!isGitHubRepositoryInScope(connection, slug))
      throw new Error("The repository is outside the configured GitHub scope.");
  }

  function getScopedActionsConnection(request: { connectionId: string; repository: string }, windowId?: string) {
    const profileId = getViewerProfileId(windowId) || "default";
    const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
    const scope = gitHubLookupConnectionScope(connection);
    assertGitHubRepositoryScope(connection, request.repository);
    return {
      connection,
      token,
      assertCurrent: () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("GitHub connection changed while loading Actions.");
        }
      },
    };
  }

  function resolveGitHubForkTarget(
    primary: ReturnType<typeof resolveGitHubRepository>,
    snapshot: { remotes?: Record<string, string>; upstream?: string },
    selection: unknown,
  ) {
    const parsed = githubForkTargetSchema.safeParse(selection);
    if (!parsed.success) throw new Error("Select the GitHub fork target again.");
    const { repository, sourceRepository, sourceBranch } = parsed.data;
    const remotes = Object.entries(snapshot.remotes || {}).filter(([name]) => !name.includes(":"));
    const tracking = resolveGitHubTrackingSource(snapshot, primary.host);
    if (
      !tracking ||
      tracking.branch !== sourceBranch ||
      `${tracking.source.owner}/${tracking.source.repo}`.toLowerCase() !== sourceRepository.toLowerCase()
    ) {
      throw new Error("The GitHub tracking branch changed. Review the pull request source.");
    }
    for (const [, remoteUrl] of remotes) {
      const target = parseGitHubRepositoryRemote(remoteUrl, primary.host);
      if (
        target &&
        `${target.owner}/${target.repo}`.toLowerCase() === repository.toLowerCase() &&
        repository.toLowerCase() !== sourceRepository.toLowerCase()
      ) {
        return {
          target: { ...primary, ...target, remoteUrl },
          source: tracking.source,
          sourceBranch,
          sourceRemoteUrl: tracking.remoteUrl,
        };
      }
    }
    throw new Error("The GitHub fork target must be a different configured remote on the same host.");
  }

  function stackBaseConfirmation(
    target: ReturnType<typeof resolveGitHubRepository>,
    rootPath: string,
    sourceBranch: string,
    targetBranch: string,
    profileId: string,
    accountId: string,
    base: GitHubConfirmedStackBase,
  ): string {
    return createHash("sha256")
      .update(JSON.stringify([target, rootPath, sourceBranch, targetBranch, profileId, accountId, base]))
      .digest("hex");
  }

  const rerunPreviews = new Map<string, { id: string; fingerprint: string; expiresAt: number }>();
  const pullRequestMetadataPreviews = new Map<string, { id: string; fingerprint: string; expiresAt: number }>();
  const stackRegistrations = new Set<string>();
  const pullRequestCreations = new Set<string>();

  async function updatePullRequestEntries(
    request: Omit<GitHubPullRequestLabelsRequest, "labels">,
    field: "labels" | "assignees" | "reviewer",
    entries: string[],
    windowId?: string,
    source?: "mobile",
  ) {
    if (source === "mobile") {
      if (!windowId?.startsWith("remote:") || !getViewerProfileId(windowId))
        throw new Error("Changing a GitHub pull request from a phone requires a mobile session bound to a profile.");
    } else if (!windowId || windowId.startsWith("remote:"))
      throw new Error("Update GitHub pull request metadata from the desktop.");
    const slot = JSON.stringify([windowId, field]);
    const workspace = resolveGitWorkspace(request.workspaceId);
    const profileId = workspace.profileId || "default";
    const url = URL.parse(request.pullRequestUrl);
    const match = url?.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)$/);
    const number = Number(match?.[3]);
    if (!url || !match || url.username || url.password || !Number.isSafeInteger(number))
      throw new Error("Choose a GitHub pull request before updating its metadata.");
    const [, owner, repo] = match;
    const repository = `${owner}/${repo}`;
    const resolve = () => {
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const liveWorkspace = resolveGitWorkspace(workspace.id);
      const root = resolveRootPath(liveWorkspace, request.rootPath ?? "");
      const snapshot = git.getSnapshot(workspace.id, root);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const primary = resolveGitHubRepository(liveWorkspace, snapshot);
      const host = gitHubWorkItemOrigin(primary.host);
      const configured = Object.entries(snapshot.remotes || {}).some(([name, remoteUrl]) => {
        if (name.includes(":") || typeof remoteUrl !== "string") return false;
        const remote = parseGitHubRepositoryRemote(remoteUrl, primary.host);
        return remote && `${remote.owner}/${remote.repo}`.toLowerCase() === repository.toLowerCase();
      });
      if (!host || url.origin !== host || request.connectionId !== primary.connectionId || !configured)
        throw new Error("The selected pull request is outside the configured GitHub remotes or account.");
      const session = getViewerGitHubConnection(primary.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(session.connection, repository);
      const linked = liveWorkspace.githubPullRequestLinks?.find(
        (link) =>
          link.rootPath === (root || liveWorkspace.cwd || "") &&
          sameGitHubWorkspacePullRequest(link, {
            connectionId: request.connectionId,
            origin: url.origin,
            repository,
            number,
          }),
      );
      const linkedIdentity = linked && JSON.stringify([linked.nodeId, linked.restId, linked.repositoryId]);
      return { root, session, linked, linkedIdentity, scope: gitHubLookupConnectionScope(session.connection) };
    };
    const initial = resolve();
    const { connection, token } = initial.session;
    const assertCurrent = () => {
      const current = resolve();
      if (
        current.root !== initial.root ||
        current.session.token !== token ||
        current.scope !== initial.scope ||
        current.linkedIdentity !== initial.linkedIdentity
      )
        throw new Error("The GitHub checkout or account changed. Review the change again.");
    };
    for (const [id, preview] of pullRequestMetadataPreviews)
      if (preview.expiresAt <= Date.now()) pullRequestMetadataPreviews.delete(id);
    const previous = pullRequestMetadataPreviews.get(slot);
    if (request.confirmation && previous?.id !== request.confirmation)
      throw new Error("The confirmation expired. Review the change again.");
    const names = [...new Map(entries.map((entry) => [entry.toLowerCase(), entry])).values()];
    const [identity, target] = await Promise.all([
      readGitHub(initial.session, () => github._getAuthenticatedUserIdentity(connection, token)),
      readGitHub(initial.session, () =>
        field === "labels"
          ? github.inspectPullRequestLabels(connection, token, owner, repo, number)
          : field === "assignees"
            ? github.inspectPullRequestAssignees(connection, token, owner, repo, number)
            : github.inspectWorkspaceReviewRequest(connection, token, owner, repo, number, names[0]),
      ),
    ]);
    assertCurrent();
    const repositoryId = field === "reviewer" ? target.revision[1]?.[3]?.toString() : target.repositoryId;
    if (
      (initial.linked?.restId !== undefined && target.id !== initial.linked.restId) ||
      (initial.linked?.nodeId !== undefined && target.nodeId !== initial.linked.nodeId) ||
      (initial.linked?.repositoryId !== undefined && repositoryId !== initial.linked.repositoryId)
    ) {
      throw new Error("The linked GitHub pull request identity changed. Refresh the workspace.");
    }
    if (!identity?.id || !identity.login) throw new Error("GitHub did not verify the selected account.");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          profileId,
          workspace.id,
          initial.root,
          initial.scope,
          initial.linkedIdentity,
          request.connectionId,
          token,
          url.origin,
          repository.toLowerCase(),
          number,
          target.id,
          target.nodeId,
          identity.id,
          identity.login.toLowerCase(),
          field,
          names,
          ...(field === "reviewer"
            ? [target.reviewer.id, target.reviewer.login.toLowerCase(), target.revision]
            : [target.repositoryId]),
        ]),
      )
      .digest("hex");
    if (!request.confirmation) {
      const confirmation = randomUUID();
      pullRequestMetadataPreviews.set(slot, { id: confirmation, fingerprint, expiresAt: Date.now() + 120_000 });
      return {
        kind: "preview" as const,
        confirmation,
        account: identity.login,
        repository,
        number,
        names: field === "reviewer" ? [target.reviewer.login as string] : names,
      };
    }
    if (
      !previous ||
      previous.expiresAt <= Date.now() ||
      pullRequestMetadataPreviews.get(slot) !== previous ||
      previous.fingerprint !== fingerprint
    )
      throw new Error(`The pull request, account or ${field} changed. Review the change again.`);
    pullRequestMetadataPreviews.delete(slot);
    await readGitHub(initial.session, () => {
      if (field === "labels") {
        return github.addPullRequestLabels(connection, token, owner, repo, number, target, names, assertCurrent);
      }
      if (field === "assignees") {
        return github.addPullRequestAssignees(connection, token, owner, repo, number, target, names, assertCurrent);
      }
      return github.requestWorkspacePullRequestReview(connection, token, owner, repo, number, target, assertCurrent);
    });
    assertCurrent();
    return { kind: "applied" as const, names: field === "reviewer" ? [target.reviewer.login as string] : names };
  }

  function getPendingStackRegistration(
    connectionId: string,
    profileId: string,
    target: {
      repository: string;
      number: number;
      webUrl: string;
      pullRequestNodeId?: string;
      pullRequestRestId?: number;
    },
    summary: Record<string, unknown>,
  ): GitHubPendingStackRegistration | undefined {
    if (!azureReviewStore?.getTrackedPullRequest) return undefined;
    const key = `${connectionId}:${target.repository.toLowerCase()}:${target.number}`;
    const tracked = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration;
    const repositoryId = exactGitHubRestId((summary.repository as { id?: unknown } | undefined)?.id);
    const sourceRepositoryId = exactGitHubRestId((summary.sourceRepository as { id?: unknown } | undefined)?.id);
    const matchesTarget = (registration: GitHubPendingStackRegistration) =>
      registration.profileId === profileId &&
      registration.origin === gitHubWorkItemOrigin(target.webUrl) &&
      (registration.repositoryId === undefined || registration.repositoryId === repositoryId) &&
      (registration.sourceRepositoryId === undefined ||
        String(registration.sourceRepositoryId) === sourceRepositoryId) &&
      (!registration.pullRequestNodeId || registration.pullRequestNodeId === target.pullRequestNodeId) &&
      (registration.pullRequestRestId === undefined || registration.pullRequestRestId === target.pullRequestRestId);
    if (tracked !== undefined) return tracked && matchesTarget(tracked) ? tracked : undefined;
    const matches = ctx.operations?.list(profileId).flatMap((record) => {
      if (
        record.kind !== "github-pr-create" ||
        record.intent.connectionId !== connectionId ||
        record.artifacts.submissionStatus !== "confirmed"
      ) {
        return [];
      }
      const receipt = record.artifacts.receipt as { url?: unknown; pullRequestNumber?: unknown } | undefined;
      const registration = record.artifacts.stackRegistration as GitHubPendingStackRegistration | undefined;
      return registration &&
        matchesTarget(registration) &&
        typeof receipt?.url === "string" &&
        receipt.url.toLowerCase() === target.webUrl.toLowerCase() &&
        receipt.pullRequestNumber === target.number
        ? [registration]
        : [];
    });
    return matches?.length === 1 ? matches[0] : undefined;
  }

  async function finishStackRegistration(
    connectionId: string,
    owner: string,
    repo: string,
    number: number,
    profileId: string,
    windowId: string | undefined,
    liveNodeId?: string | null,
    liveRestId?: number | null,
  ): Promise<{ status: "registered"; stackNumber: number } | { status: "pending" }> {
    const key = `${connectionId}:${owner.toLowerCase()}/${repo.toLowerCase()}:${number}`;
    const registration = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration as
      GitHubPendingStackRegistration | undefined;
    if (!registration || registration.profileId !== profileId) {
      throw new Error("No pending GitHub stack registration was found for this pull request.");
    }
    // Only a transient condition stays "pending" without a cause: another
    // registration of this PR in flight.
    // Every real failure throws, so the user-initiated retry reaches the toast
    // and strideterm.log (through handle()), and PR creation logs it.
    if (
      (liveNodeId !== undefined && registration.pullRequestNodeId && registration.pullRequestNodeId !== liveNodeId) ||
      (liveRestId !== undefined &&
        registration.pullRequestRestId !== undefined &&
        registration.pullRequestRestId !== liveRestId)
    ) {
      throw new Error("The GitHub pull request identity changed. Open the pull request again.");
    }
    const lockKeys = gitHubPullRequestLockKeys([registration.origin], `${owner}/${repo}`, number, {
      nodeId: registration.pullRequestNodeId ?? liveNodeId ?? undefined,
      restId: registration.pullRequestRestId ?? liveRestId ?? undefined,
    });
    if (lockKeys.some((key) => stackRegistrations.has(key))) return { status: "pending" };
    for (const lockKey of lockKeys) stackRegistrations.add(lockKey);
    try {
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, `${owner}/${repo}`);
      const scope = gitHubLookupConnectionScope(connection);
      const identity = await readGitHub({ connection, token }, () =>
        github._getAuthenticatedUserIdentity(connection, token),
      );
      if (
        identity?.id !== registration.accountId ||
        gitHubWorkItemOrigin(connection.hostUrl || "https://github.com") !== registration.origin
      ) {
        throw new Error("The GitHub stack registration belongs to another account.");
      }
      const assertCurrent = () => {
        const live = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (
          live.token !== token ||
          gitHubLookupConnectionScope(live.connection) !== scope ||
          azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration !== registration
        ) {
          throw new Error("The GitHub connection changed during stack registration.");
        }
      };
      assertCurrent();
      const stackNumber = await readGitHub({ connection, token }, () =>
        github.registerPullRequestInStack(connection, token, owner, repo, number, registration, assertCurrent),
      );
      if (
        !Number.isSafeInteger(stackNumber) ||
        stackNumber < 1 ||
        (registration.base.status === "append" && stackNumber !== registration.base.stackNumber)
      ) {
        throw new Error("GitHub did not confirm the expected stack for this pull request.");
      }
      await azureReviewStore.upsertTrackedPullRequest(key, { githubPendingStackRegistration: null }, assertCurrent);
      return { status: "registered", stackNumber };
    } finally {
      for (const lockKey of lockKeys) stackRegistrations.delete(lockKey);
    }
  }

  const api = {
    async searchGitHubPullRequests(payload: unknown, windowId?: string) {
      const { connectionId, ...search } = githubPullRequestSearchSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.searchPullRequestsByTitle(connection, token, search),
      );
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("GitHub connection changed while searching pull requests.");
      }
      return result;
    },

    async listGitHubClosedPullRequests(payload: unknown, windowId?: string) {
      const { connectionId, page } = githubClosedPullRequestsSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.listRecentlyClosedPullRequests(connection, token, page),
      );
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("GitHub connection changed while loading closed pull requests.");
      }
      return result;
    },

    async changeGitHubWorkspacePullRequest(payload: unknown, windowId?: string) {
      const request = gitHubWorkspacePullRequestChangeSchema.parse(payload);
      const { workspaceId, action, target } = request;
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const workspace = resolveGitWorkspace(workspaceId);
      const profileId = workspace.profileId || "default";
      const rootPath = resolveRootPath(workspace, request.rootPath ?? "");
      const checkoutPath = rootPath || workspace.cwd || "";
      const original = workspace.githubPullRequestLinks?.find((link) => link.rootPath === checkoutPath);
      if (action !== "link" && !sameGitHubWorkspacePullRequest(original, target))
        throw new Error("The linked pull request changed. Refresh the workspace.");
      if (action === "link" && original && !sameGitHubWorkspacePullRequest(original, target))
        throw new Error("Unlink the current pull request before linking another pull request to this checkout.");
      let next: GitHubWorkspacePullRequest | undefined;
      let assertCurrent = () => assertWorkspaceInViewerProfile(workspaceId, windowId);
      if (action !== "unlink") {
        const branches = action === "link" ? request : original;
        if (!branches) throw new Error("The linked pull request is unavailable.");
        const resolve = () => {
          assertWorkspaceInViewerProfile(workspaceId, windowId);
          const current = resolveGitWorkspace(workspaceId);
          const root = resolveRootPath(current, request.rootPath ?? "");
          const snapshot = git.getSnapshot(workspaceId, root);
          if (
            !snapshot?.available ||
            current.review?.prKey ||
            (current.profileId || "default") !== profileId ||
            (root || current.cwd || "") !== checkoutPath
          )
            throw new Error("Choose the original Git checkout before linking a pull request.");
          const primary = resolveGitHubRepository(current, snapshot);
          const tracking = resolveGitHubTrackingSource(snapshot, primary.host);
          const source = tracking?.source;
          const configured = Object.entries(snapshot.remotes || {}).some(([name, remoteUrl]) => {
            if (name.includes(":") || typeof remoteUrl !== "string") return false;
            const remote = parseGitHubRepositoryRemote(remoteUrl, primary.host);
            return remote && `${remote.owner}/${remote.repo}`.toLowerCase() === target.repository.toLowerCase();
          });
          if (
            !source ||
            tracking.branch !== branches.sourceBranch ||
            `${source.owner}/${source.repo}`.toLowerCase() !== branches.sourceRepository.toLowerCase() ||
            target.connectionId !== primary.connectionId ||
            target.origin !== gitHubWorkItemOrigin(primary.host) ||
            !configured
          )
            throw new Error("The GitHub tracking branch, target remote or account changed.");
          const session = getViewerGitHubConnection(target.connectionId, windowId, profileId);
          assertGitHubRepositoryScope(session.connection, target.repository);
          return { ...session, scope: gitHubLookupConnectionScope(session.connection), branch: snapshot.branch };
        };
        const session = resolve();
        assertCurrent = () => {
          const current = resolve();
          if (current.token !== session.token || current.scope !== session.scope || current.branch !== session.branch)
            throw new Error("The GitHub checkout or account changed while loading the pull request.");
        };
        const reference = gitHubWorkspacePullRequestUrl(target);
        const result = await readGitHub(session, () =>
          github.inspectWorkspacePullRequest(session.connection, session.token, reference),
        );
        assertCurrent();
        if (
          (original?.nodeId && result.nodeId !== original.nodeId) ||
          (original?.restId !== undefined && result.restId !== original.restId) ||
          (original?.repositoryId !== undefined && result.repositoryId !== original.repositoryId) ||
          (request.action === "link" && request.target.nodeId && result.nodeId !== request.target.nodeId)
        ) {
          throw new Error("The GitHub pull request identity changed. Refresh the workspace.");
        }
        if (
          result.number !== target.number ||
          result.repository.toLowerCase() !== target.repository.toLowerCase() ||
          result.webUrl.toLowerCase() !== reference.toLowerCase() ||
          (action === "link" && result.state !== "open") ||
          result.sourceRepository?.toLowerCase() !== branches.sourceRepository.toLowerCase() ||
          result.sourceBranch !== branches.sourceBranch ||
          result.targetBranch !== branches.targetBranch
        )
          throw new Error("The pull request no longer matches the verified repository and branches.");
        next = gitHubWorkspacePullRequestSchema.parse({
          ...target,
          ...(result.nodeId && { nodeId: result.nodeId }),
          ...(result.restId !== undefined && { restId: result.restId }),
          ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
          rootPath: checkoutPath,
          sourceRepository: result.sourceRepository,
          sourceBranch: result.sourceBranch,
          targetBranch: result.targetBranch,
          state: result.state,
          draft: result.draft,
          ...(result.checks ? { checks: result.checks } : {}),
        });
      }
      await store.mutate((draft: AppState) => {
        assertCurrent();
        const current = findWorkspace(draft, workspaceId);
        const links: GitHubWorkspacePullRequest[] = current?.githubPullRequestLinks || [];
        if (
          !current ||
          (current.profileId || "default") !== profileId ||
          JSON.stringify(links.find((link) => link.rootPath === checkoutPath)) !== JSON.stringify(original)
        )
          throw new Error("The linked pull request changed. Refresh the workspace.");
        current.githubPullRequestLinks = [
          ...links.filter((link) => link.rootPath !== checkoutPath),
          ...(next ? [next] : []),
        ];
      });
      broadcastState();
      return getPayload();
    },
    async lookupGitHubPullRequest(
      payload: GitHubPullRequestLookupRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubPullRequestLookup> {
      const {
        connectionId,
        reference,
        repository,
        includeStack,
        mergeRequestId,
        includeFiles,
        fileListPage,
        filePath,
        expectedHeadSha,
        expectedBaseSha,
        activityPage,
        reviewThread,
        expectedActivityNodeId,
        expectedActivityRestId,
        expectedDiffNodeId,
        expectedDiffRestId,
      } = githubPullRequestLookupSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const connectionScope = gitHubLookupConnectionScope(connection);
      const workspaces = getState().workspaces.filter((workspace) => (workspace.profileId || "default") === profileId);
      signal?.throwIfAborted();
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, repository || "", workspaces, {
          ...(includeStack && { includeStack }),
          ...(mergeRequestId && { mergeRequestId }),
          includeFiles,
          ...(fileListPage && { fileListPage }),
          filePath,
          expectedHeadSha,
          expectedBaseSha,
          activityPage,
          expectedActivityNodeId,
          expectedActivityRestId,
          expectedDiffNodeId,
          expectedDiffRestId,
          ...(reviewThread && { reviewThread }),
          ...(signal && { signal }),
        }),
      );
      signal?.throwIfAborted();
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== connectionScope) {
        throw new Error("GitHub connection changed while loading the pull request.");
      }
      if (
        activityPage !== undefined ||
        reviewThread ||
        mergeRequestId ||
        ((includeFiles || filePath) && !includeStack)
      ) {
        return result;
      }
      github.seedPullRequestSummary(result.prKey, summary);
      const canWorkHere =
        !windowId?.startsWith("remote:") &&
        result.state === "open" &&
        summary.role === "author" &&
        Boolean(summary.existingWorkspaceId && !summary.reviewWorkspaceId);
      const detail = canWorkHere ? { ...result, canWorkHere } : result;
      const pending = getPendingStackRegistration(connectionId, profileId, result, summary);
      return pending?.profileId === profileId && !windowId?.startsWith("remote:")
        ? {
            ...detail,
            stackRegistrationPending: true,
          }
        : detail;
    },

    async retryGitHubStackRegistration(payload: unknown, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Register GitHub stacks from the desktop.");
      const { connectionId, reference, expectedNodeId, expectedRestId } =
        githubStackRegistrationRetrySchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const { repo: repository, number } = resolveGitHubPullRequestReference(connection, reference);
      assertGitHubRepositoryScope(connection, repository);
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const live = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (live.token !== token || gitHubLookupConnectionScope(live.connection) !== scope) {
          throw new Error("The GitHub connection changed while loading the pending stack registration.");
        }
      };
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, "", [], {
          expectedDiffNodeId: expectedNodeId,
          expectedDiffRestId: expectedRestId,
        }),
      );
      assertCurrent();
      assertGitHubRepositoryScope(connection, result.repository);
      if (
        result.repository.toLowerCase() !== repository.toLowerCase() ||
        result.number !== number ||
        (expectedNodeId && result.pullRequestNodeId !== expectedNodeId) ||
        (expectedRestId !== undefined && result.pullRequestRestId !== expectedRestId)
      ) {
        throw new Error("The GitHub pull request identity changed. Open the pull request again.");
      }
      const [owner, repo] = result.repository.split("/");
      const key = `${connectionId}:${result.repository.toLowerCase()}:${result.number}`;
      const pending = getPendingStackRegistration(connectionId, profileId, result, summary);
      const tracked = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration;
      if (tracked && !pending) {
        throw new Error(
          "The pending GitHub stack registration no longer matches this pull request. Open the pull request again.",
        );
      }
      if (pending && tracked === undefined) {
        await azureReviewStore.upsertTrackedPullRequest(
          key,
          { connectionId, githubPendingStackRegistration: pending },
          () => {
            assertCurrent();
            if (azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration !== undefined) {
              throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
            }
          },
        );
      }
      assertCurrent();
      return finishStackRegistration(
        connectionId,
        owner,
        repo,
        result.number,
        profileId,
        windowId,
        result.pullRequestNodeId ?? null,
        result.pullRequestRestId ?? null,
      );
    },

    async setGitHubPullRequestFollow(payload: unknown, windowId?: string, source?: "mobile") {
      if (source === "mobile") {
        if (!windowId?.startsWith("remote:") || !getViewerProfileId(windowId))
          throw new Error("Following a pull request from a phone requires a mobile session bound to a profile.");
      } else if (windowId?.startsWith("remote:"))
        throw new Error("Manage followed GitHub pull requests from the desktop.");
      const { connectionId, reference, follow, expectedNodeId, expectedRestId } =
        githubPullRequestFollowSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      if (!follow) {
        const resolveAccount = () => findOwnedConnection(getGitHubConnections(getState()), connectionId, profileId);
        const connection = resolveAccount();
        if (!connection) throw new Error("The GitHub connection is unavailable.");
        const scope = gitHubLookupConnectionScope(connection);
        const assertCurrent = () => {
          const live = resolveAccount();
          if (
            (getViewerProfileId(windowId) || "default") !== profileId ||
            !live ||
            gitHubLookupConnectionScope(live) !== scope
          ) {
            throw new Error("The GitHub connection changed while removing the followed pull request.");
          }
        };
        await github.unfollowPullRequestByReference(
          connection,
          reference,
          expectedNodeId,
          assertCurrent,
          expectedRestId,
        );
        assertCurrent();
        return { followed: false };
      }
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const { repo: repository, number } = resolveGitHubPullRequestReference(connection, reference);
      assertGitHubRepositoryScope(connection, repository);
      const scope = gitHubLookupConnectionScope(connection);
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, "", [], {
          expectedDiffNodeId: expectedNodeId,
          expectedDiffRestId: expectedRestId,
        }),
      );
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("GitHub connection changed while verifying the pull request.");
        }
      };
      assertCurrent();
      if (
        result.repository?.toLowerCase() !== repository.toLowerCase() ||
        result.number !== number ||
        (expectedNodeId && result.pullRequestNodeId !== expectedNodeId) ||
        (expectedRestId !== undefined && result.pullRequestRestId !== expectedRestId)
      ) {
        throw new Error("The GitHub pull request identity changed. Open the pull request again.");
      }
      const repositoryId = exactGitHubRestId((summary?.repository as { id?: unknown } | undefined)?.id);
      const sourceRepositoryId = exactGitHubRestId((summary?.sourceRepository as { id?: unknown } | undefined)?.id);
      await github.setPullRequestFollow(connection, result, follow, assertCurrent, {
        repositoryId,
        sourceRepositoryId,
      });
      assertCurrent();
      return {
        followed: github.isPullRequestFollowed(
          connection,
          result.prKey,
          result.pullRequestNodeId ?? null,
          result.pullRequestRestId ?? null,
          { repositoryId, sourceRepositoryId },
        ),
      };
    },
    async githubListRemoteBranches(input: unknown, windowId?: string) {
      const request = githubBranchListSchema.parse(input);
      const resolveTarget = () => {
        const workspace = resolveGitWorkspace(request.workspaceId);
        assertWorkspaceInViewerProfile(workspace.id, windowId);
        const rootPath = resolveRootPath(workspace, request.rootPath);
        const snapshot = git.getSnapshot(workspace.id, rootPath);
        if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
        const primary = resolveGitHubRepository(workspace, snapshot);
        const target = request.githubForkTarget
          ? resolveGitHubForkTarget(primary, snapshot, request.githubForkTarget).target
          : primary;
        return { rootPath, target, profileId: workspace.profileId || "default" };
      };
      const selection = resolveTarget();
      const { connectionId, owner, repo } = selection.target;
      const session = getViewerGitHubConnection(connectionId, windowId, selection.profileId);
      const scope = gitHubLookupConnectionScope(session.connection);
      assertGitHubRepositoryScope(session.connection, `${owner}/${repo}`);
      const branches = await readGitHub(session, () => github.listRemoteBranches(connectionId, owner, repo, session));
      if (JSON.stringify(resolveTarget()) !== JSON.stringify(selection))
        throw new Error("The GitHub repository changed while loading the target branches.");
      const current = getViewerGitHubConnection(connectionId, windowId, selection.profileId);
      if (current.token !== session.token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("The GitHub connection changed while loading the target branches.");
      return { branches };
    },
    async githubUpdatePullRequestLabels(
      payload: unknown,
      windowId?: string,
      source?: "mobile",
    ): Promise<GitHubPullRequestLabelsResult> {
      const { labels, ...request } = githubPullRequestLabelsSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "labels", labels, windowId, source);
      return { ...result, labels: names };
    },
    async githubUpdatePullRequestAssignees(
      payload: unknown,
      windowId?: string,
      source?: "mobile",
    ): Promise<GitHubPullRequestAssigneesResult> {
      const { assignees, ...request } = githubPullRequestAssigneesSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "assignees", assignees, windowId, source);
      return { ...result, assignees: names };
    },
    async githubRequestPullRequestReviewer(
      payload: unknown,
      windowId?: string,
      source?: "mobile",
    ): Promise<GitHubPullRequestReviewerResult> {
      const { reviewer, ...request } = githubPullRequestReviewerSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "reviewer", [reviewer], windowId, source);
      return { ...result, reviewer: names[0] };
    },
    async githubGetPullRequestTemplate(payload: unknown, windowId?: string) {
      const request = githubPullRequestTemplateSchema.parse(payload);
      const resolve = () => {
        const workspace = resolveGitWorkspace(request.workspaceId);
        assertWorkspaceInViewerProfile(workspace.id, windowId);
        const root = resolveRootPath(workspace, request.rootPath ?? "");
        const snapshot = git.getSnapshot(workspace.id, root);
        if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
        const primary = resolveGitHubRepository(workspace, snapshot);
        const primaryUrl = new URL(`${primary.owner}/${primary.repo}`, `${primary.host.replace(/\/+$/, "")}/`).href;
        if (
          request.connectionId !== primary.connectionId ||
          request.expectedGitHubRepositoryUrl.toLowerCase() !== primaryUrl.toLowerCase()
        )
          throw new Error("The GitHub repository or account changed. Select the pull request template again.");
        const { target } = request.githubForkTarget
          ? resolveGitHubForkTarget(primary, snapshot, request.githubForkTarget)
          : { target: primary };
        const session = getViewerGitHubConnection(target.connectionId, windowId, workspace.profileId || "default");
        assertGitHubRepositoryScope(session.connection, `${target.owner}/${target.repo}`);
        return { root, target, session, scope: gitHubLookupConnectionScope(session.connection) };
      };
      const initial = resolve();
      const { session, target } = initial;
      const [file, listing] = await readGitHub(session, async () => {
        const results = await Promise.allSettled([
          github.getPullRequestTemplate(
            session.connection,
            session.token,
            target.owner,
            target.repo,
            request.templatePath,
          ),
          request.includeAlternatives && !request.templatePath
            ? github.listPullRequestTemplates(session.connection, session.token, target.owner, target.repo)
            : undefined,
        ]);
        for (const result of results) {
          if (result.status === "rejected" && result.reason instanceof GitHubHttpError && result.reason.status === 401)
            throw result.reason;
        }
        return results;
      });
      const current = resolve();
      if (
        current.root !== initial.root ||
        current.session.token !== session.token ||
        current.scope !== initial.scope ||
        JSON.stringify(current.target) !== JSON.stringify(target)
      )
        throw new Error("The GitHub checkout or account changed while loading the template.");
      if (listing.status === "rejected" && (file.status === "rejected" || !file.value)) throw listing.reason;
      const alternatives = listing.status === "fulfilled" ? listing.value : { paths: [], partial: true };
      if (file.status === "rejected" && !alternatives?.paths.length) throw file.reason;
      const template = file.status === "fulfilled" ? file.value : null;
      return { template, ...(alternatives && { alternatives }) };
    },
    async previewGitHubStackBase(payload: unknown, windowId?: string): Promise<GitHubStackBasePreview> {
      if (windowId?.startsWith("remote:")) throw new Error("Check GitHub stack bases from the desktop.");
      const request = githubStackBasePreviewSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const workspace = resolveGitWorkspace(request.workspaceId);
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const rootPath = resolveRootPath(workspace, request.rootPath ?? "");
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const sourceBranch = snapshot.branch;
      if (sourceBranch === request.targetBranch) return { status: "none" };
      const target = resolveGitHubRepository(workspace, snapshot);
      const { connection, token } = getViewerGitHubConnection(target.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, `${target.owner}/${target.repo}`);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.previewPullRequestStackBase(connection, token, target.owner, target.repo, request.targetBranch),
      );
      const identity =
        result.status === "create" || result.status === "append"
          ? await github._getAuthenticatedUserIdentity(connection, token)
          : null;
      const live = getViewerGitHubConnection(target.connectionId, windowId, profileId);
      const currentWorkspace = resolveGitWorkspace(request.workspaceId);
      assertWorkspaceInViewerProfile(currentWorkspace.id, windowId);
      const currentRoot = resolveRootPath(currentWorkspace, request.rootPath ?? "");
      const currentSnapshot = git.getSnapshot(currentWorkspace.id, currentRoot);
      if (
        live.token !== token ||
        gitHubLookupConnectionScope(live.connection) !== scope ||
        currentRoot !== rootPath ||
        !currentSnapshot?.available ||
        currentSnapshot.branch !== sourceBranch ||
        JSON.stringify(resolveGitHubRepository(currentWorkspace, currentSnapshot)) !== JSON.stringify(target)
      ) {
        throw new Error("The GitHub repository or checkout changed while checking the stack base.");
      }
      if (identity?.id && (result.status === "create" || result.status === "append")) {
        return {
          ...result,
          confirmation: stackBaseConfirmation(
            target,
            rootPath,
            sourceBranch,
            request.targetBranch,
            profileId,
            identity.id,
            result,
          ),
        };
      }
      return result;
    },
    async githubCreatePullRequest(input: unknown, windowId?: string) {
      const payload = githubPullRequestCreationSchema.parse(input);
      const workspace = resolveGitWorkspace(payload.workspaceId);
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const rootPath = resolveRootPath(workspace, payload.rootPath);
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const primary = resolveGitHubRepository(workspace, snapshot);
      const fork =
        payload.githubForkTarget === undefined
          ? undefined
          : resolveGitHubForkTarget(primary, snapshot, payload.githubForkTarget);
      const target = fork?.target ?? primary;
      const { connectionId, owner, repo, remoteUrl, host } = target;
      if (payload.expectedGitHubRepositoryUrl !== undefined) {
        const actualUrl = new URL(`${primary.owner}/${primary.repo}`, `${host.replace(/\/+$/, "")}/`).href;
        if (
          typeof payload.expectedGitHubRepositoryUrl !== "string" ||
          payload.expectedGitHubRepositoryUrl.toLowerCase() !== actualUrl.toLowerCase()
        ) {
          throw new Error("The GitHub repository changed. Review the target before creating the pull request.");
        }
        if (payload.connectionId && payload.connectionId !== connectionId) {
          throw new Error("The GitHub connection changed. Review the account before creating the pull request.");
        }
        if (payload.sourceBranch !== undefined && payload.sourceBranch !== snapshot.branch) {
          throw new Error(
            "The GitHub checkout branch changed. Review the source branch before creating the pull request.",
          );
        }
      }
      if (
        fork &&
        (payload.connectionId !== connectionId ||
          payload.sourceBranch !== snapshot.branch ||
          typeof payload.expectedGitHubRepositoryUrl !== "string" ||
          payload.stackBaseConfirmation !== undefined)
      ) {
        throw new Error("Review the GitHub checkout, account and fork target before creating the pull request.");
      }
      const sourceBranch = fork?.sourceBranch ?? (payload.sourceBranch || snapshot.branch);
      const localBranch = snapshot.branch;
      const profileId = workspace.profileId || "default";
      const initialSession = getViewerGitHubConnection(connectionId, windowId, profileId);
      assertGitHubRepositoryScope(initialSession.connection, `${owner}/${repo}`);
      const branches = [
        owner.toLowerCase(),
        repo.toLowerCase(),
        fork ? `${fork.source.owner}/${fork.source.repo}`.toLowerCase() : `${owner}/${repo}`.toLowerCase(),
        sourceBranch,
        payload.targetBranch,
      ];
      const creationKey = JSON.stringify([profileId, connectionId, ...branches]);
      const lockKey = JSON.stringify([gitHubWorkItemOrigin(host), ...branches]);
      if (pullRequestCreations.has(lockKey)) {
        throw new Error("A pull request is already being created for these branches.");
      }
      pullRequestCreations.add(lockKey);
      try {
        let stackRegistration:
          Awaited<ReturnType<typeof finishStackRegistration>> | { status: "not-saved" } | undefined;
        let registration: GitHubPendingStackRegistration | undefined;
        let verifiedSession: ReturnType<typeof getViewerGitHubConnection> | undefined;
        let targetRepositoryId: string | undefined;
        let reviewSourceRepository: ReviewSourceRepository | undefined;
        if (fork) {
          const before = initialSession;
          const scope = gitHubLookupConnectionScope(before.connection);
          const { targetRepositoryId: verifiedTargetId, ...source } = await readGitHub(before, () =>
            github.verifyPullRequestFork(before.connection, before.token, fork.source, fork.target),
          );
          targetRepositoryId = verifiedTargetId;
          const current = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            current.token !== before.token ||
            gitHubLookupConnectionScope(current.connection) !== scope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== localBranch ||
            JSON.stringify(
              resolveGitHubForkTarget(
                resolveGitHubRepository(liveWorkspace, liveSnapshot),
                liveSnapshot,
                payload.githubForkTarget,
              ),
            ) !== JSON.stringify(fork)
          )
            throw new Error("The GitHub checkout, account or fork target changed before creating the pull request.");
          verifiedSession = current;
          reviewSourceRepository = {
            ...source,
            name: fork.source.repo,
            fullName: `${fork.source.owner}/${fork.source.repo}`,
            remoteUrl: fork.sourceRemoteUrl,
            sameAsTarget: false,
          };
        }
        if (payload.stackBaseConfirmation !== undefined) {
          if (windowId?.startsWith("remote:")) throw new Error("Register GitHub stacks from the desktop.");
          if (
            typeof payload.stackBaseConfirmation !== "string" ||
            !/^[0-9a-f]{64}$/.test(payload.stackBaseConfirmation) ||
            !sourceBranch ||
            sourceBranch !== snapshot.branch ||
            sourceBranch === payload.targetBranch ||
            typeof payload.targetBranch !== "string"
          ) {
            throw new Error("Check the GitHub stack base before registering the new pull request.");
          }
          const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
          const scope = gitHubLookupConnectionScope(connection);
          const [base, identity] = await Promise.all([
            readGitHub({ connection, token }, () =>
              github.previewPullRequestStackBase(connection, token, owner, repo, payload.targetBranch),
            ),
            github._getAuthenticatedUserIdentity(connection, token),
          ]);
          if (
            !identity?.id ||
            (base.status !== "create" && base.status !== "append") ||
            payload.stackBaseConfirmation !==
              stackBaseConfirmation(target, rootPath, sourceBranch, payload.targetBranch, profileId, identity.id, base)
          ) {
            throw new Error("The GitHub stack base changed. Check it again before creating the pull request.");
          }
          const live = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            live.token !== token ||
            gitHubLookupConnectionScope(live.connection) !== scope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== sourceBranch ||
            JSON.stringify(resolveGitHubRepository(liveWorkspace, liveSnapshot)) !== JSON.stringify(target)
          ) {
            throw new Error("The GitHub connection or checkout changed before creating the pull request.");
          }
          verifiedSession = live;
          registration = {
            profileId,
            origin: gitHubWorkItemOrigin(host) || "",
            accountId: identity.id,
            sourceBranch,
            targetBranch: payload.targetBranch,
            base,
          };
        }
        const submissionSession = verifiedSession ?? initialSession;
        const submissionScope = gitHubLookupConnectionScope(submissionSession.connection);
        const assertCurrent = () => {
          const current = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            current.token !== submissionSession.token ||
            gitHubLookupConnectionScope(current.connection) !== submissionScope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== localBranch
          )
            throw new Error("The GitHub checkout or account changed during pull request creation.");
          const livePrimary = resolveGitHubRepository(liveWorkspace, liveSnapshot);
          const selected = fork
            ? resolveGitHubForkTarget(livePrimary, liveSnapshot, payload.githubForkTarget).target
            : livePrimary;
          if (JSON.stringify(selected) !== JSON.stringify(target))
            throw new Error("The GitHub repository changed during pull request creation.");
        };
        if (!fork) {
          assertCurrent();
          targetRepositoryId = await readGitHub(submissionSession, () =>
            github.verifyPullRequestRepository(submissionSession.connection, submissionSession.token, owner, repo),
          );
          assertCurrent();
        }
        let accountId = registration?.accountId;
        if (ctx.operations && !accountId) {
          const identity = await readGitHub(submissionSession, () =>
            github._getAuthenticatedUserIdentity(submissionSession.connection, submissionSession.token),
          );
          assertCurrent();
          if (!identity?.id) throw new Error("GitHub did not verify the account for pull request creation.");
          accountId = identity.id;
        }
        const submission = await submitGitHubPullRequest(
          {
            connectionId,
            owner,
            repo,
            sourceBranch,
            ...(fork && { sourceRepository: { ...fork.source, id: reviewSourceRepository?.id } }),
            ...(targetRepositoryId && { targetRepositoryId }),
            targetBranch: payload.targetBranch,
            title: payload.title,
            description: payload.description || "",
            isDraft: payload.isDraft || false,
            // Owner profile is the WORKSPACE's — the manager refuses connections
            // from other profiles with a clear pointer to the right one.
            workspaceProfileId: profileId,
            verifiedSession: submissionSession,
          },
          {
            profileId,
            workspaceId: workspace.id,
            creationKey,
            host,
            rootPath,
            account:
              submissionSession.connection.currentUserLogin?.toLowerCase() ||
              createHash("sha256").update(submissionSession.token).digest("hex"),
            accountId,
            stackRegistration: registration,
            assertCurrent,
          },
        );
        if (submission.recovery) return { result: { ok: false, ...submission.recovery }, payload: getPayload() };
        const { result, operationId } = submission;
        registration = submission.stackRegistration ?? registration;

        const registrationKey = `${connectionId}:${owner.toLowerCase()}/${repo.toLowerCase()}:${result.pullRequestNumber}`;
        if (registration) {
          const pending = {
            ...registration,
            ...(result.nodeId && { pullRequestNodeId: result.nodeId }),
            ...(result.restId !== undefined && { pullRequestRestId: result.restId }),
            ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
            ...(result.sourceRepositoryId !== undefined && { sourceRepositoryId: result.sourceRepositoryId }),
          };
          const current = azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration;
          try {
            if (current === undefined) {
              await azureReviewStore.upsertTrackedPullRequest(
                registrationKey,
                { connectionId, githubPendingStackRegistration: pending },
                () => {
                  assertCurrent();
                  if (
                    azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration !==
                    undefined
                  ) {
                    throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
                  }
                },
              );
            } else if (current !== null && !isDeepStrictEqual(current, pending)) {
              throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
            }
            if (current !== null) {
              assertCurrent();
              // The pull request exists; a registration failure must not fail
              // its creation. It stays pending for the inbox retry.
              try {
                stackRegistration = await finishStackRegistration(
                  connectionId,
                  owner,
                  repo,
                  result.pullRequestNumber,
                  profileId,
                  windowId,
                  result.nodeId ?? null,
                  result.restId ?? null,
                );
              } catch (error) {
                stackRegistration = { status: "pending" };
                log?.warn("GitHub stack registration failed after PR creation", {
                  prKey: registrationKey,
                  error: errorMessage(error),
                });
              }
            }
          } catch (error) {
            const saved = azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration;
            const status = isDeepStrictEqual(saved, pending) ? "pending" : "not-saved";
            stackRegistration = { status };
            log?.warn("Could not save the pending GitHub stack registration after PR creation", {
              prKey: registrationKey,
              status,
              error: errorMessage(error),
            });
          }
        }
        if (workspace.quickfix && result.pullRequestNumber) {
          const { createPullRequestKey: ghPrKey } = await import("./github-utils.js");
          const prKey = ghPrKey(connectionId, owner, repo, result.pullRequestNumber);
          const repository = {
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            remoteUrl,
          };
          const pullRequest = {
            id: result.pullRequestNumber,
            number: result.pullRequestNumber,
            ...(result.nodeId && { nodeId: result.nodeId }),
            ...(result.restId !== undefined && { restId: result.restId }),
            title: result.title || payload.title || "",
            status: "open",
            mergeStatus: "",
            url: result.url || "",
            webUrl: result.url || "",
            sourceRefName: sourceBranch,
            targetRefName: payload.targetBranch,
          };
          assertCurrent();
          await azureReviewStore.upsertTrackedPullRequest(
            prKey,
            { reviewWorkspaceId: workspace.id, lastSeenActivityAt: new Date().toISOString() },
            assertCurrent,
          );
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await store.mutate((draft: any) => {
            assertCurrent();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const ws = draft.workspaces.find((w: any) => w.id === workspace.id);
            if (ws) {
              ws.name = `${owner}/${repo} PR #${result.pullRequestNumber}`;
              const promoted = {
                ...(ws.review || {}),
                provider: "github",
                prKey,
                connectionId,
                hostUrl: ws.review?.hostUrl || "",
                parentWorkspaceId: ws.review?.parentWorkspaceId || ws.quickfix?.parentWorkspaceId || "",
                repository,
                ...(reviewSourceRepository && { sourceRepository: reviewSourceRepository }),
                pullRequest,
                role: "author",
                checkout: ws.review?.checkout || {
                  mode: "managed-worktree",
                  rootPath: rootPath || workspace.cwd,
                  cacheRepoPath: "",
                },
              };
              const sourceBaselineSha = carryOverPrePrBaseline(ws, promoted);
              ws.review = sourceBaselineSha ? { ...promoted, sourceBaselineSha } : promoted;
              ws.quickfix = null;
            }
          });
          github.seedPullRequestSummary(prKey, {
            connectionId,
            prKey,
            repository: { ...repository, ...(result.repositoryId && { id: result.repositoryId }) },
            ...(reviewSourceRepository && { sourceRepository: reviewSourceRepository }),
            pullRequest: { ...pullRequest, headSha: "" },
            role: "author",
            reviewWorkspaceId: workspace.id,
            lastRemoteActivityAt: new Date().toISOString(),
          });
        }

        // The pull request exists; the refreshes are background work. Awaiting
        // them could push a relay caller past the 30 s response limit. Both
        // broadcast through their "updated" events when they land.
        refreshGit(workspace.id).catch((error: unknown) => {
          log?.warn("Git refresh failed after GitHub PR creation", {
            workspaceId: workspace.id,
            error: errorMessage(error),
          });
        });
        refreshGitHub().catch((error: unknown) => {
          log?.warn("GitHub refresh failed after PR creation", {
            workspaceId: workspace.id,
            error: errorMessage(error),
          });
        });
        broadcastState();
        if (operationId && stackRegistration?.status !== "not-saved")
          await ctx.operations?.discard(operationId, profileId);
        return { result: { ...result, ...(stackRegistration && { stackRegistration }) }, payload: getPayload() };
      } finally {
        pullRequestCreations.delete(lockKey);
      }
    },
    // --- Internal MCP (agent) entry points; `windowId` is an agent viewer id. ---
    async agentListRepositories(connectionId: string, windowId?: string) {
      agentGitHubSession(connectionId, windowId);
      return github.listQuickFixRepositories(connectionId) as Promise<
        Array<{ fullName: string; owner: string; remoteUrl: string; defaultBranch: string }>
      >;
    },
  };
  return {
    api,
    isGitHubRepositoryInScope,
    assertGitHubRepositoryScope,
    getScopedActionsConnection,
    rerunPreviews,
    pullRequestCreations,
  };
}
