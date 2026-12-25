import path from "node:path";
import { getLogger } from "./logger.js";
import {
  type Runtime,
  isDesktopPrivateSshSession,
  isSshPromptRefused,
  JIRA_UPSTREAM_FAILURE_STATUS,
  SSH_FILE_ERROR_STATUS,
} from "./remote-server-support.js";
import { remoteViewerId } from "./viewer-id.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import {
  validateIpc,
  jiraMyIssuesRequestSchema,
  jiraOwnIssuesQuerySchema,
  jiraOwnIdentitySchema,
  jiraRecentListSchema,
  jiraWorkspaceViewsGetSchema,
  jiraWorkspaceViewSaveSchema,
  jiraWorkspaceProjectScopeGetSchema,
  jiraWorkspaceProjectScopeSetSchema,
  jiraWorkspaceViewRenameSchema,
  jiraWorkspaceViewReorderSchema,
  jiraWorkspaceViewTargetSchema,
  jiraWorkspaceViewRefreshSchema,
  jiraRememberSearchSchema,
  jiraRememberIssueViewedSchema,
  jiraConnectionIdSchema,
  jiraSearchSchema,
  jiraIssueLookupSchema,
  jiraRemoteCommentsSchema,
  jiraAttachmentLookupSchema,
  jiraBoardSearchSchema,
  jiraBoardViewSchema,
  jiraBoardQuickFiltersSchema,
  jiraUserSearchSchema,
  taskRejectVerdictSchema,
  taskResendInstructionSchema,
  terminalSessionSchema,
  dockerActionSchema,
  dockerLogsUpdateSchema,
  dockerLogsCloseSchema,
  dockerShellCloseSchema,
  dockerInspectSchema,
  dockerTopSchema,
  dockerStatsSchema,
  dockerResourceRefSchema,
  dockerRemoveSchema,
  dockerPruneSchema,
  dockerSystemDfSchema,
  dockerVolumeBrowseSchema,
  dockerComposeActionSchema,
  nativeWorkspaceDirectoryListSchema,
  nativeWorkspaceDirectoryCreateSchema,
  nativeWorkspaceCreateSchema,
  nativeWorkspaceProfileSchema,
  nativeScratchpadKeepSchema,
  nativeScratchpadDiscardSchema,
  dockerLogsOpenSchema,
  dockerShellOpenSchema,
  gitInterestSchema,
  gitRefreshSchema,
} from "./ipc-schemas.js";
import { JiraRequestError } from "./jira/jira-manager.js";
import { SshFileError } from "./ssh/ssh-file-error.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json, readRequestBody, type ResponseWithCtx, getClientIdFromRequest } from "./remote-http-io.js";
import { NativeWorkspaceError } from "./native-workspace-errors.js";
import { sanitizeSettingsFromRemote } from "./remote-settings-sanitizer.js";
import { targetBelongsToCaller } from "./remote-attachment-routes.js";
import { servesRemoteCore } from "./remote-core.js";
import { mutationAck } from "./remote-response-adapter.js";
import { errorMessage } from "../shared/error-message.js";

const log = getLogger("remote-server");

/**
 * Read the approval-log filters off the query string. Only the fields the
 * store understands are forwarded, and the numeric ones are clamped by the
 * store itself (limit is capped at 500 there).
 */
function approvalAuditLogFilters(url: URL, profileId: string): Record<string, unknown> {
  const limit = Number(url.searchParams.get("limit"));
  const offset = Number(url.searchParams.get("offset"));
  const afterId = Number(url.searchParams.get("afterId"));
  const beforeId = Number(url.searchParams.get("beforeId"));
  return {
    from: url.searchParams.get("from") || undefined,
    to: url.searchParams.get("to") || undefined,
    // The keyset cursors a remote Notification Center pages its back-fill
    // with. Not a scope: `profileId` below is still the only thing deciding
    // WHOSE rows come back, and the store ignores a non-positive cursor.
    afterId: Number.isFinite(afterId) && afterId > 0 ? Math.floor(afterId) : undefined,
    beforeId: Number.isFinite(beforeId) && beforeId > 0 ? Math.floor(beforeId) : undefined,
    search: url.searchParams.get("search") || undefined,
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined,
    offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : undefined,
    // Scope, not decoration. `profileId` comes from the SERVER's view of the
    // caller's bound session — never from a query parameter — so a client
    // cannot ask for another profile's trail by editing the URL.
    profileId: profileId || undefined,
  };
}

/** An unauthenticated caller chooses the path, so what reaches the logs is cut. */
export const loggedPath = (path: string) => (path.length > 200 ? `${path.slice(0, 200)}…[truncated]` : path);

type ApiRouteHandler = (
  runtime: Runtime,
  body: Record<string, unknown>,
  caller?: { sessionId: string; profileId: string; mobile: boolean },
) => unknown;

/** The viewer id of a profile-confined paired phone, or undefined for every other caller. */
const phoneViewerId = (caller?: { sessionId: string; mobile: boolean }) =>
  caller?.mobile ? remoteViewerId(caller.sessionId) : undefined;

/**
 * Plain POST routes: `json(response, 200, await handler(runtime, body))` is
 * the whole dispatch (handler may return a value directly or a Promise —
 * `await` on a non-Promise just resolves to it). Routes that need something
 * structurally different — an extra `broadcast` callback (docker/logs/open,
 * docker/shell/open), extra request context for its audit log
 * (/api/settings/update), or a non-200 response (the SSH administration
 * block) — stay as explicit cases in handleApiRequest instead of appearing
 * here.
 */
const API_ROUTES: Record<string, ApiRouteHandler> = {
  // This only creates/returns the caller's local inbox workspace. The profile is resolved from
  // the authenticated remote client, never from request data.
  "/api/jira/ensure-workspace": (runtime, body, caller) => {
    if (!caller?.mobile) return runtime.jiraRemoteEnsureWorkspace(caller?.profileId || "");
    if (!caller.profileId || !caller.sessionId) {
      throw new ClientRequestError("Jira inbox creation requires a mobile session bound to a profile.", 403);
    }
    if (Object.keys(body).length > 0) {
      throw new ClientRequestError("Jira inbox creation expects an empty request body.", 400);
    }
    if (!runtime.jiraMobileEnsureWorkspace) {
      throw new ClientRequestError("Mobile Jira inbox creation is unavailable on this desktop.", 501);
    }
    return runtime.jiraMobileEnsureWorkspace(caller.profileId, caller.sessionId);
  },
  "/api/jira/connections": (runtime, _body, caller) => runtime.jiraRemoteListConnections(caller?.profileId || ""),
  "/api/jira/polling/nudge": (runtime, _body, caller) => runtime.jiraRemoteNudgePolling(caller?.profileId || ""),
  "/api/jira/my-issues": (runtime, body, caller) =>
    runtime.jiraRemoteMyIssues(
      validateIpc(jiraMyIssuesRequestSchema, body ?? {}, "/api/jira/my-issues"),
      caller?.profileId || "",
    ),
  "/api/jira/own-issues-query": (runtime, body, caller) =>
    runtime.jiraRemoteBuildOwnIssuesQuery(
      validateIpc(jiraOwnIssuesQuerySchema, body, "/api/jira/own-issues-query"),
      caller?.profileId || "",
    ),
  "/api/jira/own-identity/verify": (runtime, body, caller) =>
    runtime.jiraRemoteVerifyOwnIdentity(
      validateIpc(jiraOwnIdentitySchema, body, "/api/jira/own-identity/verify"),
      caller?.profileId || "",
    ),
  "/api/jira/own-identity/set": (runtime, body, caller) =>
    runtime.jiraRemoteSetOwnIdentity(
      validateIpc(jiraOwnIdentitySchema, body, "/api/jira/own-identity/set"),
      caller?.profileId || "",
    ),
  "/api/jira/recent-searches": (runtime, body, caller) =>
    runtime.jiraRemoteGetRecentSearches(
      validateIpc(jiraRecentListSchema, body, "/api/jira/recent-searches"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/get": (runtime, body, caller) =>
    runtime.jiraRemoteGetWorkspaceViews(
      validateIpc(jiraWorkspaceViewsGetSchema, body, "/api/jira/workspace-views/get"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/save": (runtime, body, caller) =>
    runtime.jiraRemoteSaveWorkspaceView(
      validateIpc(jiraWorkspaceViewSaveSchema, body, "/api/jira/workspace-views/save"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-project-scope/get": (runtime, body, caller) =>
    runtime.jiraRemoteGetWorkspaceProjectScope(
      validateIpc(jiraWorkspaceProjectScopeGetSchema, body, "/api/jira/workspace-project-scope/get"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-project-scope/set": (runtime, body, caller) =>
    runtime.jiraRemoteSetWorkspaceProjectScope(
      validateIpc(jiraWorkspaceProjectScopeSetSchema, body, "/api/jira/workspace-project-scope/set"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/rename": (runtime, body, caller) =>
    runtime.jiraRemoteRenameWorkspaceView(
      validateIpc(jiraWorkspaceViewRenameSchema, body, "/api/jira/workspace-views/rename"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/reorder": (runtime, body, caller) =>
    runtime.jiraRemoteReorderWorkspaceViews(
      validateIpc(jiraWorkspaceViewReorderSchema, body, "/api/jira/workspace-views/reorder"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/remove": (runtime, body, caller) =>
    runtime.jiraRemoteRemoveWorkspaceView(
      validateIpc(jiraWorkspaceViewTargetSchema, body, "/api/jira/workspace-views/remove"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/active": (runtime, body, caller) =>
    runtime.jiraRemoteSetWorkspaceActiveView(
      validateIpc(jiraWorkspaceViewTargetSchema, body, "/api/jira/workspace-views/active"),
      caller?.profileId || "",
    ),
  "/api/jira/workspace-views/refresh": (runtime, body, caller) =>
    runtime.jiraRemoteRefreshWorkspaceViews(
      validateIpc(jiraWorkspaceViewRefreshSchema, body, "/api/jira/workspace-views/refresh"),
      caller?.profileId || "",
    ),
  "/api/jira/recent-searches/remember": (runtime, body, caller) =>
    runtime.jiraRemoteRememberSearch(
      validateIpc(jiraRememberSearchSchema, body, "/api/jira/recent-searches/remember"),
      caller?.profileId || "",
    ),
  "/api/jira/recent-issues": (runtime, body, caller) =>
    runtime.jiraRemoteGetRecentIssues(
      validateIpc(jiraRecentListSchema, body, "/api/jira/recent-issues"),
      caller?.profileId || "",
    ),
  "/api/jira/recent-issues/viewed": (runtime, body, caller) =>
    runtime.jiraRemoteRememberIssueViewed(
      validateIpc(jiraRememberIssueViewedSchema, body, "/api/jira/recent-issues/viewed"),
      caller?.profileId || "",
    ),
  "/api/jira/queries": (runtime, body, caller) =>
    runtime.jiraRemoteListQueries(
      validateIpc(jiraConnectionIdSchema, body.connectionId, "/api/jira/queries"),
      caller?.profileId || "",
    ),
  // Jira is remote-read only. The caller profile comes from the authenticated remote session, never from the body.
  "/api/jira/search": (runtime, body, caller) =>
    runtime.jiraRemoteSearchIssues(validateIpc(jiraSearchSchema, body, "/api/jira/search"), caller?.profileId || ""),
  "/api/jira/issue": (runtime, body, caller) =>
    runtime.jiraRemoteGetIssue(validateIpc(jiraIssueLookupSchema, body, "/api/jira/issue"), caller?.profileId || ""),
  "/api/jira/comments": (runtime, body, caller) =>
    runtime.jiraRemoteListComments(
      validateIpc(jiraRemoteCommentsSchema, body, "/api/jira/comments"),
      caller?.profileId || "",
    ),
  "/api/jira/attachment/content": (runtime, body, caller) =>
    runtime.jiraRemoteGetAttachmentImage(
      validateIpc(jiraAttachmentLookupSchema, body, "/api/jira/attachment/content"),
      caller?.profileId || "",
    ),
  "/api/jira/boards": (runtime, body, caller) =>
    runtime.jiraRemoteListBoards(
      validateIpc(jiraConnectionIdSchema, body.connectionId, "/api/jira/boards"),
      caller?.profileId || "",
    ),
  "/api/jira/projects": (runtime, body, caller) =>
    runtime.jiraRemoteListProjects(
      validateIpc(jiraConnectionIdSchema, body.connectionId, "/api/jira/projects"),
      caller?.profileId || "",
    ),
  "/api/jira/boards/search": (runtime, body, caller) =>
    runtime.jiraRemoteSearchBoards(
      validateIpc(jiraBoardSearchSchema, body, "/api/jira/boards/search"),
      caller?.profileId || "",
    ),
  "/api/jira/board-view": (runtime, body, caller) =>
    runtime.jiraRemoteBoardView(
      validateIpc(jiraBoardViewSchema, body, "/api/jira/board-view"),
      caller?.profileId || "",
    ),
  "/api/jira/board-quick-filters": (runtime, body, caller) =>
    runtime.jiraRemoteBoardQuickFilters(
      validateIpc(jiraBoardQuickFiltersSchema, body, "/api/jira/board-quick-filters"),
      caller?.profileId || "",
    ),
  "/api/jira/users/search": (runtime, body, caller) =>
    runtime.jiraRemoteSearchUsers(
      validateIpc(jiraUserSearchSchema, body, "/api/jira/users/search"),
      caller?.profileId || "",
    ),
  "/api/azure/refresh": (runtime) => runtime.refreshAzureState(),
  "/api/azure/audit-log/query": (runtime, body, caller) => runtime.queryAzureAuditLog(body, phoneViewerId(caller)),
  "/api/azure/audit-log/stats": (runtime, body, caller) => runtime.getAzureAuditStats(body, phoneViewerId(caller)),
  // /api/azure/pull-request/open, /seen, /comment, /thread-status and /vote are
  // all handled in the outer dispatch (slotAwareRoute) so they resolve the
  // bound viewer id from the remote-client registry and reject cross-profile
  // PRs; reaching here would mean the route bypassed that intercept.
  "/api/review-bridge/agent-prompt/reset": (runtime) => runtime.resetAgentPrompts(),
  // /api/review-bridge/pull-request/sync is handled in the outer dispatch
  // (slotAwareRoute) so it resolves the caller's viewer id and refuses to
  // publish drafts to a PR outside the caller's profile.
  // /api/azure/pull-request/vote is handled in the outer dispatch
  // (slotAwareRoute) so it resolves the caller's viewer id and rejects a vote
  // on a PR outside the caller's profile.
  "/api/azure/create-pull-request": (runtime, body) => runtime.azureCreatePullRequest(body),
  "/api/azure/list-remote-branches": (runtime, body) => runtime.azureListRemoteBranches(body),
  "/api/azure/quickfix/list-projects": (runtime, body) => runtime.azureQuickFixListProjects(body),
  "/api/azure/quickfix/list-repositories": (runtime, body) => runtime.azureQuickFixListRepositories(body),
  "/api/azure/quickfix/list-branches": (runtime, body) => runtime.azureQuickFixListBranches(body),
  // /api/azure/quickfix/create is handled in the outer dispatch (slot-aware).
  // /api/azure/rerun-check is handled in the outer dispatch (slotAwareRoute) so
  // it resolves the caller's viewer id and refuses a cross-profile prKey.
  // Pipelines tab — connectionId-addressed reads/actions, handled inline like
  // the quickfix reads above (they don't touch local workspace/slot state).
  "/api/azure/pipelines/list": (runtime, body) => runtime.listAzurePipelines(body),
  "/api/azure/pipelines/runs": (runtime, body) => runtime.listAzurePipelineRuns(body),
  "/api/azure/pipelines/run-seed": (runtime, body) => runtime.getAzurePipelineRunSeed(body),
  "/api/azure/pipelines/run-parameters": (runtime, body) => runtime.getAzurePipelineRunParameters(body),
  "/api/azure/pipelines/refs": (runtime, body) => runtime.getAzurePipelineRefs(body),
  "/api/azure/pipelines/commits": (runtime, body) => runtime.getAzurePipelineCommits(body),
  "/api/azure/pipelines/run": (runtime, body) => runtime.runAzurePipeline(body),
  "/api/azure/pipelines/run-status": (runtime, body) => runtime.getAzurePipelineRunStatus(body),
  "/api/azure/pipelines/cancel": (runtime, body) => runtime.cancelAzureBuild(body),
  "/api/azure/pipelines/build-log": (runtime, body) => runtime.getAzureBuildLog(body),
  "/api/azure/pipelines/run-detail": (runtime, body) => runtime.getAzurePipelineRunDetail(body),

  // --- GitHub ---
  "/api/github/refresh": (runtime) => runtime.refreshGitHubState(),
  "/api/github/audit-log/query": (runtime, body, caller) => runtime.queryGitHubAuditLog(body, phoneViewerId(caller)),
  "/api/github/audit-log/stats": (runtime, body, caller) => runtime.getGitHubAuditStats(body, phoneViewerId(caller)),
  // /api/github/pull-request/open, /seen, /comment and /review are handled in
  // the outer dispatch (slotAwareRoute) so they resolve the bound viewer id
  // from the remote-client registry and reject cross-profile PRs.
  // /api/github/rerun-check is handled in the outer dispatch (slotAwareRoute)
  // so it resolves the caller's viewer id and refuses a cross-profile prKey.
  "/api/github/quickfix/list-repos": (runtime, body) => runtime.githubQuickFixListRepos(body),
  "/api/github/quickfix/list-branches": (runtime, body) => runtime.githubQuickFixListBranches(body),
  // /api/github/quickfix/create is handled in the outer dispatch (slot-aware).

  // --- GitLab ---
  // Same shape as GitHub's: connection save/delete, PR mutations, rerun/cancel, open-by-reference and
  // quickfix/create are slot-aware (outer dispatch); job-log is a GET detail route (DETAIL_ROUTES).
  // The connection payload is strict (no `apiBaseUrl` / `tokenRef` from a client), on this path too.
  "/api/gitlab/refresh": (runtime) => runtime.refreshGitLabState(),
  // audit-log/query|stats, list-remote-branches, create-pull-request and quickfix/list-repos|list-branches are
  // handled in the outer dispatch (slotAwareRoute): they read a connection's token / audit rows, so the runtime
  // must know the caller's profile.

  // --- Telegram ---
  // verify-connection, detect-chats and save-connection are handled in the outer
  // dispatch (slotAwareRoute) so they resolve the caller's profile.
  "/api/telegram/delete-connection": (runtime, body) => runtime.deleteTelegramConnection(body.connectionId),
  "/api/telegram/refresh": (runtime) => runtime.refreshTelegramState(),

  "/api/remote/token/regenerate": (runtime) => runtime.regenerateRemoteToken(),
  "/api/tunnel/refresh": (runtime) => runtime.refreshTunnelState(),
  "/api/tunnel/create": (runtime) => runtime.createCloudflareTunnel(),
  "/api/tunnel/stop": (runtime) => runtime.stopCloudflareTunnel(),

  "/api/claude-hook/configure": (runtime) => runtime.configureClaudeHook(),
  "/api/claude-hook/remove": (runtime) => runtime.removeClaudeHook(),
  "/api/claude-hook/status": (runtime) => runtime.getClaudeHookStatus(),
  "/api/gemini-hook/configure": (runtime) => runtime.configureGeminiHook(),
  "/api/gemini-hook/remove": (runtime) => runtime.removeGeminiHook(),
  "/api/gemini-hook/status": (runtime) => runtime.getGeminiHookStatus(),
  "/api/claude-hook/test": (runtime) => runtime.testClaudeHook(),
  "/api/gemini-hook/test": (runtime) => runtime.testGeminiHook(),
  "/api/codex-hook/configure": (runtime) => runtime.configureCodexHook(),
  "/api/codex-hook/remove": (runtime) => runtime.removeCodexHook(),
  "/api/codex-hook/status": (runtime) => runtime.getCodexHookStatus(),
  "/api/codex-hook/test": (runtime) => runtime.testCodexHook(),
  "/api/copilot-hook/configure": (runtime) => runtime.configureCopilotHook(),
  "/api/copilot-hook/remove": (runtime) => runtime.removeCopilotHook(),
  "/api/copilot-hook/status": (runtime) => runtime.getCopilotHookStatus(),
  "/api/copilot-hook/test": (runtime) => runtime.testCopilotHook(),
  "/api/opencode-hook/configure": (runtime) => runtime.configureOpencodeHook(),
  "/api/opencode-hook/remove": (runtime) => runtime.removeOpencodeHook(),
  "/api/opencode-hook/status": (runtime) => runtime.getOpencodeHookStatus(),
  "/api/opencode-hook/test": (runtime) => runtime.testOpencodeHook(),

  "/api/check-command": (runtime, body) => runtime.checkCommand(body.command),

  // --- Task runner ---
  "/api/task/recheck-claude": (runtime) => runtime.recheckClaude(),
  "/api/task/check-providers": (runtime) => runtime.checkProviders(),
  "/api/task/check-git-repo": (runtime, body) => runtime.checkIsGitRepo(String(body?.cwd || "")),
  "/api/fs/probe-directory": (runtime, body) => runtime.probeDirectory(String(body?.cwd || "")),
  // /api/task/create is handled in the outer dispatch (slot-aware).
  "/api/task/reject-verdict": (runtime, body, caller) => {
    const { workspaceId, feedback } = validateIpc(taskRejectVerdictSchema, body, "POST /api/task/reject-verdict");
    return runtime.rejectTaskVerdict(
      workspaceId,
      feedback,
      caller?.sessionId ? remoteViewerId(caller.sessionId) : undefined,
    );
  },
  "/api/task/resend-instruction": (runtime, body, caller) => {
    const { workspaceId, role } = validateIpc(taskResendInstructionSchema, body, "POST /api/task/resend-instruction");
    return runtime.resendTaskInstruction(
      workspaceId,
      role,
      caller?.sessionId ? remoteViewerId(caller.sessionId) : undefined,
    );
  },
  // /api/task-recovery/resolve is handled in the outer dispatch (slotAwareRoute)
  // so it resolves the caller's viewer id: an interactive Resume / Start fresh
  // stamps `lastWorkedAt` in the deciding viewer's own context.
  "/api/task/status": (runtime, body) => runtime.getTaskStatus(body.workspaceId),

  "/api/session/activate": (runtime, body) => runtime.activateSession(body.sessionId),

  // /api/workspace-grid/* and /api/attention/* — handled in the slot-aware
  // route block at the server top level so we can resolve windowId from
  // the bound session. The previous inline handlers passed no windowId and
  // the runtime fell back to windowSlots[0]'s profile, letting a remote
  // client on profile B mutate profile A's state.

  "/api/terminal/restart": (runtime, body, caller) => {
    if (isDesktopPrivateSshSession(runtime, body.sessionId))
      throw new Error("Desktop-only SSH operations cannot be controlled remotely");
    if (caller?.mobile && runtime.isReviewAgentPreparationSessionId?.(body.sessionId))
      throw new ClientRequestError("Review setup session is not available to this client", 403);
    return runtime.restartSession(body.sessionId, {
      sshPasswordSignIn: body.sshPasswordSignIn === true,
      ...(caller?.mobile ? { mobileProfileId: caller.profileId } : {}),
    });
  },
  "/api/terminal/replay": (runtime, body, caller) => {
    const parsed = validateIpc(terminalSessionSchema, body, "/api/terminal/replay");
    if (runtime.isReviewAgentPreparationSessionId?.(parsed.sessionId)) {
      if (
        !caller ||
        runtime.reviewAgentPreparationSessionOwner?.(parsed.sessionId) !== remoteViewerId(caller.sessionId) ||
        runtime.reviewAgentPreparationSessionProfile?.(parsed.sessionId) !== caller.profileId
      )
        throw new ClientRequestError("Review setup session is not available to this client", 403);
      return runtime.getTerminalReplay(parsed.sessionId);
    }
    if (isDesktopPrivateSshSession(runtime, parsed.sessionId))
      throw new Error("Desktop-only SSH operations cannot be replayed remotely");
    return runtime.getTerminalReplay(parsed.sessionId);
  },

  "/api/docker/refresh": (runtime) => runtime.refreshDockerState(),

  // /api/git/skip, /list-conflicts, /conflict-detail, /resolve-conflict and
  // /unresolve-conflict are handled in the outer dispatch (slotAwareRoute) so
  // they resolve the caller's bound windowId and refuse a cross-profile
  // workspace. They are intentionally NOT handled here: the previous inline
  // handlers passed no windowId, so resolveGitWorkspace fell back to
  // windowSlots[0]'s profile and let a remote client on profile B drive
  // conflict resolution on a workspace in profile A. Removing the inline
  // fallback also fails safe — an accidental drop of the slot-aware entry
  // 404s rather than silently re-opening the cross-profile hole.

  // Docker endpoints are validated through the same zod schemas as the
  // Electron IPC channel so a remote/mobile client can't bypass the
  // argv-safety guards (no leading '-', length caps, character whitelists)
  // that the desktop path already enforces. The runtime methods themselves
  // trust their inputs — validation lives here at the trust boundary.
  "/api/docker/action": (runtime, body) => {
    const v = validateIpc(dockerActionSchema, body, "POST /api/docker/action");
    return runtime.dockerAction(v.action, v.containerId, v.backendId, v.contextName);
  },
  // /api/docker/logs/open and /api/docker/shell/open are handled explicitly in
  // handleApiRequest — they wire the streamer's onData/onClose into a
  // `broadcast` call the table has no access to.
  "/api/docker/logs/update": (runtime, body) => {
    const v = validateIpc(dockerLogsUpdateSchema, body, "POST /api/docker/logs/update");
    const ok = runtime.dockerLogsUpdate(v.sessionId, { timestamps: v.timestamps, tail: v.tail });
    return { ok };
  },
  "/api/docker/logs/close": (runtime, body) => {
    const v = validateIpc(dockerLogsCloseSchema, body, "POST /api/docker/logs/close");
    runtime.dockerLogsClose(v.sessionId);
    return { ok: true };
  },
  "/api/docker/shell/close": (runtime, body) => {
    const v = validateIpc(dockerShellCloseSchema, body, "POST /api/docker/shell/close");
    runtime.dockerShellClose(v.sessionId);
    return { ok: true };
  },
  "/api/docker/inspect": (runtime, body) => {
    const v = validateIpc(dockerInspectSchema, body, "POST /api/docker/inspect");
    return runtime.dockerInspect(v.containerId, v.backendId, v.contextName);
  },
  "/api/docker/top": (runtime, body) => {
    const v = validateIpc(dockerTopSchema, body, "POST /api/docker/top");
    return runtime.dockerTop(v.containerId, v.backendId, v.contextName);
  },
  "/api/docker/stats": (runtime, body) => {
    const v = validateIpc(dockerStatsSchema, body, "POST /api/docker/stats");
    return runtime.dockerStats(v.containerId, v.backendId, v.contextName);
  },
  "/api/docker/image/inspect": (runtime, body) => {
    const v = validateIpc(dockerResourceRefSchema, body, "POST /api/docker/image/inspect");
    return runtime.dockerImageInspect(v.resource, v.backendId, v.contextName);
  },
  "/api/docker/volume/inspect": (runtime, body) => {
    const v = validateIpc(dockerResourceRefSchema, body, "POST /api/docker/volume/inspect");
    return runtime.dockerVolumeInspect(v.resource, v.backendId, v.contextName);
  },
  "/api/docker/network/inspect": (runtime, body) => {
    const v = validateIpc(dockerResourceRefSchema, body, "POST /api/docker/network/inspect");
    return runtime.dockerNetworkInspect(v.resource, v.backendId, v.contextName);
  },
  "/api/docker/image/remove": (runtime, body) => {
    const v = validateIpc(dockerRemoveSchema, body, "POST /api/docker/image/remove");
    return runtime.dockerImageRemove(v.resource, v.backendId, v.contextName, !!v.force);
  },
  "/api/docker/volume/remove": (runtime, body) => {
    const v = validateIpc(dockerRemoveSchema, body, "POST /api/docker/volume/remove");
    return runtime.dockerVolumeRemove(v.resource, v.backendId, v.contextName, !!v.force);
  },
  "/api/docker/network/remove": (runtime, body) => {
    const v = validateIpc(dockerRemoveSchema, body, "POST /api/docker/network/remove");
    return runtime.dockerNetworkRemove(v.resource, v.backendId, v.contextName);
  },
  "/api/docker/image/pull": (runtime, body) => {
    const v = validateIpc(dockerResourceRefSchema, body, "POST /api/docker/image/pull");
    return runtime.dockerImagePull(v.resource, v.backendId, v.contextName);
  },
  "/api/docker/image/prune": (runtime, body) => {
    const v = validateIpc(dockerPruneSchema, body, "POST /api/docker/image/prune");
    return runtime.dockerImagePrune(v.backendId, v.contextName, !!v.all);
  },
  "/api/docker/volume/prune": (runtime, body) => {
    const v = validateIpc(dockerPruneSchema, body, "POST /api/docker/volume/prune");
    return runtime.dockerVolumePrune(v.backendId, v.contextName);
  },
  "/api/docker/network/prune": (runtime, body) => {
    const v = validateIpc(dockerPruneSchema, body, "POST /api/docker/network/prune");
    return runtime.dockerNetworkPrune(v.backendId, v.contextName);
  },
  "/api/docker/builder/prune": (runtime, body) => {
    const v = validateIpc(dockerPruneSchema, body, "POST /api/docker/builder/prune");
    return runtime.dockerBuilderPrune(v.backendId, v.contextName, !!v.all);
  },
  "/api/docker/system/df": (runtime, body) => {
    const v = validateIpc(dockerSystemDfSchema, body, "POST /api/docker/system/df");
    return runtime.dockerSystemDf(v.backendId, v.contextName);
  },
  "/api/docker/volume/list": (runtime, body) => {
    const v = validateIpc(dockerVolumeBrowseSchema, body, "POST /api/docker/volume/list");
    return runtime.dockerVolumeList(v.volumeName, v.backendId, v.contextName, v.subPath);
  },
  "/api/docker/volume/read": (runtime, body) => {
    const v = validateIpc(dockerVolumeBrowseSchema, body, "POST /api/docker/volume/read");
    return runtime.dockerVolumeReadFile(v.volumeName, v.backendId, v.contextName, v.subPath);
  },
  "/api/docker/compose-action": (runtime, body) => {
    const v = validateIpc(dockerComposeActionSchema, body, "POST /api/docker/compose-action");
    return runtime.dockerComposeAction(v.action, v.backendId, v.contextName, v.projectName);
  },
  "/api/docker/open-session": (runtime, body) => runtime.openDockerSession(body),
  "/api/docker/open-lazydocker": (runtime, body) => runtime.openLazydockerSession(body),
  "/api/git/open-lazygit": (runtime, body) => runtime.openLazygitSession(body),

  // /api/git/create-worktree is handled in the outer dispatch (slot-aware).

  "/api/profile/save": (runtime, body) => runtime.saveProfile(body.profile),
  "/api/profile/delete": (runtime, body) => runtime.deleteProfile(body.profileId),

  // --- File manager endpoints (read-only by default for remote) ---
  // The fm-backed file routes (list/tree/preview/read/write/…/commit-diff) are NOT here:
  // they run in the slot-aware dispatch (`slotAwareRoute`), which knows the caller's
  // profile and scopes the roots a path may live under to it. Only the no-ops stay.
  // Open-in-explorer is an Electron-only feature; noop for remote.
  "/api/file/open-in-explorer": () => ({ ok: true }),
  // OS-clipboard "copy file" is an Electron-only feature; noop for remote.
  // The renderer-side in-app clipboard still works for paste-within-app.
  "/api/file/clipboard-copy": () => ({ ok: true }),
  // Open-in-editor is an Electron-only feature; noop for remote.
  "/api/file/open-in-editor": () => ({ ok: true }),

  // --- SSH (remote is read-only per plan §14) ---
  "/api/ssh/capabilities": async (runtime, body) => {
    const capabilities = await runtime["ssh:capabilities:get"]({ refresh: body?.refresh === true });
    return {
      ...capabilities,
      permissions: {
        canManageHosts: false,
        reason: "SSH host and credential management is available on the desktop only.",
      },
    };
  },
  "/api/ssh/hosts/list": (runtime) => runtime["ssh:hosts:list"](),
  // Returns metadata only; private-key material never leaves the host.
  "/api/ssh/keys/list": (runtime) => runtime["ssh:keys:list"](),
  "/api/ssh/certs/list": (runtime) => runtime["ssh:certs:list"](),
  // Remote sessions are allowed to respond to active prompts only — they
  // can't create/edit credentials. This mirrors how the user is already
  // attached to a session created locally.
  "/api/ssh/auth/answer": (runtime, body, caller) => {
    if (isSshPromptRefused(runtime, body.sessionId, caller?.sessionId))
      throw new Error("Desktop-only SSH operations cannot be controlled remotely");
    return runtime["ssh:auth:answer"](body);
  },
  "/api/ssh/auth/cancel": (runtime, body, caller) => {
    if (isSshPromptRefused(runtime, body.sessionId, caller?.sessionId))
      throw new Error("Desktop-only SSH operations cannot be controlled remotely");
    return runtime["ssh:auth:cancel"](body);
  },
  "/api/ssh/host-key/accept": (runtime, body, caller) => {
    if (isSshPromptRefused(runtime, body.sessionId, caller?.sessionId))
      throw new Error("Desktop-only SSH operations cannot be controlled remotely");
    return runtime["ssh:host-key:accept"](body);
  },
  "/api/ssh/host-key/reject": (runtime, body, caller) => {
    if (isSshPromptRefused(runtime, body.sessionId, caller?.sessionId))
      throw new Error("Desktop-only SSH operations cannot be controlled remotely");
    return runtime["ssh:host-key:reject"](body);
  },
};

export function refusalStatus(error: unknown, message: string): number {
  if (error instanceof ClientRequestError) return error.status;
  if (error instanceof JiraRequestError) return JIRA_UPSTREAM_FAILURE_STATUS;
  if (error instanceof SshFileError) return SSH_FILE_ERROR_STATUS[error.code];
  return message.startsWith("IPC validation failed") ? 400 : 500;
}

export function refusalBody(error: unknown, message: string): Record<string, unknown> {
  if (error instanceof SshFileError) {
    return {
      error: message,
      sshFileError: { code: error.code, ...(error.conflicts?.length ? { conflicts: error.conflicts } : {}) },
    };
  }
  if (!(error instanceof JiraRequestError)) return { error: message };
  return {
    error: message,
    jiraError: {
      code: error.code,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    },
  };
}

export async function handleApiRequest(
  runtime: Runtime,
  request: IncomingMessage,
  response: ServerResponse,
  broadcast: (message: unknown) => void = () => {},
  /**
   * Profile the calling session is bound to, or "" for a caller that
   * authenticated with the master token alone and never bound a session.
   */
  callerProfileId = "",
  callerIsMobile = false,
  callerSessionId = "",
): Promise<void> {
  const url = new URL(request.url!, "http://localhost");

  try {
    if (request.method === "GET" && url.pathname === "/api/state") {
      json(response, 200, await runtime.getInitialState());
      return;
    }

    // Permission auto-approval trail. Read-only, hence remote-reachable: a
    // remote client may never FLIP `notifications.autoApprovePermissions`
    // (see REMOTE_BLOCKED_NOTIFICATION_FIELDS) but it should absolutely be
    // able to see what the desktop approved while nobody was looking.
    //
    // Scoped to the caller's profile, exactly like the live `approval:recorded`
    // event: a browser bound to profile B has never seen profile A's
    // workspaces and must not read their tools, summaries or session ids out
    // of the log either. A caller that presents the MASTER TOKEN and binds no
    // session gets the whole installation's trail — that token already grants
    // every mutation on every profile, so there is nothing left for scoping to
    // protect, and a machine-to-machine reader needs the complete view.
    if (request.method === "GET" && url.pathname === "/api/approvals/audit-log") {
      json(response, 200, runtime.queryApprovalAuditLog(approvalAuditLogFilters(url, callerProfileId)));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/approvals/audit-log/stats") {
      json(response, 200, {
        ...runtime.getApprovalAuditStats({
          from: url.searchParams.get("from") || undefined,
          profileId: callerProfileId || undefined,
        }),
      });
      return;
    }

    const body = await readRequestBody(request);
    // Let the response adapter's mutation ack name the resources this route
    // changed (from prKey/workspaceId/projectId in the body). No-op for routes
    // that deliver a core rather than an ack.
    const ackCtx = (response as ResponseWithCtx).__remoteCtx;
    if (ackCtx) ackCtx.body = body as Record<string, unknown>;

    if (request.method === "POST" && url.pathname.startsWith("/api/mobile/workspaces/")) {
      if (!callerIsMobile || !callerProfileId) {
        json(response, 403, { error: "A bound mobile session is required" });
        return;
      }
      const assertedProfile = typeof body.profileId === "string" ? body.profileId : "";
      if (assertedProfile !== callerProfileId) {
        json(response, 403, { error: "Profile does not match this mobile session" });
        return;
      }
      try {
        switch (url.pathname) {
          case "/api/mobile/workspaces/directories/list": {
            const parsed = validateIpc(nativeWorkspaceDirectoryListSchema, body, url.pathname);
            json(
              response,
              200,
              await runtime.listWorkspaceDirectories!(callerProfileId, parsed.path, {
                query: parsed.query,
                sort: parsed.sort,
              }),
            );
            return;
          }
          case "/api/mobile/workspaces/directories/create": {
            const parsed = validateIpc(nativeWorkspaceDirectoryCreateSchema, body, url.pathname);
            json(
              response,
              200,
              await runtime.createWorkspaceDirectory!(callerProfileId, parsed.parentPath, parsed.name),
            );
            return;
          }
          case "/api/mobile/workspaces/create": {
            const parsed = validateIpc(nativeWorkspaceCreateSchema, body, url.pathname);
            json(
              response,
              200,
              await runtime.createWorkspaceFromDirectory!(
                callerProfileId,
                parsed.path,
                parsed.name,
                `remote:${callerSessionId}`,
              ),
            );
            return;
          }
          case "/api/mobile/workspaces/scratchpads/list": {
            validateIpc(nativeWorkspaceProfileSchema, body, url.pathname);
            json(response, 200, await runtime.listScratchpadWorkspaces!(callerProfileId));
            return;
          }
          case "/api/mobile/workspaces/scratchpads/create": {
            validateIpc(nativeWorkspaceProfileSchema, body, url.pathname);
            json(response, 200, await runtime.createScratchpadWorkspace!(callerProfileId, `remote:${callerSessionId}`));
            return;
          }
          case "/api/mobile/workspaces/scratchpads/keep": {
            const parsed = validateIpc(nativeScratchpadKeepSchema, body, url.pathname);
            json(response, 200, await runtime.keepScratchpadWorkspace!(callerProfileId, parsed.workspaceId, parsed));
            return;
          }
          case "/api/mobile/workspaces/scratchpads/discard": {
            const parsed = validateIpc(nativeScratchpadDiscardSchema, body, url.pathname);
            json(
              response,
              200,
              await runtime.discardScratchpadWorkspace!(callerProfileId, parsed.workspaceId, parsed.confirmed),
            );
            return;
          }
        }
      } catch (error) {
        if (error instanceof NativeWorkspaceError) {
          json(response, 400, { code: error.code });
        } else {
          const errorCode =
            error !== null && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
          const status = typeof errorCode === "string" && /^E[A-Z0-9]+$/.test(errorCode) ? 500 : 400;
          json(response, status, { error: "Workspace operation failed" });
        }
        return;
      }
    }

    // NOTE: every POST pathname registered in `slotAwareRoute` (below, at the
    // server top level) is intercepted there UNCONDITIONALLY, before this
    // function ever runs — so this function must not carry an inline copy of
    // any of those routes. An inline copy would be dead code today, but would
    // silently "fail open" onto no-windowId behavior (re-opening the
    // cross-profile hole slot-aware routing exists to close) if the
    // slotAwareRoute entry were ever accidentally removed later. Only routes
    // that are NOT in slotAwareRoute belong here. See the `/api/git/skip`
    // family comment further down for the original instance of this pattern;
    // a source-shape test in remote-server.test.ts enforces it repo-wide.

    if (request.method === "POST" && url.pathname === "/api/settings/update") {
      // Drop fields a remote caller is never authorised to change. See
      // REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS and REMOTE_BLOCKED_TOP_LEVEL_FIELDS
      // for the rationale; the short version is "anything that controls a
      // binary spawn or the network bind/auth knobs". Mutating the parsed body
      // in place is fine — it isn't shared.
      //
      // We log every actual drop at warn-level so a leaked-token probe (or a
      // confused mobile UI sending desktop-only fields) leaves an
      // investigatable trail in the strideterm log; the per-request audit log
      // already records the request itself, this entry is the "and here's
      // what we silently stripped from it" annotation.
      const settings = (body.settings || {}) as Record<string, unknown>;
      const droppedFields = sanitizeSettingsFromRemote(settings);
      if (droppedFields.length > 0) {
        log.warn("remote settings update: dropped privileged fields", {
          fields: droppedFields,
          remoteAddress: request.socket?.remoteAddress,
        });
      }
      const result = await runtime.updateSettings(settings);
      json(response, 200, result.payload);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/docker/logs/open") {
      // Wire the streamer's onData/onClose callbacks to WebSocket broadcasts.
      // Buffers come over WS as utf8 strings — docker log payloads are ANSI
      // text and the renderer's writeData() already accepts strings, so we
      // avoid the base64 round-trip. (Binary log payloads would still survive
      // as latin-1-ish noise; acceptable for an MVP that runs against text
      // logs in practice.)
      const v = validateIpc(dockerLogsOpenSchema, body, "POST /api/docker/logs/open");
      await runtime.dockerLogsOpen(
        v.sessionId,
        v.containerId,
        v.backendId,
        v.contextName,
        (sid: string, data: Buffer) =>
          broadcast({ type: "docker:logs:write", payload: { sessionId: sid, data: data.toString("utf8") } }),
        (sid: string, code: number | null) =>
          broadcast({ type: "docker:logs:close", payload: { sessionId: sid, code } }),
        { timestamps: v.timestamps, tail: v.tail },
      );
      json(response, 200, { ok: true });
      return;
    }
    // Docker interactive shell (`docker exec -it`). Open/close are infrequent
    // (once per tab) so they're plain HTTP POSTs, same shape as the log-stream
    // routes above; per-keystroke write/resize instead ride the WS socket
    // (see the "docker:shell:write"/"docker:shell:resize" branches in the WS
    // message handler below) exactly like terminal:input/terminal:resize do
    // for a regular terminal session — a docker shell is the same kind of
    // PTY-like stream, just one HTTP POST per keystroke would be wasteful.
    if (request.method === "POST" && url.pathname === "/api/docker/shell/open") {
      const v = validateIpc(dockerShellOpenSchema, body, "POST /api/docker/shell/open");
      await runtime.dockerShellOpen(
        v.sessionId,
        v.containerId,
        v.backendId,
        v.contextName,
        v.cols ?? 80,
        v.rows ?? 24,
        (sid: string, data: string) => broadcast({ type: "docker:shell:data", payload: { sessionId: sid, data } }),
        (sid: string, code: number | null) =>
          broadcast({ type: "docker:shell:close", payload: { sessionId: sid, code } }),
      );
      json(response, 200, { ok: true });
      return;
    }

    // Explicitly forbid credential/host administration from remote clients
    // so a leaked token can't exfiltrate or plant SSH hosts/keys. See plan
    // §14 — this must never be opened up without a per-host-on-remote
    // authorization story.
    if (
      request.method === "POST" &&
      (url.pathname === "/api/ssh/hosts/create" ||
        url.pathname === "/api/ssh/hosts/update" ||
        url.pathname === "/api/ssh/hosts/delete" ||
        url.pathname === "/api/ssh/hosts/duplicate" ||
        url.pathname === "/api/ssh/hosts/test" ||
        url.pathname === "/api/ssh/keys/import" ||
        url.pathname === "/api/ssh/keys/generate" ||
        url.pathname === "/api/ssh/keys/delete" ||
        url.pathname === "/api/ssh/keys/rename" ||
        url.pathname === "/api/ssh/keys/transfer/start" ||
        url.pathname === "/api/ssh/keys/transfer/stop" ||
        url.pathname === "/api/ssh/certs/import" ||
        url.pathname === "/api/ssh/certs/delete" ||
        url.pathname === "/api/ssh/config/preview" ||
        url.pathname === "/api/ssh/config/import" ||
        url.pathname === "/api/ssh/known-hosts/import")
    ) {
      json(response, 403, { error: "SSH administration is not permitted on remote clients." });
      return;
    }

    if (request.method === "POST") {
      if (url.pathname === "/api/git/interest") {
        try {
          const p = validateIpc(gitInterestSchema, body, "POST /api/git/interest");
          const clientId = getClientIdFromRequest(request.url || "/", request.headers);
          if (!clientId) {
            json(response, 401, { error: "Git interest requires a client id" });
            return;
          }
          if (p.active && !targetBelongsToCaller(runtime, p.workspaceId, callerProfileId)) {
            json(response, 403, { error: "Target workspace is not available in this profile" });
            return;
          }
          const ownerId = callerSessionId ? `remote:${callerSessionId}:${p.viewId}` : `remote:${clientId}:${p.viewId}`;
          runtime.setGitInterest?.(
            ownerId,
            p.workspaceId,
            p.rootPath,
            p.scope,
            p.active,
            callerSessionId ? remoteViewerId(callerSessionId) : undefined,
            p.generation,
          );
          json(response, 200, { ok: true });
        } catch (error) {
          json(response, 400, { error: (error as Error).message || "Invalid Git interest" });
        }
        return;
      }
      if (url.pathname === "/api/git/refresh") {
        const p = validateIpc(gitRefreshSchema, body, "POST /api/git/refresh");
        if (!p.projectId || !targetBelongsToCaller(runtime, p.projectId, callerProfileId)) {
          json(response, p.projectId ? 403 : 400, {
            error: p.projectId
              ? "Target workspace is not available in this profile"
              : "Workspace id is required for a remote Git refresh",
          });
          return;
        }
        // The WebView receives the verified result via the existing Git resource
        // subscription. Building desktop state just to discard it delays this ack.
        const ackOnly = ackCtx && !ackCtx.deliverCore && servesRemoteCore(ackCtx.capabilities);
        const result = await runtime.refreshGitState(
          p.projectId,
          { force: p.force === true, rootPath: p.rootPath, ackOnly: Boolean(ackOnly) },
          callerSessionId ? remoteViewerId(callerSessionId) : undefined,
        );
        json(response, 200, ackOnly ? mutationAck(ackCtx) : result);
        return;
      }
      const handler = API_ROUTES[url.pathname];
      if (handler) {
        if (
          url.pathname === "/api/terminal/replay" &&
          !runtime.isReviewAgentPreparationSessionId?.(String(body.sessionId ?? "")) &&
          !targetBelongsToCaller(runtime, String(body.sessionId ?? ""), callerProfileId, true)
        ) {
          json(response, 403, { error: "Target session is not available in this profile" });
          return;
        }
        if (
          url.pathname === "/api/task/status" &&
          !targetBelongsToCaller(runtime, String(body.workspaceId ?? ""), callerProfileId)
        ) {
          json(response, 403, { error: "Target workspace is not available in this profile" });
          return;
        }
        json(
          response,
          200,
          await handler(runtime, body, {
            sessionId: callerSessionId,
            profileId: callerProfileId,
            mobile: callerIsMobile,
          }),
        );
        return;
      }
    }

    json(response, 404, { error: "Not found" });
  } catch (error) {
    const msg = errorMessage(error, "Remote API failed");
    json(response, refusalStatus(error, msg), refusalBody(error, msg));
  }
}
