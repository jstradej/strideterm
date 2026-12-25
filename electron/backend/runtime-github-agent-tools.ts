import { scopedDevelopmentConnection } from "./runtime-utils.js";
import { deriveApiBaseUrl, normalizeConnectionInput as normalizeGH } from "./github-utils.js";
import { randomUUID } from "node:crypto";
import { ClientRequestError } from "./shared/client-request-error.js";
import { errorMessage } from "../shared/error-message.js";
import { connectionSecretRef } from "./shared/connection-secret.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { trimTrailingSlash } from "./shared/provider-utils.js";
import type { GitHubPullRequestLookup } from "../shared/github-pr-lookup.js";
import type { GitHubIssueSearchResult } from "../shared/github-issue.js";
import { withAgentReadMemo } from "./github-agent-read-memo.js";
import type { GitHubHandlerCtx, GitHubHandlerHelpers } from "./runtime-github-handlers.js";
import type { createGitHubPullRequestHandlers } from "./runtime-github-pull-requests.js";
import type { createGitHubIssueHandlers } from "./runtime-github-issues.js";

interface GitHubAgentToolCtx
  extends
    Pick<
      GitHubHandlerCtx,
      | "log"
      | "getState"
      | "github"
      | "credentialStore"
      | "getGitHubSettings"
      | "getGitHubConnections"
      | "getViewerProfileId"
    >,
    Pick<GitHubHandlerHelpers, "getViewerGitHubConnection" | "gitHubLookupConnectionScope" | "readGitHub"> {
  assertGitHubRepositoryScope: ReturnType<typeof createGitHubPullRequestHandlers>["assertGitHubRepositoryScope"];
  pullRequestCreations: ReturnType<typeof createGitHubPullRequestHandlers>["pullRequestCreations"];
  agentGitHubSession: (
    _connectionId: string,
    _windowId: string | undefined,
  ) => ReturnType<GitHubHandlerHelpers["getViewerGitHubConnection"]> & { profileId: string };
  scheduleAgentRefresh: ReturnType<typeof createGitHubIssueHandlers>["scheduleAgentRefresh"];
}

/** Internal MCP (agent) GitHub entry points, the connection check and the audit filter scope. */
export function createGitHubAgentToolHandlers(ctx: GitHubAgentToolCtx) {
  const {
    log,
    getState,
    github,
    credentialStore,
    getGitHubSettings,
    getGitHubConnections,
    getViewerProfileId,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    assertGitHubRepositoryScope,
    pullRequestCreations,
    agentGitHubSession,
    scheduleAgentRefresh,
  } = ctx;

  /** Looks a pull request up on the connection of the agent's profile and seeds it, so prKey based calls work. */
  async function agentLookupPullRequest(
    request: { connectionId: string; repository: string; number: number },
    windowId: string | undefined,
    // The writes that name the pull request by repository and number need no summary of its reviews and comments.
    { identityOnly = false }: { identityOnly?: boolean } = {},
  ) {
    const session = agentGitHubSession(request.connectionId, windowId);
    assertGitHubRepositoryScope(session.connection, request.repository);
    const scope = gitHubLookupConnectionScope(session.connection);
    const workspaces = getState().workspaces.filter(
      (workspace) => (workspace.profileId || "default") === session.profileId,
    );
    const { result, summary } = await readGitHub(session, () =>
      github.findPullRequestByReference(
        session.connection,
        session.token,
        `${request.repository}#${request.number}`,
        request.repository,
        workspaces,
        ...(identityOnly ? [{ identityOnly }] : []),
      ),
    );
    const assertCurrent = () => {
      const current = getViewerGitHubConnection(request.connectionId, windowId, session.profileId);
      if (current.token !== session.token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("The GitHub connection changed while the pull request was in use.");
    };
    assertCurrent();
    if (!identityOnly) {
      if (String(summary.connectionId || "") !== request.connectionId)
        throw new Error("GitHub did not return the pull request on the selected connection.");
      github.seedPullRequestSummary(result.prKey, summary);
    }
    return { ...session, prKey: result.prKey as string, result: result as GitHubPullRequestLookup, assertCurrent };
  }

  const gitHubDevelopmentCheckoutFlights = new Set<string>();

  // Testing and saving must use the same profile and destination checks before reading a saved PAT.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function checkConnection(connection: any, callerWindowProfileId: string) {
    const normalizedInput = normalizeGH(connection);
    const connectionId = String(normalizedInput.id || `gh-${randomUUID()}`);
    // The secret ref is derived from the id, never taken from the request
    // (shared/connection-secret.ts). An edit that sends no PAT may reuse the
    // stored one only while both hosts it is sent to are unchanged.
    const resolvedProfileId = connection.profileId || callerWindowProfileId || "default";
    if (callerWindowProfileId && resolvedProfileId !== callerWindowProfileId) {
      throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
    }
    const existingConnection = getGitHubSettings().connections?.find(
      (item: ReturnType<typeof getViewerGitHubConnection>["connection"]) => item.id === connectionId,
    );
    if (existingConnection && (existingConnection.profileId || "default") !== resolvedProfileId) {
      throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
    }
    const tokenRef = connectionSecretRef(connectionId);
    const sameHosts = (saved: { hostUrl?: string; apiBaseUrl?: string } | undefined) =>
      Boolean(saved) &&
      trimTrailingSlash(String(saved?.hostUrl || "https://github.com")) ===
        trimTrailingSlash(String(normalizedInput.hostUrl || "https://github.com")) &&
      trimTrailingSlash(String(saved?.apiBaseUrl || deriveApiBaseUrl(saved?.hostUrl))) ===
        trimTrailingSlash(String(normalizedInput.apiBaseUrl || deriveApiBaseUrl(normalizedInput.hostUrl)));
    const pat =
      String(connection.pat || "").trim() || (sameHosts(existingConnection) ? credentialStore.getSecret(tokenRef) : "");
    if (!pat) {
      throw new ClientRequestError(
        "A PAT is required: the stored one is reused only while the hosts are unchanged, so enter the PAT again.",
      );
    }
    const verification = await github.verifyConnection({ ...normalizedInput, pat });
    return {
      normalizedInput,
      connectionId,
      callerWindowProfileId,
      tokenRef,
      pat,
      verification,
      resolvedProfileId,
      sameHosts,
    };
  }

  /** A paired phone reads only the audit rows of its own profile's connections; other callers pass no viewer. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function scopeAuditFilters(filters: any, phoneViewerId?: string): any {
    if (!phoneViewerId) return filters;
    const profileId = getViewerProfileId(phoneViewerId);
    if (!profileId) throw new Error("The calling profile is no longer available.");
    const ids: string[] = getGitHubConnections(getState())
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((c: any) => (c.profileId || "default") === profileId)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((c: any) => String(c.id));
    if (filters?.connectionId && !ids.includes(String(filters.connectionId))) {
      throw new Error(
        `Cross-profile refused: GitHub connection ${String(filters.connectionId)} is not in profile ${profileId}.`,
      );
    }
    return { ...filters, connectionIds: ids };
  }

  async function githubQuickFixRead<T>(
    connectionId: string,
    windowId: string,
    action: (_connection: ReturnType<ReturnType<typeof scopedDevelopmentConnection>>) => Promise<T>,
  ): Promise<T> {
    const profileId = getViewerProfileId(windowId);
    if (!profileId) throw new Error("The calling profile is no longer available.");
    const read = scopedDevelopmentConnection(getState, "github", connectionId, profileId);
    const current = () => {
      if (getViewerProfileId(windowId) !== profileId) throw new Error("The calling profile changed.");
      return read();
    };
    const result = await github.withDevelopmentConnection(connectionId, current, () => action(current()));
    current();
    return result;
  }

  const api = {
    /**
     * What start-development needs of the destination (clone URL, default branch) and, with an issue, the identity
     * the workspace link pins. Both repositories must be inside the connection's scope; they may differ.
     */
    async agentResolveDevelopmentTarget(
      request: { connectionId: string; destinationRepository: string; issue?: { repository: string; number: number } },
      windowId?: string,
    ) {
      const session = agentGitHubSession(request.connectionId, windowId);
      assertGitHubRepositoryScope(session.connection, request.destinationRepository);
      if (request.issue) assertGitHubRepositoryScope(session.connection, request.issue.repository);
      // One repository read instead of paging the account's whole listing for a single destination.
      const destination = await readGitHub(session, () =>
        github.findQuickFixRepository(request.connectionId, request.destinationRepository),
      );
      if (!destination) throw new Error("The destination repository is not reachable with this connection.");
      let issueRef:
        { connectionId: string; repository: string; number: number; issueId: string; origin: string } | undefined;
      if (request.issue) {
        const origin = gitHubWorkItemOrigin(session.connection.hostUrl || "https://github.com");
        const result: GitHubIssueSearchResult = await readGitHub(session, () =>
          github.searchIssues(session.connection, session.token, {
            query: `${request.issue!.repository}#${request.issue!.number}`,
          }),
        );
        const issue = result.exact && result.issues.length === 1 ? result.issues[0] : undefined;
        if (!origin || !issue || issue.number !== request.issue.number)
          throw new Error("GitHub did not return the issue.");
        issueRef = {
          connectionId: request.connectionId,
          repository: issue.repository,
          number: issue.number,
          issueId: issue.id,
          origin,
        };
      }
      return {
        owner: destination.owner,
        repo: destination.name,
        remoteUrl: destination.remoteUrl,
        defaultBranch: destination.defaultBranch,
        issueRef,
      };
    },

    /** The pull request, its merge/check state and a bounded view of its review activity. */
    async agentGetPullRequest(
      request: { connectionId: string; repository: string; number: number },
      windowId?: string,
    ) {
      // The lookup, snapshot and detail layers each read the same pull request, reviews and checks. Inside this
      // call (and only this one) those identical reads are shared; guard re-reads stay live (github-agent-read-memo.ts).
      return withAgentReadMemo(async () => {
        const found = await agentLookupPullRequest(request, windowId);
        const workspaces = getState().workspaces.filter(
          (workspace) => (workspace.profileId || "default") === found.profileId,
        );
        const [snapshot, detail] = await Promise.all([
          readGitHub(found, () => github.getPullRequestActionSnapshot(found.prKey, { fresh: true })).catch(
            (error: unknown) => {
              log.warn("agent pull request snapshot unavailable", { err: errorMessage(error) });
              return null;
            },
          ),
          readGitHub(found, () => github.ensurePullRequestDetail(found.prKey, { workspaces, force: true })).catch(
            (error: unknown) => {
              log.warn("agent pull request detail unavailable", { err: errorMessage(error) });
              return null;
            },
          ),
        ]);
        found.assertCurrent();
        return { lookup: found.result, snapshot, detail: detail as Record<string, unknown> | null };
      });
    },

    async agentCommentPullRequest(
      request: { connectionId: string; repository: string; number: number; body: string },
      windowId?: string,
    ) {
      // A general comment needs the pull request's identity, not a summary of its reviews and comments, and not the
      // review detail load that a seeded summary would trigger inside addPullRequestComment.
      const found = await agentLookupPullRequest(request, windowId, { identityOnly: true });
      const [owner, repo] = request.repository.split("/");
      const receipt = await github.addPullRequestComment({
        prKey: found.prKey,
        body: request.body,
        viewerProfileId: getViewerProfileId(windowId),
        validatedIdentity: {
          connectionId: request.connectionId,
          owner,
          repo,
          number: request.number,
          repositoryId: found.result.repositoryId ?? "",
          nodeId: found.result.pullRequestNodeId,
          restId: found.result.pullRequestRestId,
        },
      });
      found.assertCurrent();
      scheduleAgentRefresh("agentCommentPullRequest");
      return { prKey: found.prKey, webUrl: found.result.webUrl, receipt: receipt ?? null };
    },

    /** Reads the pull request fresh, refuses what GitHub does not allow, then runs the action directly. */
    async agentPullRequestAction(
      request: {
        connectionId: string;
        repository: string;
        number: number;
        action: "merge" | "set_ready" | "close" | "reopen" | "enable_auto_merge" | "disable_auto_merge";
        mergeMethod?: "merge" | "squash" | "rebase";
        expectedHeadSha?: string;
      },
      windowId?: string,
    ) {
      const found = await agentLookupPullRequest(request, windowId);
      const snapshot = await readGitHub(found, () => github.getPullRequestActionSnapshot(found.prKey, { fresh: true }));
      found.assertCurrent();
      if (
        request.expectedHeadSha &&
        String(snapshot.source?.sha || "").toLowerCase() !== request.expectedHeadSha.toLowerCase()
      )
        throw new Error("The pull request head moved since it was read. Read it again before acting.");
      const outcome = await readGitHub(found, () =>
        github.executePullRequestAction({
          prKey: found.prKey,
          action: request.action,
          options: request.mergeMethod ? { mergeMethod: request.mergeMethod } : {},
          expectedSnapshot: snapshot,
        }),
      );
      scheduleAgentRefresh("agentPullRequestAction");
      return { prKey: found.prKey, webUrl: found.result.webUrl, snapshot, outcome };
    },

    /** Adds labels and assignees and requests reviewers, the same additions the UI makes (one verified write each). */
    async agentUpdatePullRequest(
      request: {
        connectionId: string;
        repository: string;
        number: number;
        addLabels?: string[];
        addAssignees?: string[];
        requestReviewers?: string[];
      },
      windowId?: string,
    ) {
      const found = await agentLookupPullRequest(request, windowId, { identityOnly: true });
      const { connection, token, assertCurrent } = found;
      const [owner, repo] = request.repository.split("/");
      const unique = (names: string[] | undefined) => [
        ...new Map((names || []).map((entry) => [entry.toLowerCase(), entry])).values(),
      ];
      const applied: Record<string, string[]> = {};
      const labels = unique(request.addLabels);
      if (labels.length) {
        const target = await readGitHub(found, () =>
          github.inspectPullRequestLabels(connection, token, owner, repo, request.number),
        );
        await readGitHub(found, () =>
          github.addPullRequestLabels(connection, token, owner, repo, request.number, target, labels, assertCurrent),
        );
        applied.labels = labels;
      }
      const assignees = unique(request.addAssignees);
      if (assignees.length) {
        const target = await readGitHub(found, () =>
          github.inspectPullRequestAssignees(connection, token, owner, repo, request.number),
        );
        await readGitHub(found, () =>
          github.addPullRequestAssignees(
            connection,
            token,
            owner,
            repo,
            request.number,
            target,
            assignees,
            assertCurrent,
          ),
        );
        applied.assignees = assignees;
      }
      for (const reviewer of unique(request.requestReviewers)) {
        const target = await readGitHub(found, () =>
          github.inspectWorkspaceReviewRequest(connection, token, owner, repo, request.number, reviewer),
        );
        await readGitHub(found, () =>
          github.requestWorkspacePullRequestReview(
            connection,
            token,
            owner,
            repo,
            request.number,
            target,
            assertCurrent,
          ),
        );
        (applied.reviewers ||= []).push(reviewer);
      }
      return { webUrl: found.result.webUrl, applied };
    },

    /** Opens a pull request from an already pushed branch, in a repository of the connection's scope. */
    async agentCreatePullRequest(
      request: {
        connectionId: string;
        repository: string;
        head: string;
        headRepository?: string;
        base: string;
        title: string;
        body: string;
        draft: boolean;
      },
      windowId?: string,
    ) {
      const session = agentGitHubSession(request.connectionId, windowId);
      assertGitHubRepositoryScope(session.connection, request.repository);
      if (request.headRepository) assertGitHubRepositoryScope(session.connection, request.headRepository);
      const [owner, repo] = request.repository.split("/");
      const fork =
        request.headRepository && request.headRepository.toLowerCase() !== request.repository.toLowerCase()
          ? { owner: request.headRepository.split("/")[0], repo: request.headRepository.split("/")[1] }
          : undefined;
      const lockKey = JSON.stringify([
        gitHubWorkItemOrigin(session.connection.hostUrl || "https://github.com"),
        request.repository.toLowerCase(),
        (request.headRepository || request.repository).toLowerCase(),
        request.head,
        request.base,
      ]);
      if (pullRequestCreations.has(lockKey))
        throw new Error("A pull request is already being created for these branches.");
      pullRequestCreations.add(lockKey);
      try {
        const receipt = await readGitHub(session, () =>
          github.createPullRequestForWorkspace({
            connectionId: request.connectionId,
            owner,
            repo,
            sourceBranch: request.head,
            ...(fork && { sourceRepository: fork }),
            targetBranch: request.base,
            title: request.title,
            description: request.body,
            isDraft: request.draft,
            workspaceProfileId: session.profileId,
            verifiedSession: { connection: session.connection, token: session.token },
          }),
        );
        scheduleAgentRefresh("agentCreatePullRequest");
        return receipt as { pullRequestNumber: number; url: string; title: string };
      } finally {
        pullRequestCreations.delete(lockKey);
      }
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixListRepos(payload: any, windowId?: string) {
      const read = () => github.listQuickFixRepositories(payload.connectionId, { fresh: true });
      return { repositories: await (windowId ? githubQuickFixRead(payload.connectionId, windowId, read) : read()) };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixListBranches(payload: any, windowId?: string) {
      const read = () => github.listQuickFixBranches(payload.connectionId, payload.owner, payload.repo);
      const scoped = (connection: ReturnType<ReturnType<typeof scopedDevelopmentConnection>>) => {
        assertGitHubRepositoryScope(connection, `${payload.owner}/${payload.repo}`);
        return read();
      };
      return { branches: await (windowId ? githubQuickFixRead(payload.connectionId, windowId, scoped) : read()) };
    },
  };
  return { api, gitHubDevelopmentCheckoutFlights, checkConnection, scopeAuditFilters };
}
