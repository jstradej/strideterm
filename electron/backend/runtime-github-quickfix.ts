import { z } from "zod";
import type { OperationRunner } from "./operation-registry.js";
import {
  resolveGitHubPullRequestReference,
  type GitHubQuickFixCheckout,
  type GitHubReservedQuickFixCheckout,
} from "./github-manager.js";
import { createHash } from "node:crypto";
import { markWorkspaceWorked, scopedDevelopmentConnection, type AcceptedQuickFixContext } from "./runtime-utils.js";
import { normalizeWorkspace } from "./default-state.js";
import { holdAgentTabs, type JiraDevelopmentAgent } from "../shared/jira-development.js";
import { isFullSha } from "../shared/review-source-identity.js";
import { writeGitHubIssueContext } from "./github-issue-context.js";
import type { DevelopmentWorkspaceLimit } from "./internal-mcp/github-mcp-api.js";
import { insertWorkspace } from "./workspace-order.js";
import { gitHubWorkItemOrigin, type GitHubWorkItem } from "../shared/github-work-item.js";
import { parseGitHubRepositoryRemote } from "../shared/github-repository-remote.js";
import {
  gitHubPullRequestIdentitySchema,
  gitHubDevelopmentPullRequestSchema,
  sameGitHubDevelopmentPullRequest,
} from "../shared/github-workspace-pr.js";
import { mirrorActivationIntoSlot } from "./shared/runtime-provider-guards.js";
import { githubIssueLinkSchema } from "./ipc-schemas.js";
import {
  gitHubProjectDraftIdentitySchema,
  sameGitHubProjectDraft,
  type SavedGitHubProject,
} from "../shared/github-project.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import type { GitHubHandlerCtx, GitHubHandlerHelpers } from "./runtime-github-handlers.js";
import type { createGitHubPullRequestHandlers } from "./runtime-github-pull-requests.js";
import type { createGitHubIssueHandlers } from "./runtime-github-issues.js";
import type { createGitHubAgentToolHandlers } from "./runtime-github-agent-tools.js";

interface GitHubQuickFixCtx
  extends
    Pick<
      GitHubHandlerCtx,
      | "log"
      | "getState"
      | "store"
      | "github"
      | "sessions"
      | "broadcastState"
      | "refreshGit"
      | "registerGitWorkspaces"
      | "ensureVisibleSession"
      | "getViewerProfileId"
      | "getViewerActiveWorkspaceId"
      | "mirrorRemoteViewerWorkspace"
      | "jiraResolveWorkItem"
      | "operations"
      | "startGitHubIssueAgent"
    >,
    Pick<GitHubHandlerHelpers, "getViewerGitHubConnection" | "gitHubLookupConnectionScope" | "readGitHub"> {
  assertGitHubRepositoryScope: ReturnType<typeof createGitHubPullRequestHandlers>["assertGitHubRepositoryScope"];
  getCurrentGitHubIssueConnection: ReturnType<typeof createGitHubIssueHandlers>["getCurrentGitHubIssueConnection"];
  resolveGitHubIssueWorkItem: ReturnType<typeof createGitHubIssueHandlers>["resolveGitHubIssueWorkItem"];
  gitHubDevelopmentCheckoutFlights: ReturnType<
    typeof createGitHubAgentToolHandlers
  >["gitHubDevelopmentCheckoutFlights"];
}

/** Creates a GitHub quick-fix or development workspace. */
export function createGitHubQuickFixHandlers(ctx: GitHubQuickFixCtx) {
  const {
    log,
    getState,
    store,
    github,
    sessions,
    broadcastState,
    refreshGit,
    registerGitWorkspaces,
    ensureVisibleSession,
    getViewerProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    assertGitHubRepositoryScope,
    getCurrentGitHubIssueConnection,
    resolveGitHubIssueWorkItem,
    gitHubDevelopmentCheckoutFlights,
  } = ctx;

  const resolveQuickFixWorkItem = (
    ref: { connectionId: string; issueId: string; issueKey: string },
    windowId?: string,
  ) => {
    if (!ctx.jiraResolveWorkItem) throw new Error("Linking a Jira issue is not available here.");
    return ctx.jiraResolveWorkItem(ref, windowId);
  };

  const api = {
    async githubQuickFixCreateWorkspace(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      payload: any,
      windowId?: string,
      accepted?: AcceptedQuickFixContext,
      // A separate argument, never part of the payload: it comes from the runtime, not from a client.
      limit?: DevelopmentWorkspaceLimit,
    ) {
      const state = getState();
      const callerProfileId = accepted?.profileId ?? (getViewerProfileId(windowId) || "");
      const workItem =
        accepted?.workItem ??
        (payload.jiraIssueRef ? await resolveQuickFixWorkItem(payload.jiraIssueRef, windowId) : undefined);
      const storeIssueContext = payload.storeGitHubIssueContext === true;
      const issueAgent = payload.githubIssueAgent as JiraDevelopmentAgent | undefined;
      if (issueAgent && (!storeIssueContext || !ctx.operations || !ctx.startGitHubIssueAgent)) {
        throw new Error("Choose to save the GitHub issue context before starting an agent.");
      }
      if (storeIssueContext && !payload.githubIssueRef) throw new Error("Choose a GitHub issue to save its context.");
      const issue = payload.githubIssueRef
        ? await resolveGitHubIssueWorkItem(payload.githubIssueRef, windowId, storeIssueContext)
        : undefined;
      const prSource = payload.githubPullRequestSource as { connectionId: string; reference: string } | undefined;
      let pullRequestRef: NonNullable<WorkspaceState["quickfix"]>["githubPullRequestSource"];
      let assertPrSourceCurrent: (() => void) | undefined;
      if (prSource) {
        if (issue || workItem || !callerProfileId || windowId?.startsWith("remote:")) {
          throw new Error("Start development from a pull request in a local desktop window.");
        }
        const { connection, token } = getViewerGitHubConnection(prSource.connectionId, windowId, callerProfileId);
        const { host, repo, number } = resolveGitHubPullRequestReference(connection, prSource.reference);
        assertGitHubRepositoryScope(connection, repo);
        const scope = gitHubLookupConnectionScope(connection);
        assertPrSourceCurrent = () => {
          const current = getViewerGitHubConnection(prSource.connectionId, windowId, callerProfileId);
          if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
            throw new Error("GitHub connection changed while loading the pull request.");
          }
        };
        const { result: pullRequest } = await readGitHub({ connection, token }, () =>
          github.findPullRequestByReference(connection, token, prSource.reference, "", []),
        );
        assertPrSourceCurrent();
        const origin = gitHubWorkItemOrigin(pullRequest.webUrl);
        if (origin !== host.origin || pullRequest.number !== number) {
          throw new Error("GitHub did not return the selected pull request.");
        }
        assertGitHubRepositoryScope(connection, pullRequest.repository);
        pullRequestRef = gitHubDevelopmentPullRequestSchema.parse({
          connectionId: prSource.connectionId,
          origin,
          repository: pullRequest.repository.toLowerCase(),
          number: pullRequest.number,
          nodeId: pullRequest.pullRequestNodeId,
          restId: pullRequest.pullRequestRestId,
        });
      }
      const draftSource = payload.githubProjectDraftSource as
        | {
            connectionId: string;
            projectId: string;
            viewId?: string;
            itemId: string;
          }
        | undefined;
      let draftRef: NonNullable<WorkspaceState["quickfix"]>["githubProjectDraftSource"];
      let assertDraftSourceCurrent: (() => void) | undefined;
      if (draftSource) {
        if (issue || workItem || prSource || !callerProfileId || windowId?.startsWith("remote:")) {
          throw new Error("Start development from a project draft in a local desktop window.");
        }
        const { connection, token } = getViewerGitHubConnection(draftSource.connectionId, windowId, callerProfileId);
        const scope = gitHubLookupConnectionScope(connection);
        const findProject = (projects: SavedGitHubProject[] | undefined) =>
          projects?.find(
            ({ projectId, viewId }) => projectId === draftSource.projectId && viewId === draftSource.viewId,
          );
        const project = findProject(connection.projects);
        if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
        const { accountId, url } = project;
        assertDraftSourceCurrent = () => {
          const current = getViewerGitHubConnection(draftSource.connectionId, windowId, callerProfileId);
          const saved = findProject(current.connection.projects);
          if (
            !saved ||
            saved.accountId !== accountId ||
            saved.url !== url ||
            current.token !== token ||
            gitHubLookupConnectionScope(current.connection) !== scope
          ) {
            throw new Error("The GitHub project connection changed while verifying the draft.");
          }
        };
        await readGitHub({ connection, token }, () =>
          github.verifyProjectDraftCard(connection, token, project, draftSource.itemId),
        );
        assertDraftSourceCurrent();
        draftRef = gitHubProjectDraftIdentitySchema.parse({
          connectionId: draftSource.connectionId,
          origin: gitHubWorkItemOrigin(url),
          projectId: draftSource.projectId,
          itemId: draftSource.itemId,
        });
      }
      const flightKeys: string[] = [];
      let existingWorkspaceId: string | undefined;
      let destinationOrigin: string | undefined;
      let assertDestinationCurrent: (() => void) | undefined;
      const repository = `${payload.owner}/${payload.repo}`.toLowerCase();
      function matchesCheckout(workspace: WorkspaceState): boolean {
        const quickfix = workspace.quickfix;
        if (
          !destinationOrigin ||
          !quickfix ||
          (workspace.profileId || "default") !== callerProfileId ||
          quickfix.branchName !== payload.newBranchName
        )
          return false;
        const remote = parseGitHubRepositoryRemote(quickfix.remoteUrl, destinationOrigin);
        return Boolean(remote && `${remote.owner}/${remote.repo}`.toLowerCase() === repository);
      }
      const sourceIssueRef = issue?.item.ref;
      const matchesSourceIssue = (ref: GitHubWorkItem["ref"]) =>
        !!sourceIssueRef &&
        ref.origin === sourceIssueRef.origin &&
        ref.connectionId === sourceIssueRef.connectionId &&
        ref.issueId === sourceIssueRef.issueId &&
        ref.number === sourceIssueRef.number;
      function canResume(workspace: WorkspaceState): boolean {
        return Boolean(
          !workItem &&
          matchesCheckout(workspace) &&
          workspace.quickfix?.connectionId === payload.connectionId &&
          workspace.quickfix?.baseBranch === payload.baseBranch &&
          (issue
            ? workspace.githubWorkItems?.some(({ ref }) => matchesSourceIssue(ref))
            : pullRequestRef
              ? sameGitHubDevelopmentPullRequest(workspace.quickfix?.githubPullRequestSource, pullRequestRef)
              : draftRef && sameGitHubProjectDraft(workspace.quickfix?.githubProjectDraftSource, draftRef)),
        );
      }
      if (issue || pullRequestRef || draftRef) {
        const { connection, assertCurrent } = getCurrentGitHubIssueConnection(payload.connectionId, windowId);
        const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
        if (!origin || !callerProfileId) throw new Error("The destination GitHub repository is unavailable.");
        destinationOrigin = origin;
        assertDestinationCurrent = assertCurrent;
        const owner = repository.split("/")[0];
        if (
          (connection.repositoryFilters?.length &&
            !connection.repositoryFilters.some(
              (name: unknown) => typeof name === "string" && name.toLowerCase() === repository,
            )) ||
          (connection.ownerFilters?.length &&
            !connection.ownerFilters.some((name: unknown) => typeof name === "string" && name.toLowerCase() === owner))
        ) {
          throw new Error("The destination repository is outside the configured GitHub scope.");
        }
        const sourceOrigin = issue?.item.ref.origin || pullRequestRef?.origin || draftRef?.origin;
        const sourceRepository = issue?.item.ref.repository || pullRequestRef?.repository;
        if (
          (origin !== sourceOrigin || (sourceRepository && repository !== sourceRepository.toLowerCase())) &&
          payload.confirmDifferentRepository !== true
        ) {
          throw new Error("Confirm the destination repository differs from the source repository.");
        }
        const existing = getState().workspaces.find(matchesCheckout);
        if (existing) {
          if (!canResume(existing)) {
            throw new Error(
              `This branch already has a workspace named "${existing.name}". Open that workspace or choose another branch name.`,
            );
          }
          if (storeIssueContext && !existing.quickfix?.hasGitHubIssueContext) {
            throw new Error(
              "This workspace was created without the issue context. Choose a new branch to save a copy.",
            );
          }
          limit?.(existing, true);
          existingWorkspaceId = existing.id;
        }
        if (issue) {
          flightKeys.push(
            JSON.stringify([
              callerProfileId,
              issue.item.ref.origin,
              issue.item.ref.connectionId,
              issue.item.ref.issueId,
            ]),
          );
        }
        flightKeys.push(JSON.stringify([callerProfileId, origin, repository, payload.newBranchName]));
        if (flightKeys.some((key) => gitHubDevelopmentCheckoutFlights.has(key))) {
          throw new Error("A workspace is already being created for this issue or branch.");
        }
        issue?.assertCurrent();
        assertPrSourceCurrent?.();
        assertDraftSourceCurrent?.();
        assertCurrent();
        for (const key of flightKeys) gitHubDevelopmentCheckoutFlights.add(key);
      }
      function recoverableCheckout(artifacts: Record<string, unknown> | undefined) {
        const confirmed = artifacts?.checkout as Partial<GitHubQuickFixCheckout> | undefined;
        if (typeof confirmed?.rootPath === "string" && typeof confirmed.cacheRepoPath === "string") {
          return { rootPath: confirmed.rootPath, cacheRepoPath: confirmed.cacheRepoPath };
        }
        const reserved = artifacts?.reservedCheckout as Partial<GitHubReservedQuickFixCheckout> | undefined;
        if (
          typeof reserved?.rootPath === "string" &&
          typeof reserved.cacheRepoPath === "string" &&
          isFullSha(reserved.expectedHeadSha)
        ) {
          return {
            rootPath: reserved.rootPath,
            cacheRepoPath: reserved.cacheRepoPath,
            expectedHeadSha: reserved.expectedHeadSha,
          };
        }
      }
      const saveWorkspace = async ({
        recoverCheckout,
        recordCheckout,
        reserveCheckout,
      }: {
        recoverCheckout?: GitHubQuickFixCheckout & { expectedHeadSha?: string };
        reserveCheckout?: (_checkout: GitHubReservedQuickFixCheckout) => Promise<void>;
        recordCheckout?: (_checkout: GitHubQuickFixCheckout) => Promise<void>;
      } = {}) => {
        const assertCheckoutCurrent = () => {
          accepted?.development?.assertCurrent();
          issue?.assertCurrent();
          assertPrSourceCurrent?.();
          assertDraftSourceCurrent?.();
          assertDestinationCurrent?.();
        };
        assertCheckoutCurrent();
        const create = () =>
          github.openQuickFixWorkspace({
            state,
            connectionId: payload.connectionId,
            owner: payload.owner,
            repo: payload.repo,
            remoteUrl: payload.remoteUrl,
            baseBranch: payload.baseBranch,
            newBranchName: payload.newBranchName,
            callerProfileId,
            ...(payload.initialCommit === true && { initialCommit: true }),
            ...((issue || pullRequestRef || draftRef || accepted?.development) && { refuseExistingWorktree: true }),
            ...(accepted?.development && { assertCurrent: accepted.development.assertCurrent }),
            ...(recoverCheckout && { recoverCheckout }),
            ...(reserveCheckout && {
              reserveCheckout: async (checkout: GitHubReservedQuickFixCheckout) => {
                assertCheckoutCurrent();
                await reserveCheckout(checkout);
                assertCheckoutCurrent();
              },
            }),
          });
        const createScoped = () => {
          const resolveConnection = scopedDevelopmentConnection(
            getState,
            "github",
            payload.connectionId,
            callerProfileId,
          );
          const current = () => {
            const connection = resolveConnection();
            assertGitHubRepositoryScope(connection, repository);
            if (payload.remoteUrl) {
              const remote = parseGitHubRepositoryRemote(payload.remoteUrl, connection.hostUrl || "https://github.com");
              if (!remote || `${remote.owner}/${remote.repo}`.toLowerCase() !== repository) {
                throw new Error("The destination URL does not match the authorized GitHub repository.");
              }
            }
            return connection;
          };
          current();
          return github.withDevelopmentConnection(payload.connectionId, current, create);
        };
        const created = existingWorkspaceId ? undefined : await (accepted?.development ? createScoped() : create());
        const newWorkspace = created ? normalizeWorkspace(created.workspace) : undefined;
        const workspaceId = existingWorkspaceId || newWorkspace?.id;
        if (!workspaceId) throw new Error("The development workspace is unavailable.");
        const checkout = newWorkspace?.review?.checkout;
        if (recordCheckout && checkout?.mode === "managed-worktree" && checkout.rootPath && checkout.cacheRepoPath) {
          await recordCheckout({ rootPath: checkout.rootPath, cacheRepoPath: checkout.cacheRepoPath });
        }
        if (storeIssueContext && issue && newWorkspace?.quickfix) {
          if (!newWorkspace.cwd || checkout?.mode !== "managed-worktree" || checkout.rootPath !== newWorkspace.cwd) {
            throw new Error("The new worktree could not be verified for the issue context.");
          }
          issue.assertCurrent();
          await writeGitHubIssueContext(
            newWorkspace.cwd,
            async (args) => (await github.runGit(newWorkspace.cwd, args)).stdout,
            issue.issue,
          );
          newWorkspace.quickfix.hasGitHubIssueContext = true;
        }
        await store.mutate((draft: AppState) => {
          assertCheckoutCurrent();
          const workspace = newWorkspace || draft.workspaces.find((workspace) => workspace.id === workspaceId);
          if (!workspace || (!newWorkspace && !canResume(workspace))) {
            throw new Error("The existing development workspace changed. Open the source again.");
          }
          if (pullRequestRef && workspace.quickfix) workspace.quickfix.githubPullRequestSource = pullRequestRef;
          if (!newWorkspace && issue && workspace.githubWorkItems) {
            workspace.githubWorkItems = workspace.githubWorkItems.map((item) =>
              matchesSourceIssue(item.ref) ? issue.item : item,
            );
          }
          if (newWorkspace) {
            accepted?.development?.prepareWorkspace(workspace);
            if (workItem) workspace.workItems = [workItem];
            if (issue) workspace.githubWorkItems = [issue.item];
            if (draftRef && workspace.quickfix) workspace.quickfix.githubProjectDraftSource = draftRef;
            if (payload.holdAgentTabs === true || issue || pullRequestRef || draftRef)
              workspace.panels = holdAgentTabs(workspace.panels);
            limit?.(workspace, false);
            insertWorkspace(draft.workspaces, workspace, getViewerActiveWorkspaceId(windowId));
            // Creating a quickfix workspace IS work (V2 plan allowlist).
            markWorkspaceWorked(draft, workspace.id);
          }
          // Start development switches to the workspace itself once its agent tab is the active one.
          if (payload.deferActivation === true) return;
          draft.activeWorkspaceId = workspace.id;
          // See openAzurePullRequest for the cross-profile guard rationale.
          const mirrorResult = mirrorActivationIntoSlot(draft, windowId, workspace);
          if (mirrorResult && !mirrorResult.mirrored) {
            log.info("githubQuickFixCreate: skipping slot mirror (cross-profile)", {
              windowId,
              slotProfileId: mirrorResult.slotProfileId,
              workspaceProfileId: mirrorResult.workspaceProfileId,
            });
          }
        });
        return { workspaceId };
      };
      try {
        const operations = ctx.operations;
        let workspaceId: string;
        const source = issue?.item.ref || pullRequestRef || draftRef;
        if (source && operations) {
          const kind = issue
            ? "github-issue-development"
            : pullRequestRef
              ? "github-pr-development"
              : "github-project-draft-development";
          const idempotencyKey = JSON.stringify([
            destinationOrigin,
            payload.connectionId,
            repository,
            payload.newBranchName,
          ]);
          const previous = operations.findByKey(callerProfileId, kind, idempotencyKey);
          if (!existingWorkspaceId) {
            const conflictingCheckout = operations.list(callerProfileId).some((operation) => {
              if (
                operation.operationId === previous?.operationId ||
                !["github-issue-development", "github-pr-development", "github-project-draft-development"].includes(
                  operation.kind,
                ) ||
                operation.workspaceId ||
                !recoverableCheckout(operation.artifacts)
              ) {
                return false;
              }
              return (
                operation.idempotencyKey ===
                JSON.stringify([destinationOrigin, operation.intent.connectionId, repository, payload.newBranchName])
              );
            });
            if (conflictingCheckout) {
              throw new Error("This branch has an unfinished GitHub checkout. Resume it from its original source.");
            }
          }
          const savedIssue = githubIssueLinkSchema.shape.ref
            .extend({ origin: z.string() })
            .safeParse(previous?.intent.issue);
          if (sourceIssueRef && savedIssue.success && !matchesSourceIssue(savedIssue.data)) {
            throw new Error("This branch is reserved for a different GitHub issue.");
          }
          const savedSource = gitHubDevelopmentPullRequestSchema.safeParse(previous?.intent.pullRequest);
          if (
            pullRequestRef &&
            savedSource.success &&
            !sameGitHubDevelopmentPullRequest(savedSource.data, pullRequestRef)
          ) {
            throw new Error("This branch is reserved for a different GitHub pull request.");
          }
          // Keep the original hash when the verified source repository has been renamed.
          const journalPr = savedSource.success ? savedSource.data : pullRequestRef;
          const hashSource = journalPr
            ? gitHubPullRequestIdentitySchema.parse({
                connectionId: journalPr.connectionId,
                origin: journalPr.origin,
                repository: journalPr.repository,
                number: journalPr.number,
              })
            : sourceIssueRef && savedIssue.success
              ? previous?.intent.issue
              : source;
          const inputHash = createHash("sha256")
            .update(
              JSON.stringify([
                hashSource,
                idempotencyKey,
                payload.baseBranch,
                payload.remoteUrl,
                ...(storeIssueContext ? [true] : []),
                ...(issueAgent ? [issueAgent] : []),
              ]),
            )
            .digest("hex");
          let failure: unknown;
          const launchAgent = async (operation: Parameters<OperationRunner>[0], workspaceId: string) => {
            if (!issueAgent) return;
            try {
              await operation.update({ step: "agent-starting", artifacts: { agentStartupPending: false } });
              issue?.assertCurrent();
              broadcastState();
              await ctx.startGitHubIssueAgent?.(workspaceId, callerProfileId, issueAgent);
            } catch (error) {
              failure = error;
              throw error;
            }
          };
          const completeRecovered = async (operationId: string, recoveredId: string) => {
            await operations.confirmRecoveredWorkspace(
              operationId,
              callerProfileId,
              recoveredId,
              issueAgent
                ? async (operation) => {
                    await launchAgent(operation, recoveredId);
                    return { workspaceId: recoveredId };
                  }
                : undefined,
            );
            if (issueAgent) {
              await operations.waitForCompletion(operationId);
              if (failure) throw failure;
            }
          };
          if (existingWorkspaceId) {
            ({ workspaceId } = await saveWorkspace());
            const operation = previous;
            const checkout = recoverableCheckout(operation?.artifacts);
            const savedCheckout = getState().workspaces.find(({ id }) => id === workspaceId)?.review?.checkout;
            if (
              operation?.inputHash === inputHash &&
              (!operation.workspaceId ||
                (issueAgent &&
                  operation.workspaceId === workspaceId &&
                  operation.artifacts.agentStartupPending === true)) &&
              (operation.status === "failed" || operation.status === "interrupted") &&
              checkout?.rootPath &&
              checkout.cacheRepoPath &&
              checkout.rootPath === savedCheckout?.rootPath &&
              checkout.cacheRepoPath === savedCheckout.cacheRepoPath
            ) {
              await completeRecovered(operation.operationId, workspaceId);
            }
          } else {
            const runCheckout: OperationRunner = async (operation) => {
              try {
                const result = await saveWorkspace({
                  reserveCheckout: (reservedCheckout) =>
                    operation.update({
                      step: "checkout-reserved",
                      artifacts: { reservedCheckout, ...(issueAgent && { agentStartupPending: true }) },
                    }),
                  recordCheckout: (checkout) =>
                    operation.update({
                      step: "checkout-confirmed",
                      artifacts: { checkout, ...(issueAgent && { agentStartupPending: true }) },
                    }),
                });
                await operation.update({ step: "workspace-saved", workspaceId: result.workspaceId });
                await launchAgent(operation, result.workspaceId);
                return result;
              } catch (error) {
                failure = error;
                throw error;
              }
            };
            const { record, replayed } = await operations.accept(
              {
                kind,
                profileId: callerProfileId,
                originWorkspaceId: kind,
                idempotencyKey,
                inputHash,
                initialStep: "checkout",
                intent: {
                  reserveBeforeCheckout: true,
                  ...(storeIssueContext && { storeIssueContext: true }),
                  ...(issueAgent && { issueAgent }),
                  ...(issue ? { issue: source } : pullRequestRef ? { pullRequest: source } : { projectDraft: source }),
                  connectionId: payload.connectionId,
                  repository,
                  baseBranch: payload.baseBranch,
                  branch: payload.newBranchName,
                },
              },
              runCheckout,
            );
            const restarted =
              replayed && record.intent.reserveBeforeCheckout === true
                ? await operations.restartBeforeArtifacts(record.operationId, callerProfileId, "checkout", runCheckout)
                : false;
            if (!replayed || restarted) {
              await operations.waitForCompletion(record.operationId);
              if (failure) throw failure;
            }
            if (operations.isRunning(record.operationId)) {
              throw new Error("A workspace is already being created for this issue or branch.");
            }
            const workspace = getState().workspaces.find(({ id }) => id === record.workspaceId);
            const checkout = recoverableCheckout(record.artifacts);
            if (replayed && !record.workspaceId && checkout) {
              ({ workspaceId } = await saveWorkspace({ recoverCheckout: checkout }));
              await completeRecovered(record.operationId, workspaceId);
            } else if (!workspace || !canResume(workspace)) {
              throw new Error(
                "GitHub checkout could not be confirmed. Check local worktrees before starting it again.",
              );
            } else {
              issue?.assertCurrent();
              assertPrSourceCurrent?.();
              assertDraftSourceCurrent?.();
              assertDestinationCurrent?.();
              workspaceId = workspace.id;
            }
          }
        } else {
          ({ workspaceId } = await saveWorkspace());
        }
        // Remote viewer: activate the quickfix in the CALLER's remote context.
        if (payload.deferActivation !== true) mirrorRemoteViewerWorkspace(windowId, workspaceId);
        await registerGitWorkspaces();
        await refreshGit(workspaceId);
        sessions.syncWithState(getState());
        if (!accepted?.development) ensureVisibleSession(workspaceId);
        broadcastState();
        // `resumed`: the workspace existed before this call (same source and branch). A caller must not re-configure it.
        return { workspaceId, resumed: Boolean(existingWorkspaceId) };
      } finally {
        for (const key of flightKeys) gitHubDevelopmentCheckoutFlights.delete(key);
      }
    },
  };
  return { api };
}
