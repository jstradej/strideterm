import {
  type IssueDevelopmentSnapshot,
  type ProviderIssueSource,
  type ProviderIssueTarget,
} from "./issue-development-files.js";
import { extractGitHubAttachmentReferences } from "../shared/github-issue-attachments.js";
import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import type { OperationRunner } from "./operation-registry.js";
import { randomUUID } from "node:crypto";
import { findWorkspace, scopedDevelopmentConnection } from "./runtime-utils.js";
import type { GitHubIssueLoaded } from "./github-issue-reads.js";
import { errorMessage } from "../shared/error-message.js";
import { findOwnedConnection } from "./shared/connection-secret.js";
import {
  canLinkGitHubWorkItem,
  gitHubWorkItemOrigin,
  githubWorkItemLimit,
  sameGitHubIssueRef,
  type GitHubWorkItem,
  type GitHubIssueLinkRef,
} from "../shared/github-work-item.js";
import { parseGitHubRepositoryRemote } from "../shared/github-repository-remote.js";
import {
  githubReviewThreadResolutionSchema,
  gitHubCommentReactionSchema,
  githubFileViewedSchema,
  type GitHubFileViewed,
  type GitHubReviewThreadResolution,
  githubIssueSearchSchema,
  githubIssueFilterOptionsSchema,
  type GitHubIssueFilterOptionsRequest,
  githubIssueUpdateSchema,
  githubIssueStatusChangeSchema,
  type GitHubIssueStatusChangeRequest,
  githubIssueCreateSchema,
  githubCliStatusSchema,
  githubIssueAddAttachmentsSchema,
  githubIssueAttachmentSchema,
  githubIssueLinkSchema,
  githubIssueUnlinkSchema,
  type GitHubIssueLinkRequest,
  type GitHubIssueUnlinkRequest,
  type GitHubIssueCreateRequest,
  type GitHubIssueUpdateRequest,
  githubProjectBoardSchema,
  githubProjectFieldChangeSchema,
  type GitHubProjectFieldChangeRequest,
  githubProjectManageSchema,
  type GitHubProjectBoardRequest,
  type GitHubProjectManageRequest,
  type GitHubIssueSearchRequest,
  type GitHubCliStatusRequest,
  type GitHubIssueAddAttachmentsRequest,
  type GitHubIssueAttachmentRequest,
} from "./ipc-schemas.js";
import {
  gitHubProjectPageRetryMessage,
  type GitHubProjectBoard,
  type SavedGitHubProject,
} from "../shared/github-project.js";
import { isTemporaryProjectReadFailure } from "./github-projects.js";
import type { GitHubIssue, GitHubIssueFilterOptions, GitHubIssueSearchResult } from "../shared/github-issue.js";
import {
  GITHUB_ATTACHMENT_MAX_TOTAL_BYTES,
  OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
  checkGitHubAttachmentFile,
  formatAttachmentStep,
  githubAttachmentTypeOfName,
  githubCliHelp,
  sniffGitHubAttachmentType,
  type GitHubAttachmentFileResult,
  type GitHubAttachmentType,
  type GitHubAttachmentsOperationResult,
  type GitHubCliStatus,
  type GitHubIssueAttachmentResult,
} from "../shared/github-issue-attachments.js";
import { createGhStatusProbe, redactGhOutput, uploadAttachmentsWithGh, type GhRunner } from "./github-cli.js";
import { AttachmentFetchInputError } from "./github-issue-attachment-fetch.js";
import { parseAgentProfileViewerId, parseAgentViewerId } from "./viewer-id.js";
import {
  gitHubReviewHistorySchema,
  type GitHubReviewHistoryRequest,
  type GitHubReviewHistoryResult,
} from "../shared/github-review-history.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import type { GitHubHandlerCtx, GitHubHandlerHelpers } from "./runtime-github-handlers.js";
import type { createGitHubPullRequestHandlers } from "./runtime-github-pull-requests.js";

/** How long a stored issue read counts as fresh. After that it is served only to the list that shows it while it refreshes. */
const GITHUB_ISSUE_SEARCH_TTL_MS = 2 * 60_000;
const GITHUB_ISSUE_DETAIL_TTL_MS = 60_000;
const GITHUB_ISSUE_FILTER_OPTIONS_TTL_MS = 5 * 60_000;

/** JSON with sorted object keys, so equal requests give equal cache keys whatever order the fields were set in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

interface GitHubIssueCtx
  extends
    Pick<
      GitHubHandlerCtx,
      | "log"
      | "getState"
      | "store"
      | "github"
      | "credentialStore"
      | "getPayload"
      | "broadcastState"
      | "refreshGitHub"
      | "getGitHubConnections"
      | "getViewerProfileId"
      | "assertWorkspaceInViewerProfile"
      | "operations"
      | "githubIssueReads"
    >,
    Pick<
      GitHubHandlerHelpers,
      | "assertPrInViewerProfile"
      | "getViewerGitHubConnection"
      | "gitHubLookupConnectionScope"
      | "gitHubIssueCacheScope"
      | "withIssueWrite"
      | "readGitHub"
    > {
  githubCliRunner: GhRunner;
  githubCliStatus: ReturnType<typeof createGhStatusProbe>;
  isGitHubRepositoryInScope: ReturnType<typeof createGitHubPullRequestHandlers>["isGitHubRepositoryInScope"];
  assertGitHubRepositoryScope: ReturnType<typeof createGitHubPullRequestHandlers>["assertGitHubRepositoryScope"];
}

/** GitHub issue, project board and review-thread handlers, and the agent session and refresh they share with the agent tools. */
export function createGitHubIssueHandlers(ctx: GitHubIssueCtx) {
  const {
    log,
    getState,
    store,
    github,
    credentialStore,
    getPayload,
    broadcastState,
    refreshGitHub,
    getGitHubConnections,
    getViewerProfileId,
    assertWorkspaceInViewerProfile,
    githubCliRunner,
    githubCliStatus,
    assertPrInViewerProfile,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    gitHubIssueCacheScope,
    withIssueWrite,
    readGitHub,
    isGitHubRepositoryInScope,
    assertGitHubRepositoryScope,
  } = ctx;

  function getCurrentGitHubIssueConnection(connectionId: string, windowId: string | undefined, source?: "mobile") {
    const remote = windowId?.startsWith("remote:") === true;
    if (remote && source !== "mobile") throw new Error("Create or change GitHub issues from the desktop.");
    const viewerProfile = getViewerProfileId(windowId);
    if (source === "mobile" && (!remote || !viewerProfile)) {
      throw new Error("Writing to GitHub issues from a phone requires a mobile session bound to a profile.");
    }
    const profileId = viewerProfile || "default";
    const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
    const scope = gitHubLookupConnectionScope(connection);
    const assertCurrent = () => {
      if (source === "mobile" && getViewerProfileId(windowId) !== profileId) {
        throw new Error("The profile changed while accessing GitHub.");
      }
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("The GitHub connection changed while updating the issue.");
      }
    };
    return { connection, token, assertCurrent };
  }

  /**
   * The state stored on linked work items follows an issue that was closed or reopened. The write itself succeeded:
   * a failed sync is only logged, and the next link or read corrects the stored state.
   */
  async function syncLinkedIssueState(
    connection: { hostUrl?: string },
    connectionId: string,
    issue: Pick<GitHubIssue, "id" | "state">,
    windowId: string | undefined,
    assertCurrent: () => void,
  ) {
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    const profileId = getViewerProfileId(windowId) || "default";
    try {
      await store.mutate((draft: AppState) => {
        assertCurrent();
        for (const workspace of draft.workspaces) {
          if ((workspace.profileId || "default") !== profileId) continue;
          for (const item of workspace.githubWorkItems || []) {
            if (item.ref.origin === origin && item.ref.connectionId === connectionId && item.ref.issueId === issue.id) {
              item.status = issue.state;
            }
          }
        }
      });
      broadcastState();
    } catch (error) {
      log.warn("linked GitHub issue state not refreshed after a status change", { error: errorMessage(error) });
    }
  }

  async function resolveGitHubIssueWorkItem(
    ref: GitHubIssueLinkRef & { origin?: string },
    windowId?: string,
    includePreview = false,
  ) {
    const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(ref.connectionId, windowId);
    assertGitHubRepositoryScope(connection, ref.repository);
    const repository = ref.repository.toLowerCase();
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    if (!origin || (ref.origin !== undefined && ref.origin !== origin)) {
      throw new Error("The GitHub issue host changed. Open the issue again.");
    }
    const result: GitHubIssueSearchResult = await readGitHub({ connection, token }, () =>
      github.searchIssues(connection, token, {
        query: `${ref.repository}#${ref.number}`,
        expectedIssueId: ref.issueId,
        ...(includePreview && { includePreview: true }),
      }),
    );
    const expectedUrl = new URL(`/${ref.repository}/issues/${ref.number}`, origin).href;
    const issue = result.exact && result.issues.length === 1 && result.issues[0];
    if (
      !issue ||
      issue.url.toLowerCase() !== expectedUrl.toLowerCase() ||
      issue.connectionId !== ref.connectionId ||
      issue.id !== ref.issueId ||
      issue.number !== ref.number ||
      issue.repository.toLowerCase() !== repository
    ) {
      throw new Error("GitHub did not return the selected issue.");
    }
    const item: GitHubWorkItem = {
      ref: { ...ref, origin, repository: issue.repository },
      summary: issue.title.slice(0, 500),
      status: issue.state,
    };
    assertCurrent();
    return { item, assertCurrent, issue };
  }

  async function githubDevelopmentSource(
    ref: ProviderIssueSource<"github">,
    target: ProviderIssueTarget<"github">,
    windowId: string | undefined,
    profileId: string,
  ): Promise<IssueDevelopmentSnapshot> {
    const resolve = scopedDevelopmentConnection(getState, "github", ref.connectionId, profileId);
    const connection = resolve();
    const token = credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("The GitHub connection has no token.");
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    if (!origin || ref.origin !== origin) throw new Error("The GitHub issue host changed. Open the issue again.");
    const scope = gitHubLookupConnectionScope(connection);
    const assertCurrent = () => {
      if (windowId && getViewerProfileId(windowId) !== profileId) {
        throw new Error("The profile changed while loading the GitHub issue.");
      }
      const current = resolve();
      if (
        credentialStore.getSecret(current.tokenRef || "") !== token ||
        gitHubLookupConnectionScope(current) !== scope
      ) {
        throw new Error("The GitHub connection changed while loading the issue.");
      }
    };
    const repository = `${target.owner}/${target.repo}`;
    const remote = parseGitHubRepositoryRemote(target.remoteUrl || `${origin}/${repository}.git`, origin);
    if (!remote || `${remote.owner}/${remote.repo}`.toLowerCase() !== repository.toLowerCase()) {
      throw new Error("The destination URL does not match the selected GitHub repository.");
    }
    assertGitHubRepositoryScope(connection, repository);
    assertGitHubRepositoryScope(connection, ref.repository);
    const sourceUrl = new URL(`/${ref.repository}/issues/${ref.number}`, origin).href;
    async function readIssue(discussionPage?: number) {
      assertCurrent();
      const result: GitHubIssueSearchResult = await readGitHub({ connection, token }, () =>
        github.searchIssues(connection, token, {
          query: `${ref.repository}#${ref.number}`,
          expectedIssueId: ref.issueId,
          ...(discussionPage ? { discussionPage } : { includeBody: true, lean: "read" as const }),
        }),
      );
      assertCurrent();
      const issue = result.exact && result.issues.length === 1 && result.issues[0];
      if (
        !issue ||
        issue.connectionId !== ref.connectionId ||
        issue.id !== ref.issueId ||
        issue.number !== ref.number ||
        issue.url.toLowerCase() !== sourceUrl.toLowerCase() ||
        issue.repository.toLowerCase() !== ref.repository.toLowerCase()
      ) {
        throw new Error("GitHub did not return the selected issue.");
      }
      return issue;
    }
    const issue = await readIssue();
    const comments = new Map((issue.discussion?.comments || []).map((comment) => [comment.id, comment]));
    let next = issue.discussion?.nextPage;
    let discussionIncomplete = issue.discussion?.state !== "complete" && !next;
    while (next && next <= 5 && !discussionIncomplete) {
      const page = (await readIssue(next)).discussion;
      for (const comment of page?.comments || []) comments.set(comment.id, comment);
      if (!page || (page.nextPage !== undefined && page.nextPage <= next)) {
        discussionIncomplete = true;
        break;
      }
      next = page.nextPage;
      discussionIncomplete = page.state !== "complete" && !next;
    }
    const text = [issue.body || "", ...Array.from(comments.values(), (comment) => comment.body)].join("\n");
    const refs = extractGitHubAttachmentReferences(text, new URL(origin).host);
    const item: GitHubWorkItem = {
      ref: {
        connectionId: ref.connectionId,
        repository: issue.repository,
        number: ref.number,
        issueId: ref.issueId,
        origin,
      },
      summary: issue.title.slice(0, 500),
      status: issue.state,
    };
    return {
      issueKey: `${issue.repository}#${ref.number}`,
      number: ref.number,
      repository,
      title: issue.title,
      url: sourceUrl,
      body: issue.body,
      bodyTruncated: issue.bodyTruncated,
      status: issue.state,
      comments: [...comments.values()],
      commentsPartial: discussionIncomplete || comments.size < (issue.discussion?.total || 0),
      attachments: refs.map((asset) => ({
        name: asset.alt || asset.url,
        read: async () => {
          assertCurrent();
          const result = await readGitHub({ connection, token }, () =>
            github.fetchIssueAttachment(
              connection,
              token,
              { repository: ref.repository, issueNumber: ref.number, assetUrl: asset.url },
              assertCurrent,
            ),
          );
          assertCurrent();
          if (result.state !== "ok") throw new Error("The GitHub attachment could not be read.");
          return { bytes: Buffer.from(result.data, "base64"), contentType: result.contentType };
        },
      })),
      assertCurrent,
      linkWorkspace: (workspace) => {
        workspace.githubWorkItems = [item];
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Internal MCP (agent) entry points. `windowId` is always an agent viewer id (see viewer-id.ts): a desktop-class
  // caller bound to the profile of the agent's tab, so every guard below that the UI handlers apply to a viewer
  // applies to the agent in the same way. They exist because the UI handlers are keyed on a workspace or on a
  // synced pull request, which an agent that names a repository and a number does not have.
  // ---------------------------------------------------------------------------
  function agentGitHubSession(connectionId: string, windowId: string | undefined) {
    if (!windowId || windowId.startsWith("remote:"))
      throw new Error("GitHub tools are available to an agent on this desktop only.");
    const profileId = getViewerProfileId(windowId);
    if (!profileId) throw new Error("The agent's profile is no longer available.");
    return { profileId, ...getViewerGitHubConnection(connectionId, windowId, profileId) };
  }

  // An agent that writes several times in a row (comment, labels, action) used to start one full sync of every
  // connection per write. The refresh is background work nobody awaits, so a trailing debounce merges a burst
  // into one sync that runs once the writes pause, or at the latest after a maximum wait so a steady stream of writes
  // cannot defer it forever. User-initiated refreshes the UI awaits do not go through this.
  const agentRefreshDelayMs = 4000;
  const agentRefreshMaxWaitMs = 15_000;
  let agentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let agentRefreshFirstAt = 0;
  const agentRefreshReasons = new Set<string>();
  function scheduleAgentRefresh(reason: string) {
    if (agentRefreshReasons.size === 0) agentRefreshFirstAt = Date.now();
    agentRefreshReasons.add(reason);
    if (agentRefreshTimer) clearTimeout(agentRefreshTimer);
    const delay = Math.max(0, Math.min(agentRefreshDelayMs, agentRefreshFirstAt + agentRefreshMaxWaitMs - Date.now()));
    agentRefreshTimer = setTimeout(() => {
      agentRefreshTimer = undefined;
      const reasons = [...agentRefreshReasons];
      agentRefreshReasons.clear();
      refreshGitHub().catch((error: unknown) => {
        log.warn("GitHub refresh after agent writes failed", { reasons, error: errorMessage(error) });
      });
    }, delay);
    // A pending refresh must not keep the process alive.
    agentRefreshTimer.unref?.();
  }

  const api = {
    async manageGitHubProject(payload: GitHubProjectManageRequest, windowId?: string): Promise<SavedGitHubProject[]> {
      if (windowId?.startsWith("remote:")) throw new Error("Manage attached GitHub projects from the desktop.");
      const request = githubProjectManageSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const confirmed: SavedGitHubProject | null =
        request.action === "attach"
          ? await readGitHub({ connection, token }, () => github.attachProject(connection, token, request.url))
          : null;
      const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("GitHub connection changed while verifying the project.");
      let result: SavedGitHubProject[] = [];
      await store.mutate((draft: AppState) => {
        const connections = draft.settings.integrations.github.connections as Array<{
          id: string;
          profileId?: string;
          hostUrl?: string;
          apiBaseUrl?: string;
          tokenRef?: string;
          enabled?: boolean;
          projects?: SavedGitHubProject[];
        }>;
        const saved = findOwnedConnection(connections, request.connectionId, profileId);
        if (
          (getViewerProfileId(windowId) || "default") !== profileId ||
          !saved ||
          saved.enabled === false ||
          gitHubLookupConnectionScope(saved) !== scope ||
          credentialStore.getSecret(saved.tokenRef || "") !== token
        )
          throw new Error("GitHub connection changed while saving the project.");
        const projectId = request.action === "remove" ? request.projectId : confirmed?.projectId;
        const viewId = request.action === "remove" ? request.viewId : confirmed?.viewId;
        result = (saved.projects || []).filter((item) => item.projectId !== projectId || item.viewId !== viewId);
        if (confirmed) result.push(confirmed);
        if (result.length > 50) throw new Error("Remove an attached view before adding more GitHub Projects.");
        saved.projects = result;
      });
      github.updateProjectAttachments(request.connectionId, result);
      broadcastState();
      return result;
    },

    async getGitHubProjectBoard(
      payload: GitHubProjectBoardRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubProjectBoard> {
      const request = githubProjectBoardSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const findProject = (projects: SavedGitHubProject[] | undefined) =>
        projects?.find((item) => item.projectId === request.projectId && item.viewId === request.viewId);
      const project = findProject(connection.projects);
      if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
      const scope = gitHubLookupConnectionScope(connection);
      const confirmedProject = { ...project };
      const verifyConnection = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        const saved = findProject(current.connection.projects);
        if (
          current.token !== token ||
          gitHubLookupConnectionScope(current.connection) !== scope ||
          !saved ||
          saved.accountId !== confirmedProject.accountId ||
          saved.url !== confirmedProject.url
        ) {
          throw new Error("The GitHub project connection changed while loading the board.");
        }
      };
      try {
        signal?.throwIfAborted();
        const response = await readGitHub({ connection, token }, () =>
          github.getProjectBoard(connection, token, confirmedProject, request.cursor, request.sourceDraftId, signal, {
            // An agent walks the pages itself; the UI keeps revalidating the saved view on every page.
            reuseResolved: Boolean(parseAgentViewerId(windowId) || parseAgentProfileViewerId(windowId)),
          }),
        );
        signal?.throwIfAborted();
        verifyConnection();
        return response;
      } catch (cause) {
        signal?.throwIfAborted();
        if (!request.cursor || !isTemporaryProjectReadFailure(cause)) throw cause;
        verifyConnection();
        throw new Error(gitHubProjectPageRetryMessage, { cause });
      }
    },

    async setGitHubProjectCardField(payload: GitHubProjectFieldChangeRequest, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub project cards from the desktop.");
      const request = githubProjectFieldChangeSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const findProject = (projects: SavedGitHubProject[] | undefined) =>
        projects?.find((item) => item.projectId === request.projectId && item.viewId === request.viewId);
      const project = findProject(connection.projects);
      if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
      const confirmedProject = { ...project };
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        const saved = findProject(current.connection.projects);
        if (
          current.token !== token ||
          gitHubLookupConnectionScope(current.connection) !== scope ||
          !saved ||
          saved.accountId !== confirmedProject.accountId ||
          saved.url !== confirmedProject.url
        ) {
          throw new Error("The GitHub project connection changed. Refresh the project before updating a card.");
        }
      };
      // A card field (a status, for one) shows in the issue detail and its project fields, so it is an issue write too.
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () =>
          github.setProjectCardField(connection, token, confirmedProject, request, () => {
            assertCurrent();
          }),
        ),
      );
      assertCurrent();
      return result;
    },

    async updateGitHubIssue(payload: GitHubIssueUpdateRequest, windowId?: string, source?: "mobile") {
      const request = githubIssueUpdateSchema.parse(payload);
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(
        request.connectionId,
        windowId,
        source,
      );
      assertGitHubRepositoryScope(connection, request.repository);
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.updateIssue(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      // The desktop's linked-issue card links the issue again after closing it; a phone cannot link.
      if (source === "mobile" && result.state === "confirmed" && request.action !== "comment") {
        await syncLinkedIssueState(connection, request.connectionId, result.issue, windowId, assertCurrent);
      }
      return result;
    },

    /** Changes an issue's status, for the desktop or a paired phone; the repository must be in scope. */
    async setGitHubIssueStatus(payload: GitHubIssueStatusChangeRequest, windowId?: string, source?: "mobile") {
      const request = githubIssueStatusChangeSchema.parse(payload);
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(
        request.connectionId,
        windowId,
        source,
      );
      assertGitHubRepositoryScope(connection, request.repository);
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.setIssueStatus(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      if (result.state === "confirmed") {
        // A status can close or reopen the issue, so the state stored on linked work items follows it. The write
        // itself succeeded: a failed sync is only logged, and the next link or read corrects the stored state.
        await syncLinkedIssueState(connection, request.connectionId, result.issue, windowId, assertCurrent);
      }
      return result;
    },

    async createGitHubIssue(payload: GitHubIssueCreateRequest, windowId?: string, source?: "mobile") {
      const request = githubIssueCreateSchema.parse(payload);
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(
        request.connectionId,
        windowId,
        source,
      );
      if (!isGitHubRepositoryInScope(connection, request.repository)) {
        return { state: "rejected" as const, message: "The repository is outside the configured GitHub scope." };
      }
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.createIssue(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      return result;
    },

    /** Whether `gh` can upload attachments for this connection. Desktop only: it reveals the host's `gh` login. */
    async getGitHubCliStatus(payload: GitHubCliStatusRequest, windowId?: string): Promise<GitHubCliStatus> {
      const request = githubCliStatusSchema.parse(payload);
      const { connection } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      return githubCliStatus({
        host: URL.parse(String(connection.hostUrl || "https://github.com"))?.host ?? "github.com",
        connectionLogin: typeof connection.currentUserLogin === "string" ? connection.currentUserLogin : undefined,
        refresh: request.refresh === true,
      });
    },

    /**
     * Adds files to an EXISTING issue with the user's own `gh` login (`gh issue edit --attach`). The issue was
     * created, or already existed, through the API path, so nothing here can lose it. Validates the caller and
     * every file synchronously, then answers with an operation id: the upload can outlive the relay's 30 s limit
     * and reports per-file results through the generic operation registry.
     */
    async addGitHubIssueAttachments(payload: GitHubIssueAddAttachmentsRequest, windowId?: string) {
      const request = githubIssueAddAttachmentsSchema.parse(payload);
      const operations = ctx.operations;
      if (!operations) throw new Error("Attachments are not available here.");
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      assertGitHubRepositoryScope(connection, request.repository);
      const host = URL.parse(String(connection.hostUrl || "https://github.com"))?.host ?? "github.com";
      if (host.toLowerCase() !== "github.com") {
        throw new Error("Attachments can be uploaded to github.com only, not to GitHub Enterprise Server.");
      }
      const profileId = getViewerProfileId(windowId) || "default";
      const files: Array<{ name: string; type: GitHubAttachmentType; bytes: Buffer }> = [];
      let total = 0;
      for (const file of request.files) {
        const bytes = Buffer.from(file.data, "base64");
        const problem = checkGitHubAttachmentFile(file.name, bytes.length);
        if (problem) throw new Error(`${file.name}: ${problem.message}`);
        const declared = githubAttachmentTypeOfName(file.name)!;
        const actual = sniffGitHubAttachmentType(bytes);
        const sameFamily = (type?: GitHubAttachmentType) => (type === "mp4" || type === "mov" ? "mp4" : type);
        if (!actual || sameFamily(actual) !== sameFamily(declared)) {
          throw new Error(`${file.name}: The file's content does not match its type.`);
        }
        total += bytes.length;
        files.push({ name: file.name, type: declared, bytes });
      }
      if (total > GITHUB_ATTACHMENT_MAX_TOTAL_BYTES) throw new Error("The files are too large to upload in one go.");

      // Records of finished uploads older than the 24 h the payload keeps results for are dropped here.
      const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
      for (const record of operations.list(profileId)) {
        if (
          record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS &&
          record.finishedAt &&
          Date.parse(record.finishedAt) < staleBefore
        )
          await operations.discard(record.operationId, profileId);
      }

      const operationKey = randomUUID();
      const uploadFiles = async (handle: Parameters<OperationRunner>[0]) => {
        let results: GitHubAttachmentFileResult[];
        const status = await githubCliStatus({
          host,
          connectionLogin: typeof connection.currentUserLogin === "string" ? connection.currentUserLogin : undefined,
        });
        if (!status.ok) {
          const help = githubCliHelp(status);
          const message = `${help.title}.${status.detail ? ` ${status.detail}` : ""}`;
          results = files.map(({ name }) => ({ name, state: "failed" as const, message }));
          log.warn("github issue attachments not uploaded: gh unusable", {
            reason: status.reason,
            repository: request.repository,
            issueNumber: request.issueNumber,
            detail: status.detail,
          });
        } else {
          assertCurrent();
          results = await uploadAttachmentsWithGh(
            { run: githubCliRunner },
            {
              host,
              repository: request.repository,
              issueNumber: request.issueNumber,
              files,
              // A progress line that cannot be saved must not abort the upload: the per-file results would be lost
              // and a retry would attach the files again.
              onProgress: (index, done) =>
                handle
                  .update({
                    step: formatAttachmentStep(
                      Math.min(index + 1, files.length),
                      files.length,
                      done.map(({ state }) => state),
                    ),
                  })
                  .catch((cause: unknown) =>
                    log.warn("attachment progress not saved", { error: String((cause as Error)?.message ?? cause) }),
                  ),
            },
          );
        }
        log.info("github issue attachments finished", {
          repository: request.repository,
          issueNumber: request.issueNumber,
          uploaded: results.filter(({ state }) => state === "uploaded").length,
          failed: results.filter(({ state }) => state === "failed").length,
          uncertain: results.filter(({ state }) => state === "uncertain").length,
        });
        const result: GitHubAttachmentsOperationResult = {
          repository: request.repository,
          issueNumber: request.issueNumber,
          files: results.map((entry) => ({
            ...entry,
            ...(entry.message ? { message: redactGhOutput(entry.message) } : {}),
          })),
        };
        return result as unknown as Record<string, unknown>;
      };
      const runUpload: OperationRunner = (handle) => withIssueWrite(connection, token, () => uploadFiles(handle));
      const { record } = await operations.accept(
        {
          kind: OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
          profileId,
          originWorkspaceId: "github-issue-attachments",
          idempotencyKey: operationKey,
          inputHash: operationKey,
          initialStep: formatAttachmentStep(1, files.length, []),
          // Names and sizes only: never the files, and never anything a later restart could replay.
          intent: {
            connectionId: request.connectionId,
            repository: request.repository,
            issueNumber: request.issueNumber,
            files: files.map(({ name, bytes }) => ({ name, size: bytes.length })),
          },
        },
        runUpload,
      );
      return { operationId: record.operationId };
    },

    /** One attachment of an issue for inline display, read with the connection's token. See the fetch module. */
    async getGitHubIssueAttachment(
      payload: GitHubIssueAttachmentRequest,
      windowId?: string,
    ): Promise<GitHubIssueAttachmentResult> {
      const request = githubIssueAttachmentSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, request.repository);
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("The GitHub connection changed while loading the attachment.");
        }
      };
      try {
        const result = await readGitHub({ connection, token }, () =>
          github.fetchIssueAttachment(
            connection,
            token,
            { repository: request.repository, issueNumber: request.issueNumber, assetUrl: request.assetUrl },
            assertCurrent,
          ),
        );
        assertCurrent();
        return result;
      } catch (error) {
        if (error instanceof AttachmentFetchInputError) throw new Error(error.message, { cause: error });
        throw error;
      }
    },

    async linkGitHubIssue(payload: GitHubIssueLinkRequest, windowId?: string) {
      const { workspaceId, ref } = githubIssueLinkSchema.parse(payload);
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub issues from the desktop.");
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const workspace = findWorkspace(getState(), workspaceId);
      if (!workspace || !canLinkGitHubWorkItem(workspace)) throw new Error("Choose an existing Git workspace.");
      const { item, assertCurrent } = await resolveGitHubIssueWorkItem(ref, windowId);
      const origin = item.ref.origin;
      const profileId = getViewerProfileId(windowId) || "default";
      await store.mutate((draft: AppState) => {
        assertCurrent();
        const current: WorkspaceState | null = findWorkspace(draft, workspaceId);
        if (!current || (current.profileId || "default") !== profileId || !canLinkGitHubWorkItem(current)) {
          throw new Error("Workspace changed before the GitHub issue was linked.");
        }
        const items = current.githubWorkItems || (current.githubWorkItems = []);
        const index = items.findIndex(
          ({ ref: currentRef }) =>
            currentRef.origin === origin &&
            currentRef.connectionId === item.ref.connectionId &&
            currentRef.issueId === item.ref.issueId,
        );
        if (index >= 0) items[index] = item;
        else {
          if (items.length >= githubWorkItemLimit)
            throw new Error("This workspace already has 20 linked GitHub issues.");
          items.push(item);
        }
      });
      broadcastState();
      return { ok: true as const };
    },

    async unlinkGitHubIssue(payload: GitHubIssueUnlinkRequest, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub issue links from the desktop.");
      const { workspaceId, ref, origin } = githubIssueUnlinkSchema.parse(payload);
      if (gitHubWorkItemOrigin(origin) !== origin) throw new Error("Choose a valid GitHub issue link.");
      const profileId = getViewerProfileId(windowId) || "default";
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      await store.mutate((draft: AppState) => {
        const current: WorkspaceState | null = findWorkspace(draft, workspaceId);
        if (
          !current ||
          (getViewerProfileId(windowId) || "default") !== profileId ||
          (current.profileId || "default") !== profileId
        ) {
          throw new Error("Workspace changed before the GitHub issue was unlinked.");
        }
        current.githubWorkItems = current.githubWorkItems?.filter(
          (item) => item.ref.origin !== origin || !sameGitHubIssueRef(item.ref, ref),
        );
      });
      broadcastState();
      return { ok: true as const };
    },

    async searchGitHubIssues(
      payload: GitHubIssueSearchRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubIssueSearchResult> {
      const request = githubIssueSearchSchema.parse(payload);
      const remote = windowId?.startsWith("remote:") === true;
      const viewerProfile = getViewerProfileId(windowId);
      if (remote && !viewerProfile) throw new Error("The calling profile is no longer available.");
      const profileId = viewerProfile || "default";
      const tokenForConnection = () => {
        if ((getViewerProfileId(windowId) || (remote ? null : "default")) !== profileId) {
          throw new Error("The active profile changed while searching GitHub.");
        }
        const polled = findOwnedConnection(getGitHubConnections(getState()), request.connectionId, profileId);
        const connection =
          polled ||
          (remote ? scopedDevelopmentConnection(getState, "github", request.connectionId, profileId)() : undefined);
        if (!connection || connection.enabled === false) throw new Error("The GitHub connection is unavailable.");
        const token = credentialStore.getSecret(connection.tokenRef || "");
        if (!token) throw new Error("The GitHub connection has no token.");
        return { connection, token };
      };
      const { connection, token } = tokenForConnection();
      const connectionScope = gitHubLookupConnectionScope(connection);
      const resolveRepositoryScope = () => {
        if (request.repository) {
          if (request.workspaceId) throw new Error("Choose either the workspace or a GitHub repository for searching.");
          const repository = request.repository.toLowerCase();
          const repositories: string[] = connection.repositoryFilters || [];
          const owners: string[] = connection.ownerFilters || [];
          if (
            repositories.length
              ? !repositories.some((entry) => entry.toLowerCase() === repository)
              : owners.length && !owners.some((owner) => owner.toLowerCase() === repository.split("/")[0])
          ) {
            throw new Error("The repository is outside the configured GitHub search scope.");
          }
          return repository;
        }
        if (!request.workspaceId) return undefined;
        assertWorkspaceInViewerProfile(request.workspaceId, windowId);
        const workspace = findWorkspace(getState(), request.workspaceId);
        if (workspace?.review?.provider !== "github" || workspace.review.connectionId !== connection.id) {
          throw new Error("The workspace is not linked to the selected GitHub connection.");
        }
        const repo = workspace.review.repository;
        const remote = parseGitHubRepositoryRemote(repo?.remoteUrl || "", connection.hostUrl || "https://github.com");
        if (remote) return `${remote.owner}/${remote.repo}`.toLowerCase();
        if (repo?.remoteUrl || !repo?.fullName) {
          throw new Error("The workspace repository could not be verified on the selected GitHub host.");
        }
        return repo.fullName.toLowerCase();
      };
      const repositoryScope = resolveRepositoryScope();
      const { anywhereOnGitHub, cacheOnly, forceRefresh, ...search } = request;
      signal?.throwIfAborted();
      const reads = ctx.githubIssueReads;
      // An agent's write guard compares against what GitHub says now, so that read is never stored or served stored.
      const cacheable = Boolean(reads) && search.lean !== "write";
      const loadIssues = async (): Promise<GitHubIssueLoaded<GitHubIssueSearchResult>> => {
        // A degraded detail or an incomplete search page is answered but not kept for the whole TTL.
        let skipStore = false as boolean;
        const value: GitHubIssueSearchResult = await readGitHub({ connection, token }, () =>
          github.searchIssues(connection, token, {
            ...search,
            repositoryScope,
            ...(!anywhereOnGitHub && {
              readAccountOwners: () => github.listAccountRepositoryOwners(connection, token),
            }),
            markUncacheable: () => {
              skipStore = true;
            },
            ...(signal && { signal }),
          }),
        );
        return { value, ...(skipStore && { skipStore: true as const }) };
      };
      let result: GitHubIssueSearchResult;
      if (cacheable) {
        // The resolved repository scope stands in for the workspace and the repository the request named.
        const shape: Record<string, unknown> = { ...search };
        delete shape.workspaceId;
        delete shape.repository;
        const detail = Boolean(
          search.includeBody ||
          search.expectedIssueId ||
          search.discussionPage ||
          search.activityPage ||
          search.projectPage ||
          search.projectActivityPage ||
          search.lean,
        );
        const cached = await reads!.read<GitHubIssueSearchResult>({
          connectionId: connection.id,
          scope: gitHubIssueCacheScope(connection, token),
          key: `${detail ? "detail" : "search"}:v1:${canonicalJson({ ...shape, repositoryScope, anywhereOnGitHub })}`,
          ttlMs: detail ? GITHUB_ISSUE_DETAIL_TTL_MS : GITHUB_ISSUE_SEARCH_TTL_MS,
          options: { cacheOnly, forceRefresh },
          signal,
          load: loadIssues,
        });
        if (!cached) return { issues: [], exact: false, partial: false, cacheMiss: true as const };
        result = cached;
      } else {
        result = (await loadIssues()).value!;
      }
      signal?.throwIfAborted();
      const current = tokenForConnection();
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== connectionScope) {
        throw new Error("The GitHub connection changed while searching.");
      }
      if (resolveRepositoryScope() !== repositoryScope) {
        throw new Error("The workspace repository changed while searching GitHub.");
      }
      return result;
    },
    async githubIssueFilterOptions(payload: GitHubIssueFilterOptionsRequest, windowId?: string) {
      const request = githubIssueFilterOptionsSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      if (request.repository) assertGitHubRepositoryScope(connection, request.repository);
      // Without a repository the configured ones stand in, capped so a wide scope does not fan out into many reads.
      const repositories = request.repository
        ? [request.repository]
        : ((connection.repositoryFilters || []) as string[])
            .filter((slug) => /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(slug))
            .slice(0, 5);
      if (!repositories.length) return { labels: [], milestones: [], users: [] };
      const load = async () => {
        const value = await readGitHub({ connection, token }, () =>
          github.listIssueFilterOptions(connection, token, repositories),
        );
        // A repository that could not be read thins the suggestions out; that answer is not kept for five minutes.
        return { value, ...(value.partial && { skipStore: true as const }) };
      };
      const reads = ctx.githubIssueReads;
      if (!reads) return (await load()).value;
      // Without `cacheOnly` a read always answers.
      const options = await reads.read<GitHubIssueFilterOptions>({
        connectionId: connection.id,
        scope: gitHubIssueCacheScope(connection, token),
        key: `filters:v1:${canonicalJson(repositories.map((slug) => slug.toLowerCase()).sort())}`,
        ttlMs: GITHUB_ISSUE_FILTER_OPTIONS_TTL_MS,
        load,
      });
      return options as GitHubIssueFilterOptions;
    },
    async setGitHubFileViewed(payload: GitHubFileViewed, windowId?: string) {
      const { prKey, path, headSha, baseSha, viewed } = githubFileViewedSchema.parse(payload);
      assertPrInViewerProfile(prKey, windowId);
      await github.setFileViewed(prKey, path, { headSha, baseSha }, viewed, getViewerProfileId(windowId));
      broadcastState();
      return getPayload();
    },
    async setGitHubCommentReaction(payload: GitHubReactionRequest, windowId?: string) {
      const request = gitHubCommentReactionSchema.parse(payload);
      assertPrInViewerProfile(request.prKey, windowId);
      await github.setCommentReaction(request, getViewerProfileId(windowId));
      await refreshGitHub().catch(() => undefined);
      broadcastState();
      return getPayload();
    },
    async setGitHubReviewThreadResolved(payload: GitHubReviewThreadResolution, windowId?: string) {
      const { prKey, rootCommentId, resolved } = githubReviewThreadResolutionSchema.parse(payload);
      assertPrInViewerProfile(prKey, windowId);
      await github.setReviewThreadResolved(prKey, rootCommentId, resolved, getViewerProfileId(windowId));
      broadcastState();
      return getPayload();
    },
    async getGitHubReviewHistory(
      payload: GitHubReviewHistoryRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubReviewHistoryResult> {
      const request = gitHubReviewHistorySchema.parse(payload);
      assertPrInViewerProfile(request.prKey, windowId);
      const result = await github.getReviewHistory(request, signal, getViewerProfileId(windowId));
      assertPrInViewerProfile(request.prKey, windowId);
      return result;
    },
  };
  return {
    api,
    githubDevelopmentSource,
    getCurrentGitHubIssueConnection,
    resolveGitHubIssueWorkItem,
    agentGitHubSession,
    scheduleAgentRefresh,
  };
}
