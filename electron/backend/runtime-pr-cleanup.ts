import type {
  AppState,
  WorkspaceState,
  AzureIntegrationSettings,
  GitLabIntegrationSettings,
  GiteaConnection,
  GitHubIntegrationSettings,
} from "../shared/types/state.js";
import { type ReviewProviderId, providerFromWorkspaceKind, requireReviewProvider } from "../shared/review-providers.js";
import { parseGiteaPullRequestKey } from "../shared/gitea-host.js";
import {
  type AzureClosedPrCleanupFinished,
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
} from "../shared/azure-closed-pr-cleanup-events.js";
import {
  type ClosedPrCleanupFinished,
  azureCompatCleanupEvent,
  CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
} from "../shared/closed-pr-cleanup-events.js";
import { assertClosedPrCleanupPath } from "./closed-pr-cleanup.js";
import path from "node:path";
import { readdir, lstat, realpath } from "node:fs/promises";
import { errorMessage } from "../shared/error-message.js";
import { GitHubManager } from "./github-manager.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { shortPathKey } from "./azure-devops-utils.js";
import { stripRefsPrefix, sanitizePathSegment } from "./github-utils.js";
import { createHash, randomUUID } from "node:crypto";
import { assertContainedPath } from "./runtime-context.js";
import type { AzureClosedPrCleanupStarted, AzureClosedPrCleanupResult } from "../shared/types/ipc-results.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import { getLogger } from "./logger.js";
import type { createRuntimeWorkspaceRemoval } from "./runtime-workspace-removal.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimePrCleanupCtx {
  deleteWorkspace: ReturnType<typeof createRuntimeWorkspaceRemoval>["api"]["deleteWorkspace"];
  getAzureSettings: (state?: AppState) => AzureIntegrationSettings;
  azure: Untyped;
  getGitLabSettings: (state?: AppState) => GitLabIntegrationSettings;
  gitlab: Untyped;
  getGiteaConnections: (state?: AppState) => GiteaConnection[];
  gitea: Untyped;
  getState: () => AppState;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  getGitHubSettings: (state?: AppState) => GitHubIntegrationSettings;
  credentialStore: Untyped;
  github: Untyped;
  shared: RuntimeSharedState;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  syncTreeDirWatchers: () => void;
  broadcastState: () => void;
}

export function createRuntimePrCleanup(ctx: RuntimePrCleanupCtx) {
  const {
    deleteWorkspace,
    getAzureSettings,
    azure,
    getGitLabSettings,
    gitlab,
    getGiteaConnections,
    gitea,
    getState,
    execFileTextImpl,
    getWindowProfileId,
    getGitHubSettings,
    credentialStore,
    github,
    shared,
    assertWorkspaceInViewerProfile,
    refreshGit,
    syncTreeDirWatchers,
    broadcastState,
  } = ctx;
  interface ClosedPrCleanupIdentity {
    /** `<connection>:<repository or project id>:<pull request number>`, what the review's own `prKey` must equal. */
    prKey: string;
    /** The checkout's directory name under `reviews/<connection>/`. */
    diskName: string;
    /** Provider-specific ids the status query needs. */
    ids: Record<string, string>;
  }
  /** What differs per provider in the closed-PR cleanup: identity of a review, its status query and "closed". */
  interface ClosedPrCleanupAdapter {
    connections: (state: AppState) => unknown[];
    identify: (review: NonNullable<WorkspaceState["review"]>, connectionId: string) => ClosedPrCleanupIdentity | null;
    status: (
      connectionId: string,
      identity: ClosedPrCleanupIdentity,
      profileId: string,
    ) => Promise<{ status: string; lastMergeSourceCommitId: string }>;
    closedStatuses: string[];
  }
  const closedPrCleanupAdapters: Partial<Record<ReviewProviderId, ClosedPrCleanupAdapter>> = {
    "azure-devops": {
      connections: (state) => getAzureSettings(state).connections || [],
      identify: (review, connectionId) => {
        const pullRequestId = String(review.pullRequest?.id || "");
        const projectName = String(review.project?.name || "");
        const repositoryId = String(review.repository?.id || "");
        if (!pullRequestId || !projectName || !repositoryId) return null;
        return {
          prKey: `${connectionId}:${repositoryId}:${pullRequestId}`,
          diskName: `pr-${pullRequestId}`,
          ids: { pullRequestId, projectName, repositoryId },
        };
      },
      status: (connectionId, { ids }) =>
        azure.getPullRequestStatus(connectionId, ids.projectName, ids.repositoryId, ids.pullRequestId),
      closedStatuses: ["completed", "abandoned"],
    },
    gitlab: {
      connections: (state) => getGitLabSettings(state).connections || [],
      identify: (review, connectionId) => {
        const repository = review.repository as { id?: unknown; projectId?: unknown } | undefined;
        const pullRequest = review.pullRequest as { iid?: unknown; id?: unknown } | undefined;
        const projectId = String(repository?.projectId ?? repository?.id ?? "");
        const iid = String(pullRequest?.iid ?? pullRequest?.id ?? "");
        if (!/^\d+$/u.test(projectId) || !/^\d+$/u.test(iid)) return null;
        return {
          prKey: `${connectionId}:${projectId}:${iid}`,
          diskName: `mr-${projectId}-${iid}`,
          ids: { projectId, iid },
        };
      },
      // One direct read of the merge request (state only), like Azure DevOps: no discussions, pipelines or diffs.
      status: (connectionId, { ids }, profileId) =>
        gitlab.getPullRequestStatus(`${connectionId}:${ids.projectId}:${ids.iid}`, { callerProfileId: profileId }),
      closedStatuses: ["merged", "closed"],
    },
    gitea: {
      connections: getGiteaConnections,
      identify: (review, connectionId) => {
        const parsed = parseGiteaPullRequestKey(review.prKey);
        const id = review.repository?.id;
        if (
          !parsed ||
          parsed.connectionId !== connectionId ||
          !id ||
          !/^\d+$/u.test(id) ||
          parsed.number !== Number(review.pullRequest?.id) ||
          parsed.repository !== review.repository?.fullName?.toLowerCase()
        )
          return null;
        const repositoryId = String(review.repository?.id || "");
        if (!/^\d+$/u.test(repositoryId)) return null;
        return { prKey: review.prKey, diskName: `pr-${id}-${parsed.number}`, ids: { repositoryId, pullRequestId: id } };
      },
      status: (_connectionId, identity, profileId) =>
        gitea.getPullRequestStatus(identity.prKey, { callerProfileId: profileId, ...identity.ids }),
      closedStatuses: ["merged", "closed"],
    },
  };
  const azureClosedPrCleanupInFlight = new Set<string>();
  /**
   * parent workspace id → its last finished run. Runtime-only; one entry per parent (ids are unique across providers).
   * An Azure DevOps run is kept in the legacy shape older clients know; any other provider's carries `provider`.
   */
  const azureClosedPrCleanupLastRuns = new Map<string, AzureClosedPrCleanupFinished | ClosedPrCleanupFinished>();
  /** A last run older than this is no longer offered to a client that connects later — it is history, not news. */
  const AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS = 24 * 60 * 60 * 1000;
  /** The ownership check before a closed-PR cleanup deletes a checkout, for the provider the run belongs to. */
  async function assertCleanupPath(
    workspace: WorkspaceState,
    requestedPath: string,
    ownedRoot: string,
    expected: { provider: ReviewProviderId; parentWorkspaceId: string; connectionId: string; prKey: string },
    checkLiveState = true,
  ): Promise<void> {
    const { provider, ...rest } = expected;
    await assertClosedPrCleanupPath({ getState }, provider, workspace, requestedPath, ownedRoot, rest, checkLiveState);
  }
  /**
   * A closed PR's checkout can still hold work that is not the PR's: edits
   * never committed, commits never pushed (work done in a review checkout, a promoted
   * quick fix), or a worktree / task workspace created inside it. The closed-PR
   * cleanup must leave such a checkout alone, so this answers why it is busy,
   * or "" when nothing but the PR itself lives there.
   *
   * Commits are "pushed" when a remote-tracking ref reaches HEAD, or — once a
   * merged PR's source branch was deleted and pruned — when HEAD is (an
   * ancestor of) the PR's last source commit as Azure DevOps reports it.
   */
  async function findClosedPrCleanupLocalWork(
    workspaceId: string,
    diskPath: string,
    lastMergeSourceCommitId: string,
  ): Promise<string> {
    const target = path.resolve(diskPath);
    const user = getState().workspaces.find((item) => {
      if (item.id === workspaceId || !item.cwd) return false;
      const relative = path.relative(target, path.resolve(item.cwd));
      return !relative || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
    });
    if (user) return `Checkout is used by workspace "${user.name || user.id}".`;
    try {
      if ((await readdir(path.join(target, ".strideterm", "tree"))).length)
        return "Checkout contains nested worktrees.";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return "Could not inspect the checkout for nested worktrees.";
    }
    const git = async (args: string[]) =>
      (await execFileTextImpl("git", args, { cwd: target, timeout: 30_000 })).stdout.trim();
    try {
      if (await git(["status", "--porcelain", "--untracked-files=normal"])) return "Checkout has uncommitted changes.";
      if (Number(await git(["rev-list", "--count", "HEAD", "--not", "--remotes"])) === 0) return "";
      if (lastMergeSourceCommitId) {
        if ((await git(["rev-parse", "HEAD"])) === lastMergeSourceCommitId) return "";
        try {
          await git(["merge-base", "--is-ancestor", "HEAD", lastMergeSourceCommitId]);
          return "";
        } catch {
          // Not an ancestor, or the PR's last commit is not in this repository.
        }
      }
      return "Checkout has local commits that are not on the remote.";
    } catch (error) {
      const detail = errorMessage(error, "");
      return `Could not inspect the checkout for local work${detail ? `: ${detail}` : "."}`;
    }
  }
  const githubReviewCleanupInFlight = new Set<string>();
  async function prepareGitHubReviewCleanup(workspaceId: string, windowId: string | undefined) {
    const profileId = getWindowProfileId(windowId);
    if (!profileId || windowId?.startsWith("remote:")) {
      throw new Error("Clean up GitHub review worktrees from the desktop.");
    }
    const state = getState();
    const workspace = state.workspaces.find(
      (item) => item.id === workspaceId && (item.profileId || "default") === profileId,
    );
    const review = workspace?.review;
    const checkout = review?.checkout;
    const parent = state.workspaces.find((item) => item.id === review?.parentWorkspaceId);
    const connection = getGitHubSettings(state).connections.find(
      (item) =>
        item.id === review?.connectionId && (item.profileId || "default") === profileId && item.enabled !== false,
    ) as Parameters<GitHubManager["verifyClosedPullRequestForCleanup"]>[0] | undefined;
    const repository = review?.repository?.fullName;
    const number = review?.pullRequest?.number;
    const repositoryId = String(review?.repository?.id || "");
    if (
      !workspace ||
      workspace.quickfix ||
      review?.provider !== "github" ||
      checkout?.mode !== "managed-worktree" ||
      !parent?.cwd ||
      parent.kind !== "github" ||
      (parent.profileId || "default") !== profileId ||
      !path.isAbsolute(parent.cwd) ||
      !connection ||
      !repository ||
      !gitHubWorkItemOrigin(review.pullRequest?.webUrl) ||
      gitHubWorkItemOrigin(review.pullRequest?.webUrl) !==
        gitHubWorkItemOrigin(connection.hostUrl || "https://github.com") ||
      !number ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      review.prKey.toLowerCase() !== `${connection.id}:${repository}:${number}`.toLowerCase()
    ) {
      throw new Error("The workspace is not an owned GitHub review worktree in this profile.");
    }

    const connectionKey = shortPathKey(connection.id, "connection");
    const reviewRoot = path.join(parent.cwd, "reviews", connectionKey);
    const expectedCache = path.join(parent.cwd, "repos", connectionKey, shortPathKey(repository, "repository"));
    const diskPath = checkout.rootPath;
    const cacheRepoPath = checkout.cacheRepoPath;
    const sourceBranch = stripRefsPrefix(review.pullRequest?.sourceRefName);
    const [owner, repo] = repository.split("/");
    const quickFixRoot = path.join(parent.cwd, "quickfix", connectionKey, sanitizePathSegment(`${owner}-${repo}`));
    const promotedQuickFix = Boolean(
      sourceBranch && diskPath === path.join(quickFixRoot, sanitizePathSegment(sourceBranch)),
    );
    const ownedRoot = promotedQuickFix ? quickFixRoot : reviewRoot;
    const directories = promotedQuickFix
      ? [path.join(parent.cwd, "quickfix"), path.dirname(quickFixRoot), quickFixRoot, diskPath]
      : [path.dirname(reviewRoot), reviewRoot, diskPath];
    if (
      !path.isAbsolute(diskPath) ||
      path.dirname(diskPath) !== ownedRoot ||
      path.resolve(workspace.cwd) !== diskPath ||
      (!promotedQuickFix && !new RegExp(`^pr-${number}(?:-review-[a-zA-Z0-9_-]+)?$`).test(path.basename(diskPath))) ||
      path.resolve(cacheRepoPath) !== expectedCache
    ) {
      throw new Error("The workspace is not in its managed GitHub review directory.");
    }
    const token = credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("The GitHub connection has no token.");
    const connectionSnapshot = JSON.stringify(connection);
    const connectionRevision = github.getConnectionScopeRevision?.(connection.id);
    const checkoutSnapshot = JSON.stringify(review);
    const assertCurrent = (workspaceRemoved: boolean) => {
      const current = getState();
      const liveParent = current.workspaces.find((item) => item.id === parent.id);
      const liveWorkspace = current.workspaces.find((item) => item.id === workspaceId);
      const liveConnection = getGitHubSettings(current).connections.find((item) => item.id === connection.id);
      if (
        getWindowProfileId(windowId) !== profileId ||
        liveParent?.cwd !== parent.cwd ||
        liveParent.kind !== "github" ||
        (liveParent.profileId || "default") !== profileId ||
        JSON.stringify(liveConnection) !== connectionSnapshot ||
        github.getConnectionScopeRevision?.(connection.id) !== connectionRevision ||
        credentialStore.getSecret(connection.tokenRef || "") !== token ||
        (workspaceRemoved && Boolean(liveWorkspace)) ||
        (!workspaceRemoved &&
          (!liveWorkspace ||
            liveWorkspace.cwd !== workspace.cwd ||
            liveWorkspace.quickfix ||
            (liveWorkspace.profileId || "default") !== profileId ||
            JSON.stringify(liveWorkspace.review) !== checkoutSnapshot))
      )
        throw new Error("The workspace or GitHub connection changed during cleanup.");
    };

    const closedPullRequest = await github.verifyClosedPullRequestForCleanup(
      connection,
      token,
      repository,
      number,
      repositoryId,
      promotedQuickFix ? sourceBranch : undefined,
      review.pullRequest?.nodeId,
      review.pullRequest?.restId,
    );
    assertCurrent(false);
    const originalDirectory = await lstat(diskPath);
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([
          windowId,
          profileId,
          workspaceId,
          checkoutSnapshot,
          connectionSnapshot,
          connectionRevision,
          closedPullRequest,
          originalDirectory.dev,
          originalDirectory.ino,
        ]),
      )
      .digest("hex");
    const checkLocalWorktree = async (workspaceRemoved = false) => {
      assertCurrent(workspaceRemoved);
      for (const dir of directories) {
        const info = await lstat(dir);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("The managed review directory is unsafe.");
      }
      const liveDirectory = await lstat(diskPath);
      if (liveDirectory.dev !== originalDirectory.dev || liveDirectory.ino !== originalDirectory.ino) {
        throw new Error("The review worktree was replaced during cleanup.");
      }
      const realRoot = await realpath(ownedRoot);
      const realTarget = await realpath(diskPath);
      assertContainedPath(await realpath(parent.cwd), realRoot);
      assertContainedPath(realRoot, realTarget);
      assertContainedPath(await realpath(parent.cwd), await realpath(cacheRepoPath));
      for (const other of getState().workspaces) {
        if (other.id === workspaceId) continue;
        for (const root of [other.cwd, ...(other.gitRoots || [])].filter(Boolean)) {
          const realOther = await realpath(root).catch(() => null);
          if (!realOther) continue;
          const relative = path.relative(realTarget, realOther);
          if (!relative || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative))) {
            throw new Error(`Checkout is used by workspace "${other.name || other.id}".`);
          }
        }
      }
      const gitFile = await lstat(path.join(diskPath, ".git"));
      if (!gitFile.isFile() || gitFile.isSymbolicLink())
        throw new Error("The review checkout is not a linked worktree.");
      const common = async (cwd: string) => {
        const { stdout } = await execFileTextImpl("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
          cwd,
          timeout: 30_000,
        });
        return realpath(stdout.trim());
      };
      if ((await common(diskPath)) !== (await common(cacheRepoPath))) {
        throw new Error("The review worktree no longer belongs to its registered repository.");
      }
      if (promotedQuickFix) {
        const { stdout } = await execFileTextImpl("git", ["branch", "--show-current"], {
          cwd: diskPath,
          timeout: 30_000,
        });
        if (stdout.trim() !== sourceBranch)
          throw new Error("The Quick Fix worktree is no longer on the pull request's source branch.");
      }
      const localWork = await findClosedPrCleanupLocalWork(workspaceId, diskPath, closedPullRequest.headSha);
      if (localWork) throw new Error(localWork);
      assertCurrent(workspaceRemoved);
    };
    await checkLocalWorktree();
    return { confirmation, diskPath, cacheRepoPath, checkLocalWorktree };
  }

  return {
    azureClosedPrCleanupInFlight,
    azureClosedPrCleanupLastRuns,
    AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS,
    assertCleanupPath,
    api: {
      async cleanupGitHubReviewWorktree(workspaceId: string, confirmation: string | undefined, windowId?: string) {
        if (githubReviewCleanupInFlight.has(workspaceId)) throw new Error("GitHub review cleanup is already running.");
        githubReviewCleanupInFlight.add(workspaceId);
        try {
          const target = await prepareGitHubReviewCleanup(workspaceId, windowId);
          if (confirmation === undefined) return { path: target.diskPath, confirmation: target.confirmation };
          if (confirmation !== target.confirmation)
            throw new Error("The review worktree changed. Preview the cleanup again.");
          if (shared.pendingWorktreeDeletions.has(target.diskPath))
            throw new Error("The review worktree is already being deleted.");
          shared.pendingWorktreeDeletions.add(target.diskPath);
          try {
            const payload = await deleteWorkspace(
              workspaceId,
              {
                deleteFromDisk: true,
                diskPath: target.diskPath,
                removeGitHubReviewFiles: async () => {
                  await target.checkLocalWorktree(true);
                  await execFileTextImpl("git", ["worktree", "remove", "--", target.diskPath], {
                    cwd: target.cacheRepoPath,
                    timeout: 30_000,
                  });
                },
              },
              windowId,
            );
            return {
              path: target.diskPath,
              confirmation: target.confirmation,
              error: (payload as { deleteWorkspaceError?: string }).deleteWorkspaceError,
            };
          } finally {
            shared.pendingWorktreeDeletions.delete(target.diskPath);
          }
        } finally {
          githubReviewCleanupInFlight.delete(workspaceId);
        }
      },
      /**
       * The start call of the existing `azure:workspace:cleanup-closed-prs` route. It names only the parent
       * workspace, so the provider is the one that parent belongs to: older clients only ever send an Azure DevOps
       * parent, a newer one may send a GitLab inbox.
       */
      async cleanupAzureClosedPullRequests(
        parentWorkspaceId: string,
        windowId?: string,
      ): Promise<AzureClosedPrCleanupStarted> {
        const parentKind = getState().workspaces.find((workspace) => workspace.id === parentWorkspaceId)?.kind;
        const provider = providerFromWorkspaceKind(parentKind);
        // A missing parent is reported by the provider-specific lookup; any other kind is not an inbox at all.
        if (!provider) throw new Error(`Workspace ${parentWorkspaceId} is not a pull request inbox.`);
        return this.cleanupClosedPullRequests(provider, parentWorkspaceId, windowId);
      },
      /** Closed-PR cleanup of one provider's inbox workspace: the same rules for every provider that has one. */
      async cleanupClosedPullRequests(
        provider: ReviewProviderId,
        parentWorkspaceId: string,
        windowId?: string,
      ): Promise<AzureClosedPrCleanupStarted> {
        const startedAt = Date.now();
        const initialState = getState();
        const info = requireReviewProvider(provider);

        const adapter = closedPrCleanupAdapters[info.id];
        // "azure closed PR cleanup …", "gitlab closed PR cleanup …": the log lines stay greppable per provider.
        const logName = `${info.shortLabel.toLowerCase()} closed PR cleanup`;
        if (!adapter) throw new Error(`Closed pull request cleanup is not available for ${info.label}.`);
        const parent = initialState.workspaces.find((workspace) => workspace.id === parentWorkspaceId);
        if (!parent || parent.kind !== info.workspaceKind) throw new Error(`${info.label} workspace was not found.`);
        assertWorkspaceInViewerProfile(parentWorkspaceId, windowId);
        const profileId = parent.profileId || "default";
        // The caller is authorized here, once. The run below must not depend on it:
        // a phone session that ends or a window that switches profile mid-run is no
        // reason to stop deleting what the user asked to delete.
        const callerProfileId = getWindowProfileId(windowId);
        if (windowId && !callerProfileId) {
          throw new Error("Could not determine the profile of the window or session that asked for the cleanup.");
        }
        if (windowId && callerProfileId !== profileId) {
          throw new Error(`The ${info.label} workspace is not in the active profile.`);
        }
        if (azureClosedPrCleanupInFlight.has(parentWorkspaceId)) {
          throw new Error(`Closed ${info.label} PR cleanup is already running for this workspace.`);
        }

        // The provider workspace is one per profile and carries no connection of its
        // own: each review lives under <parent cwd>/reviews/<connection key>/pr-<id>
        // of the connection named by its own review metadata.
        if (!parent.cwd || !path.isAbsolute(parent.cwd)) {
          throw new Error(`The ${info.label} workspace has no valid owned review root.`);
        }
        // Every configured connection of the profile, not getAzureConnections():
        // that one also drops profiles no desktop window shows, which would
        // misreport their PRs as having no connection.
        const profileConnectionIds = new Set(
          (adapter.connections(initialState) as Array<{ id: string; profileId?: string }>)
            .filter((entry) => (entry.profileId || "default") === profileId)
            .map((entry) => String(entry.id)),
        );

        // A quick fix that has no PR yet is not a closed PR workspace.
        const candidates = initialState.workspaces.filter(
          (workspace) =>
            (workspace.profileId || "default") === profileId &&
            workspace.review?.provider === info.id &&
            workspace.review.parentWorkspaceId === parentWorkspaceId &&
            !workspace.quickfix,
        );
        const result: AzureClosedPrCleanupResult = { deleted: 0, skipped: [], errors: [] };
        let workspaceDeleteAttempted = false;
        azureClosedPrCleanupInFlight.add(parentWorkspaceId);
        log.info(`${logName} started`, {
          parentWorkspaceId,
          profileId,
          candidateCount: candidates.length,
        });

        const skip = (workspace: WorkspaceState, reason: string) => {
          result.skipped.push({ workspaceId: workspace.id, name: workspace.name, reason });
          log.info(`${logName} skipped workspace`, { parentWorkspaceId, workspaceId: workspace.id, reason });
        };
        const fail = (workspaceId: string, name: string, error: string) => {
          result.errors.push({ workspaceId, name, error });
          log.warn(`${logName} workspace failed`, { parentWorkspaceId, workspaceId, error });
        };

        // Answered before the work runs. The cleanup checks every closed PR against
        // the provider (1–2 s each), and a phone asks over the mobile relay, which
        // cancels a request whose response has not started within 30 s while the
        // desktop keeps deleting. The in-flight set rides the state payload, so every
        // client shows the spinner; the outcome reaches every client of the profile
        // as AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL and stays in the payload as
        // the parent's last run for a client that was not connected at the time.
        const runId = randomUUID();
        const run = async (): Promise<AzureClosedPrCleanupResult> => {
          try {
            const parentRoot = path.resolve(parent.cwd);
            const prepared: Array<{
              workspace: WorkspaceState;
              connectionId: string;
              ownedRoot: string;
              identity: ClosedPrCleanupIdentity;
              diskPath: string;
            }> = [];

            for (const workspace of candidates) {
              const review = workspace.review;
              const connectionId = String(review?.connectionId || "");
              const identity = review ? adapter.identify(review, connectionId) : null;
              const connectionKey = shortPathKey(connectionId, "connection");
              // A review checkout lives at reviews/<connection>/pr-<id>; a quick fix
              // promoted to a PR keeps its checkout at quickfix/<connection>/<repo>/<branch>.
              let ownedRoot = path.join(parentRoot, "reviews", connectionKey);
              let expectedPath = path.join(ownedRoot, identity?.diskName || "");
              const quickfixRoot = path.join(parentRoot, "quickfix", connectionKey);
              const quickfixRelative = review?.checkout?.rootPath
                ? path.relative(quickfixRoot, path.resolve(review.checkout.rootPath))
                : "";
              const quickfixSegments = quickfixRelative.split(path.sep);
              if (
                quickfixRelative &&
                !path.isAbsolute(quickfixRelative) &&
                quickfixSegments.length === 2 &&
                quickfixSegments.every((segment) => segment && segment !== "..")
              ) {
                ownedRoot = quickfixRoot;
                expectedPath = path.join(quickfixRoot, ...quickfixSegments);
              }
              if (review?.checkout?.mode !== "managed-worktree") {
                skip(workspace, "Workspace is linked to an external or unmanaged checkout.");
                continue;
              }
              if (!review || !connectionId || !identity || review.prKey !== identity.prKey) {
                skip(workspace, "Workspace's pull request details are missing or inconsistent.");
                continue;
              }
              if (
                !review.checkout?.rootPath ||
                path.resolve(review.checkout.rootPath) !== path.resolve(expectedPath) ||
                path.resolve(workspace.cwd || "") !== path.resolve(expectedPath)
              ) {
                skip(workspace, "Workspace is linked to an external or unmanaged checkout.");
                continue;
              }
              if (!profileConnectionIds.has(connectionId)) {
                skip(
                  workspace,
                  `PR status could not be verified: its ${info.label} connection is no longer configured.`,
                );
                continue;
              }

              try {
                const realParentRoot = await realpath(parentRoot);
                const reviewsInfo = await lstat(path.dirname(ownedRoot));
                const rootInfo = await lstat(ownedRoot);
                const targetInfo = await lstat(expectedPath);
                if (
                  reviewsInfo.isSymbolicLink() ||
                  !reviewsInfo.isDirectory() ||
                  rootInfo.isSymbolicLink() ||
                  !rootInfo.isDirectory() ||
                  targetInfo.isSymbolicLink() ||
                  !targetInfo.isDirectory()
                ) {
                  skip(workspace, "Managed review directory is missing or unsafe.");
                  continue;
                }
                const realOwnedRoot = await realpath(ownedRoot);
                assertContainedPath(realParentRoot, realOwnedRoot);
                const realTarget = await realpath(expectedPath);
                assertContainedPath(realOwnedRoot, realTarget);
                if (path.relative(realTarget, realOwnedRoot) === "") {
                  skip(workspace, "Managed review directory is not a PR child directory.");
                  continue;
                }
              } catch {
                skip(workspace, "Managed review directory is missing or unsafe.");
                continue;
              }
              prepared.push({
                workspace,
                connectionId,
                ownedRoot,
                identity,
                diskPath: expectedPath,
              });
            }

            // Query each represented PR immediately before deleting it. These are
            // direct PR reads and do not fetch threads/comments or the whole inbox.
            for (const candidate of prepared) {
              const currentParent = getState().workspaces.find((workspace) => workspace.id === parentWorkspaceId);
              const currentWorkspace = getState().workspaces.find(
                (workspace) => workspace.id === candidate.workspace.id,
              );
              if (
                !currentParent ||
                (currentParent.profileId || "default") !== profileId ||
                path.resolve(currentParent.cwd || "") !== parentRoot ||
                !currentWorkspace ||
                (currentWorkspace.profileId || "default") !== profileId ||
                currentWorkspace.review?.parentWorkspaceId !== parentWorkspaceId
              ) {
                skip(
                  candidate.workspace,
                  `Workspace or its ${info.label} parent was changed or removed during cleanup.`,
                );
                continue;
              }

              let status = "";
              let lastMergeSourceCommitId = "";
              try {
                ({ status, lastMergeSourceCommitId } = await adapter.status(
                  candidate.connectionId,
                  candidate.identity,
                  profileId,
                ));
              } catch (error) {
                fail(
                  candidate.workspace.id,
                  candidate.workspace.name,
                  `Could not verify PR status: ${(error as Error)?.message || String(error)}`,
                );
                continue;
              }
              if (status === "not-found") {
                skip(
                  candidate.workspace,
                  `PR no longer exists on ${info.label}; delete the workspace manually if it is unused.`,
                );
                continue;
              }
              if (!adapter.closedStatuses.includes(status)) {
                skip(
                  candidate.workspace,
                  status === "active" ? "PR is still active." : `PR status is not closed (${status || "unknown"}).`,
                );
                continue;
              }

              try {
                const currentReviewsInfo = await lstat(path.dirname(candidate.ownedRoot));
                const currentRootInfo = await lstat(candidate.ownedRoot);
                const currentTargetInfo = await lstat(candidate.diskPath);
                if (
                  currentReviewsInfo.isSymbolicLink() ||
                  currentRootInfo.isSymbolicLink() ||
                  currentTargetInfo.isSymbolicLink() ||
                  !currentReviewsInfo.isDirectory() ||
                  !currentRootInfo.isDirectory() ||
                  !currentTargetInfo.isDirectory()
                )
                  throw new Error("Managed review directory is unsafe.");
                const currentRoot = await realpath(candidate.ownedRoot);
                const currentTarget = await realpath(candidate.diskPath);
                assertContainedPath(currentRoot, currentTarget);
                if (path.relative(currentTarget, currentRoot) === "")
                  throw new Error("Managed review directory is not a PR child directory.");
              } catch {
                // The same wording as the first pass: a raw fs error (ENOENT, …) told
                // the user less, and fell outside every summary category.
                skip(candidate.workspace, "Managed review directory is missing or unsafe.");
                continue;
              }

              const localWork = await findClosedPrCleanupLocalWork(
                candidate.workspace.id,
                candidate.diskPath,
                lastMergeSourceCommitId,
              );
              if (localWork) {
                skip(candidate.workspace, localWork);
                continue;
              }

              const deleteStartedAt = Date.now();
              try {
                workspaceDeleteAttempted = true;
                const payload = await deleteWorkspace(
                  candidate.workspace.id,
                  {
                    deleteFromDisk: true,
                    diskPath: candidate.diskPath,
                    skipGitRefresh: true,
                    cleanupRoot: candidate.ownedRoot,
                    cleanupExpected: {
                      provider: info.id,
                      parentWorkspaceId,
                      connectionId: candidate.connectionId,
                      prKey: candidate.workspace.review!.prKey,
                      profileId,
                    },
                  },
                  // No viewer: the caller was authorized at the start, and the profile
                  // that matters now is the one recorded then (checked in deleteWorkspace).
                  undefined,
                );
                const diskError = (payload as { deleteWorkspaceError?: string } | null)?.deleteWorkspaceError;
                if (diskError)
                  fail(
                    candidate.workspace.id,
                    candidate.workspace.name,
                    `Workspace removed from the list, but disk cleanup failed: ${String(diskError)}`,
                  );
                else {
                  result.deleted++;
                  log.info(`${logName} deleted workspace`, {
                    parentWorkspaceId,
                    workspaceId: candidate.workspace.id,
                    ms: Date.now() - deleteStartedAt,
                  });
                }
              } catch (error) {
                fail(candidate.workspace.id, candidate.workspace.name, (error as Error)?.message || String(error));
              }
            }

            if (workspaceDeleteAttempted) {
              try {
                await refreshGit(null, { useCache: true });
              } catch (error) {
                fail(
                  parentWorkspaceId,
                  parent.name,
                  `Workspaces were deleted, but refreshing Git status afterwards failed: ${(error as Error)?.message || String(error)}`,
                );
              }
            }
            syncTreeDirWatchers();
            return result;
          } finally {
            log.info(`${logName} finished`, {
              parentWorkspaceId,
              profileId,
              runId,
              deleted: result.deleted,
              skipped: result.skipped.length,
              errors: result.errors.length,
              totalMs: Date.now() - startedAt,
            });
          }
        };
        // One step: the run leaves the in-flight set and becomes the parent's last
        // run in the same broadcast, then the live event carries the same object.
        // Called from the run's promise handlers, so a throw here (a listener of the
        // event) would be an unhandled rejection: log it instead.
        const finish = (outcome: { result: AzureClosedPrCleanupResult } | { error: string }) => {
          try {
            const finished: ClosedPrCleanupFinished = {
              provider: info.id,
              runId,
              parentWorkspaceId,
              profileId,
              finishedAt: new Date().toISOString(),
              ...outcome,
            };
            // Older clients only know the Azure DevOps channel and its legacy shape (no `provider`).
            const legacy = azureCompatCleanupEvent(finished);
            azureClosedPrCleanupLastRuns.set(parentWorkspaceId, legacy ?? finished);
            azureClosedPrCleanupInFlight.delete(parentWorkspaceId);
            broadcastState();
            shared.events.emit(CLOSED_PR_CLEANUP_FINISHED_CHANNEL, finished);
            if (legacy) shared.events.emit(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, legacy);
          } catch (err) {
            log.error(`${logName} result could not be published`, {
              parentWorkspaceId,
              runId,
              err: (err as Error)?.message || String(err),
            });
          }
        };
        run().then(
          (finished) => finish({ result: finished }),
          (error: unknown) => {
            const message = (error as Error)?.message || String(error);
            log.error(`${logName} failed unexpectedly`, { parentWorkspaceId, profileId, err: message });
            finish({ error: message });
          },
        );
        broadcastState();
        return { started: true };
      },
    },
  };
}
