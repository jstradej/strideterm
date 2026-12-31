import { githubQuickFixListReposSchema, githubQuickFixListBranchesSchema } from "./ipc-schemas.js";
import * as fm from "./file-manager.js";
import type { createRemoteSessionRegistry } from "./remote-session-registry.js";
import {
  type Runtime,
  type MobileSessionRecord,
  MOBILE_AUDITED_FILE_OPS,
  REMOTE_JIRA_CALL_BUDGET_MS,
} from "./remote-server-support.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { isFileChangedOnDiskError } from "../shared/file-conflict.js";
import {
  validateIpc,
  azureClosedPrCleanupSchema,
  gitlabOpenByReferenceSchema,
  gitlabIdSchema,
  gitlabCommentSchema,
  gitlabThreadStatusSchema,
  gitlabReviewDecisionSchema,
  gitlabMergeRequestSearchSchema,
  gitlabMergeRequestLookupSchema,
  githubIssueCommentSchema,
  githubIssueCreateSchema,
  githubIssueUpdateSchema,
  githubIssueStatusChangeSchema,
  githubPullRequestLabelsSchema,
  githubPullRequestAssigneesSchema,
  githubPullRequestReviewerSchema,
  githubPullRequestFollowSchema,
  gitlabMergeRequestFollowSchema,
  gitLabIssueUpdateSchema,
  gitLabIssueStatusSchema,
  gitLabRunProjectPipelineSchema,
  gitLabProjectPipelineActionSchema,
  type GitHubFileViewed,
  type GitHubReviewThreadResolution,
  type GitHubCheckDetailRequest,
  rerunCheckSchema,
  gitLabProjectPipelinesListSchema,
  gitLabProjectPipelineProjectsSchema,
  gitLabProjectPipelineSchema,
  gitLabProjectPipelineRefsSchema,
  gitLabProjectJobLogSchema,
  gitLabIssueProjectsSchema,
  gitLabIssueAssigneesSchema,
  gitLabIssueSearchSchema,
  gitLabIssueRefSchema,
  gitLabIssueCommentSchema,
  gitLabIssueCreateSchema,
  gitlabAuditLogQuerySchema,
  gitlabAuditLogStatsSchema,
  gitPayloadSchema,
  gitlabQuickFixListReposSchema,
  gitlabQuickFixListBranchesSchema,
  reviewGitStartSchema,
  prepareReviewPrActionSchema,
  reviewPrActionConfirmSchema,
  jiraTransitionLookupSchema,
  jiraWritePreviewSchema,
  jiraWriteExecuteSchema,
  jiraWriteHistorySchema,
  jiraWriteReconcileRemoteSchema,
  startReviewAgentPreparationSchema,
  reviewAgentPreparationStopSchema,
  fileSearchSchema,
  fileCreateSchema,
  fileDeleteSchema,
  fileMoveSchema,
  fileRenameSchema,
  fileWriteSchema,
  fileGitIgnoreSchema,
  filePreviewSchema,
  quickFixCreateSchema,
  githubQuickFixCreateSchema,
  gitlabQuickFixCreateSchema,
  gitProviderForRemoteSchema,
  taskWorkspaceCreateSchema,
  worktreePathPreviewSchema,
  taskWorkspaceActionSchema,
  taskUpdateDescriptionSchema,
  mobileTaskUpdateSettingsSchema,
  taskCompanionCreateSchema,
  taskCompanionAnswerSchema,
  workspaceIdSchema,
  workspaceDeleteOptionsSchema,
  telegramPreferencesSchema,
  gitlabConnectionSchema,
  gitCherryPickSchema,
  gitSquashSchema,
  gitWorktreePlanSchema,
  gitWorktreeStatusesSchema,
  gitWorktreeIntegrateSchema,
  gitTaskResultSchema,
  gitCommitSchema,
  gitStageFileSchema,
  gitStageHunkSchema,
  gitCommitStagedSchema,
  gitStashListSchema,
  gitStashFilesSchema,
  gitStashFileDiffSchema,
  gitStashApplySchema,
  gitStashDropSchema,
  gitStashBranchSchema,
  gitStashExportSchema,
  gitStashImportSchema,
  gitBranchListSchema,
  gitBranchDeleteSchema,
  gitRemoteBranchDeleteSchema,
  gitBranchRenameSchema,
  gitCheckoutRemoteSchema,
  gitLogGraphSchema,
  workspaceGridEnableSchema,
  workspaceGridSetLayoutSchema,
  workspaceGridSetCellSchema,
  workspaceGridSwapCellsSchema,
} from "./ipc-schemas.js";
import { giteaRequestSchema } from "../shared/gitea-requests.js";
import {
  gitHubActionsJobLogSchema,
  gitHubActionsCatalogSchema,
  gitHubActionsCommandSchema,
} from "../shared/github-actions-catalog.js";
import { gitHubReviewHistorySchema } from "../shared/github-review-history.js";
import { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
import {
  REVIEW_PR_MERGE_METHODS_CAPABILITY,
  withoutReviewPrMergeMethods,
  REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
  withoutReviewPrReviewerActions,
  REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
  withoutReviewPrTeamReviewers,
} from "../shared/review-pr-actions.js";
import {
  startPullRequestReviewSchema,
  START_PULL_REQUEST_REVIEW_ROUTE,
  trustReviewFolderSchema,
  TRUST_REVIEW_FOLDER_ROUTE,
} from "../shared/pull-request-review.js";
import { startPipelineAgentSchema, START_PIPELINE_AGENT_ROUTE } from "../shared/pipeline-agent.js";
import {
  startAgentHandoffSchema,
  START_AGENT_HANDOFF_ROUTE,
  agentHandoffOptionsSchema,
  AGENT_HANDOFF_OPTIONS_ROUTE,
} from "../shared/agent-handoff.js";
import {
  developmentBatchSchema,
  startIssueDevelopmentSchema,
  START_ISSUE_DEVELOPMENT_ROUTE,
} from "../shared/issue-development.js";
import { startJiraDevelopmentSchema, START_JIRA_DEVELOPMENT_ROUTE } from "../shared/jira-development.js";
import { withinJiraCallBudget } from "./jira/jira-manager.js";
import { fileReadChunkSchema } from "../shared/file-download.js";
import { fileUploadSchema } from "../shared/file-upload.js";
import {
  automationCreateSchema,
  automationUpdateSchema,
  automationSetEnabledSchema,
  automationRunNowSchema,
  automationRunRefSchema,
  automationRunsSchema,
  automationDeleteRunsSchema,
  automationSetPausedSchema,
} from "../shared/automation-api.js";
import {
  sidebarNotesScopeSchema,
  saveSidebarNoteSchema,
  saveInstallationNoteSchema,
  undoInstallationNoteSchema,
  undoSidebarNoteSchema,
  deleteSidebarNoteSchema,
  setSidebarNoteColorSchema,
} from "../shared/sidebar-notes.js";

type Sessions = ReturnType<typeof createRemoteSessionRegistry>;

export interface RemoteSlotRoutesCtx {
  runtime: Runtime;
  registry: RemoteClientRegistry;
  activeSessions: Map<string, MobileSessionRecord>;
  serverState: { cachedWorkspaceProfiles: Map<string, string> };
  auditDetailValue: Sessions["auditDetailValue"];
  recordMobileSessionAudit: Sessions["recordMobileSessionAudit"];
}

export function createRemoteSlotRoutes(ctx: RemoteSlotRoutesCtx) {
  const { runtime, registry, activeSessions, serverState, auditDetailValue, recordMobileSessionAudit } = ctx;

  // Slim-core detail resources — on demand, profile-authorized. Each maps a
  // domain-specific GET to a resource key; the response is
  // `{ resource, revision, data }` and is NOT slimmed (it IS the detail).
  const DETAIL_ROUTES: Record<string, (u: URL) => string | null> = {
    "/api/git/workspace-detail": (u) => {
      const id = u.searchParams.get("workspaceId");
      return id ? `git:${id}` : null;
    },
    "/api/docker/detail": () => "docker",
    "/api/azure/inbox": () => "azure-inbox",
    "/api/github/inbox": () => "github-inbox",
    "/api/gitlab/inbox": () => "gitlab-inbox",
    "/api/gitea/inbox": () => "gitea-inbox",
    "/api/gitea/pull-request-detail": (url) => {
      const key = url.searchParams.get("prKey");
      return key ? `gitea-pr:${key}` : null;
    },
    "/api/azure/pull-request-detail": (u) => {
      const k = u.searchParams.get("prKey");
      return k ? `azure-pr:${k}` : null;
    },
    "/api/github/pull-request-detail": (u) => {
      const k = u.searchParams.get("prKey");
      return k ? `github-pr:${k}` : null;
    },
    "/api/gitlab/pull-request-detail": (u) => {
      const k = u.searchParams.get("prKey");
      return k ? `gitlab-pr:${k}` : null;
    },
    // A job log is authorised exactly like the PR detail (prKey + the caller's profile) and is read on demand
    // from GitLab, never part of the global payload. Served by the special case in the DETAIL_ROUTES branch.
    "/api/gitlab/job-log": (u) => {
      const k = u.searchParams.get("prKey");
      return k && /^\d+$/.test(u.searchParams.get("jobId") || "") ? `gitlab-pr:${k}` : null;
    },
    "/api/review-bridge/pull-request": (u) => {
      const k = u.searchParams.get("prKey");
      return k ? `review-bridge:${k}` : null;
    },
    "/api/review-bridge/agent-prompts": () => "agent-prompts",
  };

  // Slot-aware create/activate endpoints — mirror the new workspace into
  // the bound desktop slot so the frontend selector (slot-first) follows.
  // handleApiRequest doesn't have apiSessionId in scope, so we intercept
  // here. See runtime-azure-handlers.openAzurePullRequest for the flicker
  // this prevents.
  // File-manager routes run under the caller's profile: the roots a `rootPath` may name are
  // those of the profile's own workspaces (fm.withCallerProfile). The dispatch below refuses
  // a caller with no bound session before any handler runs, so a profile is always known here.
  //
  // `op` names the operation for the mobile audit trail: a mobile session's content-touching
  // operations (MOBILE_AUDITED_FILE_OPS) are recorded as `session.file` rows — the path the client
  // named, never a byte of content. Pure listings (list, tree, info, git-status, git-refs) are not.
  const fileRoute =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (op: string, run: (body: any, viewer: string) => Promise<unknown>) => (body: any, windowId: string) => {
      const clientSessionId = parseRemoteViewerId(windowId);
      const profileId = clientSessionId ? registry.get(clientSessionId)?.profileId : undefined;
      if (!profileId) throw new ClientRequestError("File access requires a session bound to a profile.");
      const auditedSession = clientSessionId ? activeSessions.get(clientSessionId) : undefined;
      const describe = auditedSession?.deviceId ? MOBILE_AUDITED_FILE_OPS[op] : undefined;
      const auditFile = (status: "success" | "failure"): void => {
        if (!describe) return;
        let detail: string;
        try {
          detail = `op=${op} root=${auditDetailValue(body?.rootPath)} ${describe(body ?? {}, auditDetailValue)}`;
        } catch {
          detail = `op=${op}`;
        }
        recordMobileSessionAudit(auditedSession, "session.file", status, detail);
      };
      return fm
        .withCallerProfile(profileId, () => run(body, windowId))
        .then(
          (result) => {
            auditFile("success");
            return result;
          },
          (error: unknown) => {
            auditFile("failure");
            // A root outside the caller's profile is a refusal (403), not a server fault.
            if (error instanceof Error && error.message.startsWith("Root path not allowed")) {
              throw new ClientRequestError(error.message, 403);
            }
            if (isFileChangedOnDiskError(error)) throw new ClientRequestError((error as Error).message, 409);
            throw error;
          },
        );
    };

  // SSH file routes: the runtime applies the access policy (own profile only, the live SSH tab only, local paths
  // inside the profile's roots). Every action of a MOBILE session leaves a `session.file`
  // audit row — the host label and the paths named, never a byte of content.
  const sshFileRoute =
    (
      op: string,
      run: (
        body: unknown,
        viewerId: string,
        options: { mobile: boolean; onResolved: (info: { hostLabel: string }) => void },
      ) => Promise<unknown>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      describe: (body: any, q: (value: unknown) => string) => string = () => "",
    ) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (body: any, windowId: string) => {
      const clientSessionId = parseRemoteViewerId(windowId);
      const profileId = clientSessionId ? registry.get(clientSessionId)?.profileId : undefined;
      if (!profileId) throw new ClientRequestError("SSH file access requires a session bound to a profile.");
      const session = clientSessionId ? activeSessions.get(clientSessionId) : undefined;
      const mobile = Boolean(session?.deviceId);
      let hostLabel = "";
      const audit = (status: "success" | "failure"): void => {
        if (!mobile) return;
        let detail: string;
        try {
          detail =
            `op=sftp-${op} root=${auditDetailValue(hostLabel)} ${describe(body ?? {}, auditDetailValue)}`.trimEnd();
        } catch {
          detail = `op=sftp-${op}`;
        }
        recordMobileSessionAudit(session, "session.file", status, detail);
      };
      try {
        const result = await run(body, windowId, {
          mobile,
          onResolved: (info) => {
            hostLabel = info.hostLabel;
          },
        });
        audit("success");
        return result;
      } catch (error) {
        audit("failure");
        throw error;
      }
    };

  // The installation note is the one thing a phone reads and writes outside its profile, so each write by a
  // MOBILE session leaves a `session.note` row: the operation and the byte count, never the text.
  const installationNoteWrite =
    (
      op: "save" | "undo",
      run: (body: unknown) => Promise<unknown>,
      byteLength: (body: unknown, result?: unknown) => number,
    ) =>
    async (body: unknown, windowId: string) => {
      const clientSessionId = parseRemoteViewerId(windowId);
      const session = clientSessionId ? activeSessions.get(clientSessionId) : undefined;
      const audit = (status: "success" | "failure", result?: unknown): void => {
        let bytes = 0;
        try {
          bytes = byteLength(body, result);
        } catch {
          // an unparsable body is audited as empty
        }
        recordMobileSessionAudit(session, "session.note", status, `op=${op} scope=installation bytes=${bytes}`);
      };
      try {
        const result = await run(body);
        audit("success", result);
        return result;
      } catch (error) {
        audit("failure");
        throw error;
      }
    };

  function requirePairedMobileViewer(windowId: string) {
    const sessionId = parseRemoteViewerId(windowId);
    const session = sessionId ? activeSessions.get(sessionId) : undefined;
    const profileId = sessionId ? registry.get(sessionId)?.profileId : undefined;
    if (
      !session?.deviceId ||
      !session.pairId ||
      !profileId ||
      !runtime.isMobileSessionStillAuthorized?.(session.deviceId, profileId)
    ) {
      throw new ClientRequestError("This action requires a paired mobile session.", 403);
    }
  }

  // A paired phone may decide only on its own profile's recovery candidates; other viewers are not confined.
  function assertPhoneRecoveryTargets(decisions: unknown, windowId: string): void {
    const sessionId = parseRemoteViewerId(windowId);
    if (!sessionId || !activeSessions.get(sessionId)?.deviceId) return;
    const profileId = registry.get(sessionId)?.profileId;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates: any[] = (runtime.getPayload() as any)?.meta?.recoveryCandidates || [];
    for (const workspaceId of Object.keys((decisions as object) || {})) {
      const candidate = candidates.find((item) => item.workspaceId === workspaceId);
      const owners = [
        serverState.cachedWorkspaceProfiles.get(workspaceId),
        candidate && String(candidate.profileId || "default"),
      ].filter(Boolean);
      if (!owners.length || owners.some((owner) => owner !== profileId)) {
        throw new ClientRequestError("This task belongs to another profile", 403);
      }
    }
  }

  function saveWorkspaceForViewer(body: Record<string, unknown>, windowId: string) {
    const workspace = body.workspace || body.project;
    const sessionId = parseRemoteViewerId(windowId);
    if (sessionId && activeSessions.get(sessionId)?.deviceId) {
      const profileId = registry.get(sessionId)?.profileId;
      if (!profileId) throw new ClientRequestError("Workspace creation requires a mobile profile.", 403);
      const asserted = (workspace as { profileId?: unknown } | null | undefined)?.profileId;
      if (asserted && asserted !== profileId) {
        throw new ClientRequestError("Profile does not match this mobile session", 403);
      }
      return runtime.saveWorkspace(workspace, windowId, { mobileCreation: { profileId } });
    }
    return runtime.saveWorkspace(workspace, windowId);
  }

  const slotAwareRoute: Record<
    string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (body: any, windowId: string, signal?: AbortSignal, capabilities?: string[]) => Promise<unknown>
  > = {
    "/api/ssh-file/realpath": sshFileRoute(
      "realpath",
      (body, viewerId, options) => runtime.sshFileRealpath(body, viewerId, options),
      (b, q) => `path=${q(b.path)}`,
    ),
    "/api/ssh-file/list": sshFileRoute(
      "list",
      (body, viewerId, options) => runtime.sshFileList(body, viewerId, options),
      (b, q) => `path=${q(b.path)}`,
    ),
    "/api/ssh-file/mkdir": sshFileRoute(
      "mkdir",
      (body, viewerId, options) => runtime.sshFileMkdir(body, viewerId, options),
      (b, q) => `path=${q(b.path)}`,
    ),
    "/api/ssh-file/rename": sshFileRoute(
      "rename",
      (body, viewerId, options) => runtime.sshFileRename(body, viewerId, options),
      (b, q) => `path=${q(b.from)} target=${q(b.to)}`,
    ),
    "/api/ssh-file/delete": sshFileRoute(
      "delete",
      (body, viewerId, options) => runtime.sshFileDelete(body, viewerId, options),
      (b, q) => `path=${q(Array.isArray(b.paths) ? b.paths.join("\n") : "")}`,
    ),
    "/api/ssh-file/upload": sshFileRoute(
      "upload",
      (body, viewerId, options) => runtime.sshFileUpload(body, viewerId, options),
      (b, q) => `path=${q(b.remoteDir)} local=${q(Array.isArray(b.localPaths) ? b.localPaths.join("\n") : "")}`,
    ),
    "/api/ssh-file/download": sshFileRoute(
      "download",
      (body, viewerId, options) => runtime.sshFileDownload(body, viewerId, options),
      (b, q) => `path=${q(Array.isArray(b.remotePaths) ? b.remotePaths.join("\n") : "")} local=${q(b.localDir)}`,
    ),
    "/api/ssh-file/transfer-cancel": sshFileRoute(
      "transfer-cancel",
      (body, viewerId, options) => runtime.sshFileTransferCancel(body, viewerId, options),
      (b, q) => `transfer=${q(b.transferId)}`,
    ),
    "/api/azure/workspace/cleanup-closed-prs": (body, windowId) => {
      const parsed = validateIpc(azureClosedPrCleanupSchema, body, "POST /api/azure/workspace/cleanup-closed-prs");
      return runtime.cleanupAzureClosedPullRequests(parsed.parentWorkspaceId, windowId);
    },
    "/api/azure/pull-request/open": (body, windowId) => runtime.openAzurePullRequest(body, windowId),
    "/api/github/pull-request/open": (body, windowId) => runtime.openGitHubPullRequest(body, windowId),
    "/api/gitea/request": (body, windowId) =>
      runtime.giteaRequest(validateIpc(giteaRequestSchema, body, "POST /api/gitea/request"), windowId),
    "/api/gitlab/pull-request/open": (body, windowId) => runtime.openGitLabPullRequest(body, windowId),
    "/api/gitlab/pull-request/open-by-reference": (body, windowId) =>
      runtime.openGitLabPullRequestByReference(
        validateIpc(gitlabOpenByReferenceSchema, body, "POST /api/gitlab/pull-request/open-by-reference"),
        windowId,
      ),
    // Per-PR review mutations post externally-visible side effects (a comment
    // on the PR, a resolved thread, a cast vote). Route them through the
    // viewer path so the runtime rejects a PR outside the caller's profile —
    // otherwise a remote client bound to profile B could act on a profile-A PR.
    "/api/azure/pull-request/comment": (body, windowId) => runtime.commentAzurePullRequest(body, windowId),
    "/api/azure/pull-request/thread-status": (body, windowId) => runtime.updateAzureThreadStatus(body, windowId),
    "/api/azure/pull-request/vote": (body, windowId) => runtime.voteAzurePullRequest(body, windowId),
    // Marking a PR seen mutates the tracked-PR store (clears the "new
    // activity" badge). Viewerless it let a client on profile B silence
    // profile-A PR badges; route it through the viewer path so the runtime
    // rejects a cross-profile prKey. Same for the GitHub PR mutations below.
    "/api/azure/pull-request/seen": (body, windowId) => runtime.markAzurePullRequestSeen(body.prKey, windowId),
    "/api/github/pull-request/seen": (body, windowId) => runtime.markGitHubPullRequestSeen(body.prKey, windowId),
    "/api/github/pull-request/comment": (body, windowId) => runtime.commentGitHubPullRequest(body, windowId),
    "/api/github/workspace-pull-request": (body, windowId) => runtime.changeGitHubWorkspacePullRequest(body, windowId),
    "/api/github/pull-request-template": (body, windowId) => runtime.githubGetPullRequestTemplate(body, windowId),
    "/api/github/list-remote-branches": (body, windowId) => runtime.githubListRemoteBranches(body, windowId),
    "/api/github/create-pull-request": (body, windowId) => runtime.githubCreatePullRequest(body, windowId),
    "/api/github/pull-request/review": (body, windowId) => runtime.submitGitHubPullRequestReview(body, windowId),
    // GitLab: the same viewer-aware path, with the payload validated here as well (strict, discriminated by kind).
    "/api/gitlab/pull-request/seen": (body, windowId) =>
      runtime.markGitLabPullRequestSeen(
        validateIpc(gitlabIdSchema, body.prKey, "POST /api/gitlab/pull-request/seen"),
        windowId,
      ),
    "/api/gitlab/pull-request/comment": (body, windowId) =>
      runtime.commentGitLabPullRequest(
        validateIpc(gitlabCommentSchema, body, "POST /api/gitlab/pull-request/comment"),
        windowId,
      ),
    "/api/gitlab/pull-request/thread-status": (body, windowId) =>
      runtime.updateGitLabThreadStatus(
        validateIpc(gitlabThreadStatusSchema, body, "POST /api/gitlab/pull-request/thread-status"),
        windowId,
      ),
    "/api/gitlab/pull-request/review-decision": (body, windowId) =>
      runtime.setGitLabReviewDecision(
        validateIpc(gitlabReviewDecisionSchema, body, "POST /api/gitlab/pull-request/review-decision"),
        windowId,
      ),
    // Re-running a CI check queues an external pipeline run against the PR —
    // another cross-profile-visible side effect, so refuse a foreign prKey.
    "/api/azure/rerun-check": (body, windowId) => runtime.rerunAzureCheck(body.prKey, body.checkItem, windowId),
    "/api/github/pull-request-lookup": (body, windowId, signal) =>
      runtime.lookupGitHubPullRequest(body, windowId, signal),
    "/api/github/actions-job-log": (body, windowId, signal) =>
      runtime.getGitHubActionsJobLog(
        validateIpc(gitHubActionsJobLogSchema, body, "POST /api/github/actions-job-log"),
        windowId,
        signal,
      ),
    "/api/github/actions-catalog": (body, windowId) =>
      runtime.getGitHubActionsCatalog(
        validateIpc(gitHubActionsCatalogSchema, body, "POST /api/github/actions-catalog"),
        windowId,
      ),
    "/api/github/pull-request-search": (body, windowId) => runtime.searchGitHubPullRequests(body, windowId),
    "/api/gitlab/pull-request-search": (body, windowId) =>
      runtime.searchGitLabMergeRequests(
        validateIpc(gitlabMergeRequestSearchSchema, body, "POST /api/gitlab/pull-request-search"),
        windowId,
      ),
    "/api/gitlab/pull-request-lookup": (body, windowId) =>
      runtime.lookupGitLabMergeRequest(
        validateIpc(gitlabMergeRequestLookupSchema, body, "POST /api/gitlab/pull-request-lookup"),
        windowId,
      ),
    "/api/github/closed-pull-requests": (body, windowId) => runtime.listGitHubClosedPullRequests(body, windowId),
    "/api/github/project-board": (body, windowId, signal) => runtime.getGitHubProjectBoard(body, windowId, signal),
    "/api/github/issue-search": (body, windowId, signal) => runtime.searchGitHubIssues(body, windowId, signal),
    "/api/github/issue-filter-options": (body, windowId) => runtime.githubIssueFilterOptions(body, windowId),
    "/api/github/issues/comment": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.updateGitHubIssue(
        validateIpc(githubIssueCommentSchema, body, "POST /api/github/issues/comment"),
        windowId,
        "mobile",
      );
    },
    "/api/github/issues/create": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.createGitHubIssue(
        validateIpc(githubIssueCreateSchema, body, "POST /api/github/issues/create"),
        windowId,
        "mobile",
      );
    },
    "/api/github/issues/update": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.updateGitHubIssue(
        validateIpc(githubIssueUpdateSchema, body, "POST /api/github/issues/update"),
        windowId,
        "mobile",
      );
    },
    "/api/github/issues/status": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.setGitHubIssueStatus(
        validateIpc(githubIssueStatusChangeSchema, body, "POST /api/github/issues/status"),
        windowId,
        "mobile",
      );
    },
    "/api/github/actions-command": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.runGitHubActionsCommand(
        validateIpc(gitHubActionsCommandSchema, body, "POST /api/github/actions-command"),
        windowId,
        "mobile",
      );
    },
    "/api/github/pull-requests/labels": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.githubUpdatePullRequestLabels(
        validateIpc(githubPullRequestLabelsSchema, body, "POST /api/github/pull-requests/labels"),
        windowId,
        "mobile",
      );
    },
    "/api/github/pull-requests/assignees": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.githubUpdatePullRequestAssignees(
        validateIpc(githubPullRequestAssigneesSchema, body, "POST /api/github/pull-requests/assignees"),
        windowId,
        "mobile",
      );
    },
    "/api/github/pull-requests/request-reviewer": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.githubRequestPullRequestReviewer(
        validateIpc(githubPullRequestReviewerSchema, body, "POST /api/github/pull-requests/request-reviewer"),
        windowId,
        "mobile",
      );
    },
    "/api/github/pull-requests/follow": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.setGitHubPullRequestFollow(
        validateIpc(githubPullRequestFollowSchema, body, "POST /api/github/pull-requests/follow"),
        windowId,
        "mobile",
      );
    },
    // This read uses the connection's token. Attachment uploads and the host's `gh` login stay on the desktop.
    "/api/github/issue-attachment": (body, windowId) => runtime.getGitHubIssueAttachment(body, windowId),
    "/api/github/file-viewed": (body: GitHubFileViewed, windowId) => runtime.setGitHubFileViewed(body, windowId),
    "/api/github/comment-reaction": (body, windowId) => runtime.setGitHubCommentReaction(body, windowId),
    "/api/github/review-thread-resolution": (body: GitHubReviewThreadResolution, windowId) =>
      runtime.setGitHubReviewThreadResolved(body, windowId),
    "/api/github/review-history": (body, windowId, signal) =>
      runtime.getGitHubReviewHistory(
        validateIpc(gitHubReviewHistorySchema, body, "POST /api/github/review-history"),
        windowId,
        signal,
      ),
    "/api/gitlab/review-history": (body, windowId) =>
      runtime.getGitLabReviewHistory(
        validateIpc(gitLabReviewHistorySchema, body, "POST /api/gitlab/review-history"),
        windowId,
      ),
    "/api/github/check-detail": (body: GitHubCheckDetailRequest, windowId, signal) =>
      runtime.getGitHubCheckDetail(body, windowId, signal),
    "/api/github/rerun-check": (body, windowId) => runtime.rerunGitHubCheck(body.prKey, body.checkItem, windowId),
    "/api/gitlab/rerun-check": (body, windowId) => {
      const v = validateIpc(rerunCheckSchema, body, "POST /api/gitlab/rerun-check");
      return runtime.rerunGitLabCheck(v.prKey, v.checkItem, windowId);
    },
    "/api/gitlab/cancel-check": (body, windowId) => {
      const v = validateIpc(rerunCheckSchema, body, "POST /api/gitlab/cancel-check");
      return runtime.cancelGitLabCheck(v.prKey, v.checkItem, windowId);
    },
    "/api/gitlab/project-pipelines/list": (body, windowId) =>
      runtime.listGitLabProjectPipelines(
        validateIpc(gitLabProjectPipelinesListSchema, body, "POST /api/gitlab/project-pipelines/list"),
        windowId,
      ),
    "/api/gitlab/project-pipelines/projects": (body, windowId) =>
      runtime.listGitLabProjectPipelineProjects(
        validateIpc(gitLabProjectPipelineProjectsSchema, body, "POST /api/gitlab/project-pipelines/projects"),
        windowId,
      ),
    "/api/gitlab/project-pipelines/detail": (body, windowId) =>
      runtime.getGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineSchema, body, "POST /api/gitlab/project-pipelines/detail"),
        windowId,
      ),
    "/api/gitlab/project-pipelines/refs": (body, windowId) =>
      runtime.listGitLabProjectPipelineRefs(
        validateIpc(gitLabProjectPipelineRefsSchema, body, "POST /api/gitlab/project-pipelines/refs"),
        windowId,
      ),
    "/api/gitlab/project-pipelines/job-log": (body, windowId, signal) =>
      runtime.readGitLabProjectJobLog(
        validateIpc(gitLabProjectJobLogSchema, body, "POST /api/gitlab/project-pipelines/job-log"),
        windowId,
        signal,
      ),
    "/api/gitlab/issues/projects": (body, windowId) =>
      runtime.listGitLabIssueProjects(
        validateIpc(gitLabIssueProjectsSchema, body, "POST /api/gitlab/issues/projects"),
        windowId,
      ),
    "/api/gitlab/issues/assignees": (body, windowId) =>
      runtime.listGitLabIssueAssignees(
        validateIpc(gitLabIssueAssigneesSchema, body, "POST /api/gitlab/issues/assignees"),
        windowId,
      ),
    "/api/gitlab/issues/search": (body, windowId) =>
      runtime.searchGitLabIssues(
        validateIpc(gitLabIssueSearchSchema, body, "POST /api/gitlab/issues/search"),
        windowId,
      ),
    "/api/gitlab/issues/detail": (body, windowId) =>
      runtime.getGitLabIssueDetail(validateIpc(gitLabIssueRefSchema, body, "POST /api/gitlab/issues/detail"), windowId),
    "/api/gitlab/issues/create": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.createGitLabIssue(
        validateIpc(gitLabIssueCreateSchema, body, "POST /api/gitlab/issues/create"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/issues/comment": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.commentGitLabIssue(
        validateIpc(gitLabIssueCommentSchema, body, "POST /api/gitlab/issues/comment"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/issues/update": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.updateGitLabIssue(
        validateIpc(gitLabIssueUpdateSchema.strict(), body, "POST /api/gitlab/issues/update"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/issues/status": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.setGitLabIssueStatus(
        validateIpc(gitLabIssueStatusSchema.strict(), body, "POST /api/gitlab/issues/status"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/project-pipelines/run": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.runGitLabProjectPipeline(
        validateIpc(gitLabRunProjectPipelineSchema, body, "POST /api/gitlab/project-pipelines/run"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/project-pipelines/retry": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.retryGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, body, "POST /api/gitlab/project-pipelines/retry"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/project-pipelines/cancel": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.cancelGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, body, "POST /api/gitlab/project-pipelines/cancel"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/merge-requests/follow": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      return runtime.setGitLabMergeRequestFollow(
        validateIpc(gitlabMergeRequestFollowSchema, body, "POST /api/gitlab/merge-requests/follow"),
        windowId,
        "mobile",
      );
    },
    "/api/gitlab/audit-log/query": (body, windowId) =>
      Promise.resolve(
        runtime.queryGitLabAuditLog(
          validateIpc(gitlabAuditLogQuerySchema, body, "POST /api/gitlab/audit-log/query"),
          windowId,
        ),
      ),
    "/api/gitlab/audit-log/stats": (body, windowId) =>
      Promise.resolve(
        runtime.getGitLabAuditStats(
          validateIpc(gitlabAuditLogStatsSchema, body, "POST /api/gitlab/audit-log/stats"),
          windowId,
        ),
      ),
    "/api/gitlab/list-remote-branches": (body, windowId) =>
      runtime.gitlabListRemoteBranches(
        validateIpc(gitPayloadSchema, body, "POST /api/gitlab/list-remote-branches"),
        windowId,
      ),
    "/api/gitlab/create-pull-request": (body, windowId) =>
      runtime.gitlabCreatePullRequest(
        validateIpc(gitPayloadSchema, body, "POST /api/gitlab/create-pull-request"),
        windowId,
      ),
    "/api/github/quickfix/list-repos": (body, windowId) =>
      runtime.githubQuickFixListRepos(
        validateIpc(githubQuickFixListReposSchema, body, "POST /api/github/quickfix/list-repos"),
        windowId,
      ),
    "/api/github/quickfix/list-branches": (body, windowId) =>
      runtime.githubQuickFixListBranches(
        validateIpc(githubQuickFixListBranchesSchema, body, "POST /api/github/quickfix/list-branches"),
        windowId,
      ),
    "/api/gitlab/quickfix/list-repos": (body, windowId) =>
      runtime.gitlabQuickFixListRepos(
        validateIpc(gitlabQuickFixListReposSchema, body, "POST /api/gitlab/quickfix/list-repos"),
        windowId,
      ),
    "/api/gitlab/quickfix/list-branches": (body, windowId) =>
      runtime.gitlabQuickFixListBranches(
        validateIpc(gitlabQuickFixListBranchesSchema, body, "POST /api/gitlab/quickfix/list-branches"),
        windowId,
      ),
    // Review Git operations (refresh, rebase, push, force push, push-and-publish)
    // answer at once with an operation id and report by event / payload. Routed
    // here so the runtime knows WHO is asking and refuses a workspace outside
    // the caller's profile before anything starts.
    "/api/review-git/start": (body, windowId) =>
      runtime.startReviewGitOperation(validateIpc(reviewGitStartSchema, body, "POST /api/review-git/start"), windowId),
    "/api/review-pr-action/prepare": async (body, windowId, _signal, capabilities) => {
      const result = await runtime.prepareReviewPrAction(
        validateIpc(prepareReviewPrActionSchema, body, "POST /api/review-pr-action/prepare"),
        windowId,
      );
      if (!("snapshot" in result)) return result;
      let snapshot = result.snapshot;
      if (!capabilities?.includes(REVIEW_PR_MERGE_METHODS_CAPABILITY)) snapshot = withoutReviewPrMergeMethods(snapshot);
      if (!capabilities?.includes(REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY))
        snapshot = withoutReviewPrReviewerActions(snapshot);
      if (!capabilities?.includes(REVIEW_PR_TEAM_REVIEWERS_CAPABILITY))
        snapshot = withoutReviewPrTeamReviewers(snapshot);
      return { snapshot };
    },
    "/api/review-pr-action/confirm": (body, windowId) =>
      runtime.confirmReviewPrAction(
        validateIpc(reviewPrActionConfirmSchema, body, "POST /api/review-pr-action/confirm"),
        windowId,
      ),
    "/api/review/start": (body, windowId) =>
      runtime.startPullRequestReview(
        validateIpc(startPullRequestReviewSchema, body, `POST ${START_PULL_REQUEST_REVIEW_ROUTE}`),
        windowId,
      ),
    // The user's answer to a review agent's folder-trust question; scoped to the caller's profile by the runtime.
    "/api/review/trust-folder": (body, windowId) =>
      runtime.trustReviewFolder(
        validateIpc(trustReviewFolderSchema, body, `POST ${TRUST_REVIEW_FOLDER_ROUTE}`),
        windowId,
      ),
    // Starts an agent on a pipeline run (a checkout plus its logs) and answers at once with an operation id; the
    // runtime refuses a connection outside the caller's profile.
    "/api/azure/pipelines/agent-start": (body, windowId) =>
      runtime.startPipelineAgent(
        validateIpc(startPipelineAgentSchema, body, `POST ${START_PIPELINE_AGENT_ROUTE}`),
        windowId,
      ),
    // Hands an agent tab's work over to another agent; the runtime refuses a tab outside the caller's profile.
    "/api/agent-handoff/start": (body, windowId) =>
      runtime.startAgentHandoff(
        validateIpc(startAgentHandoffSchema, body, `POST ${START_AGENT_HANDOFF_ROUTE}`),
        windowId,
      ),
    "/api/agent-handoff/options": (body, windowId) =>
      runtime.getAgentHandoffOptions(
        validateIpc(agentHandoffOptionsSchema, body, `POST ${AGENT_HANDOFF_OPTIONS_ROUTE}`),
        windowId,
      ),
    // Each accepted issue start is bound to the calling profile, including queued jobs.
    "/api/issue/development/batch": (body, windowId) =>
      runtime.developmentBatch(
        validateIpc(developmentBatchSchema, body, "POST /api/issue/development/batch"),
        windowId,
      ),
    "/api/issue/development/start": (body, windowId) =>
      runtime.startIssueDevelopment(
        validateIpc(startIssueDevelopmentSchema, body, `POST ${START_ISSUE_DEVELOPMENT_ROUTE}`),
        windowId,
      ),
    "/api/jira/development/start": (body, windowId) =>
      runtime.startJiraDevelopment(
        validateIpc(startJiraDevelopmentSchema, body, `POST ${START_JIRA_DEVELOPMENT_ROUTE}`),
        windowId,
      ),
    // Jira issue writes run through the same preview -> confirm -> execute flow as on the desktop. They are routed
    // here because the write safety (confirmation tokens, journal) is keyed by viewer and profile, and the runtime
    // refuses a Jira connection outside the caller's profile. Each makes several Jira requests in a row, so they share
    // one budget that answers before the mobile relay's 30 s cut-off.
    "/api/jira/transitions": (body, windowId) => {
      const { ref } = validateIpc(jiraTransitionLookupSchema, body, "POST /api/jira/transitions");
      return withinJiraCallBudget(REMOTE_JIRA_CALL_BUDGET_MS, () => runtime.jiraListTransitions(ref, windowId));
    },
    "/api/jira/write/preview": (body, windowId) => {
      const input = validateIpc(jiraWritePreviewSchema, body, "POST /api/jira/write/preview");
      return withinJiraCallBudget(REMOTE_JIRA_CALL_BUDGET_MS, async () => {
        if (input.action === "assign") return runtime.jiraPreviewAssign(input, windowId);
        if (input.action === "transition") return runtime.jiraPreviewTransition(input, windowId);
        if (input.action === "comment") return runtime.jiraPreviewComment(input, windowId);
        if (input.action === "worklog") return runtime.jiraPreviewWorklog(input, windowId);
        return runtime.jiraPreviewRemoteLink(input, windowId);
      });
    },
    "/api/jira/write/execute": (body, windowId) => {
      const input = validateIpc(jiraWriteExecuteSchema, body, "POST /api/jira/write/execute");
      return withinJiraCallBudget(REMOTE_JIRA_CALL_BUDGET_MS, async () => {
        if (input.action === "assign") return runtime.jiraExecuteAssign(input, windowId);
        if (input.action === "transition") return runtime.jiraExecuteTransition(input, windowId);
        if (input.action === "comment") return runtime.jiraExecuteComment(input, windowId);
        if (input.action === "worklog") return runtime.jiraExecuteWorklog(input, windowId);
        return runtime.jiraExecuteRemoteLink(input, windowId);
      });
    },
    "/api/jira/write/history": (body, windowId) =>
      runtime.jiraGetWriteHistory(validateIpc(jiraWriteHistorySchema, body, "POST /api/jira/write/history"), windowId),
    "/api/jira/write/reconcile": (body, windowId) => {
      const { journalId } = validateIpc(jiraWriteReconcileRemoteSchema, body, "POST /api/jira/write/reconcile");
      return withinJiraCallBudget(REMOTE_JIRA_CALL_BUDGET_MS, () => runtime.jiraReconcileWrite(journalId, windowId));
    },
    "/api/review/agent-prepare": (body, windowId) =>
      runtime.startReviewAgentPreparation(
        validateIpc(startReviewAgentPreparationSchema, body, "POST /api/review/agent-prepare"),
        windowId,
      ),
    "/api/review/agent-prepare/stop": (body, windowId) =>
      runtime.stopReviewAgentPreparation(
        validateIpc(reviewAgentPreparationStopSchema, body, "POST /api/review/agent-prepare/stop"),
        windowId,
      ),
    // Sync publishes queued draft comments to the PR provider — an
    // externally visible side effect that must refuse cross-profile prKeys.
    "/api/review-bridge/pull-request/sync": (body, windowId) => runtime.syncReviewBridgePullRequest(body, windowId),
    // File manager. Routed here so the call knows WHO is asking: the roots a path may
    // live under are narrowed to the caller's profile (see fileRoute), where the flat
    // API_ROUTES table gave every bound session every workspace's roots. A phone may
    // create one folder. The route gate refuses all other local file mutations.
    "/api/file/search": fileRoute("search", (body, viewer) =>
      fm.searchWorkspaceFiles("remote:" + viewer, validateIpc(fileSearchSchema, body, "/api/file/search")),
    ),
    "/api/file/list": fileRoute("list", (body) =>
      fm.listDirectory(body.rootPath as string, body.relativePath as string),
    ),
    "/api/file/tree": fileRoute("tree", (body) =>
      fm.getDirectoryTree(body.rootPath as string, body.relativePath as string),
    ),
    "/api/file/preview": fileRoute("preview", (body) => {
      const request = validateIpc(filePreviewSchema, body, "/api/file/preview");
      return fm.readFilePreview(
        request.rootPath,
        request.relativePath,
        request.quickView ? { thumbnail: fm.desktopImageThumbnail } : undefined,
      );
    }),
    "/api/file/read": fileRoute("read", (body) =>
      fm.readFileContent(body.rootPath as string, body.relativePath as string),
    ),
    "/api/file/read-chunk": fileRoute("read-chunk", (body) => {
      const request = validateIpc(fileReadChunkSchema, body, "/api/file/read-chunk");
      return fm.readFileChunk(request.rootPath, request.relativePath, request.offset, request.length);
    }),
    "/api/file/upload": fileRoute("upload", (body) =>
      fm.uploadFile(validateIpc(fileUploadSchema, body, "/api/file/upload")),
    ),
    "/api/file/write": fileRoute("write", async (body) => {
      const { rootPath, relativePath, content, expectedMtimeMs } = validateIpc(
        fileWriteSchema,
        body,
        "/api/file/write",
      );
      return fm.writeFileContent(rootPath, relativePath, content, expectedMtimeMs);
    }),
    "/api/file/create-file": fileRoute("create-file", async (body) => {
      const { rootPath, parentPath, name } = validateIpc(fileCreateSchema, body, "/api/file/create-file");
      if (name === "." || name === ".." || /[\\/]/.test(name)) {
        throw new ClientRequestError("Enter a single file name.");
      }
      return fm.createFile(rootPath, parentPath, name);
    }),
    "/api/file/create-dir": fileRoute("create-dir", async (body, viewer) => {
      const request = fileCreateSchema.safeParse(body);
      if (!request.success) throw new ClientRequestError("Choose a parent folder and enter a folder name.");
      const { rootPath, parentPath, name } = request.data;
      const sessionId = parseRemoteViewerId(viewer);
      if (sessionId && activeSessions.get(sessionId)?.deviceId) {
        return fm.createMobileDirectory(rootPath, parentPath, name);
      }
      return fm.createDirectory(rootPath, parentPath, name);
    }),
    "/api/file/rename": fileRoute("rename", async (body) => {
      const { rootPath, relativePath, newName } = validateIpc(fileRenameSchema, body, "/api/file/rename");
      return fm.renameEntry(rootPath, relativePath, newName);
    }),
    "/api/file/delete": fileRoute("delete", async (body) => {
      const { rootPath, relativePath } = validateIpc(fileDeleteSchema, body, "/api/file/delete");
      return fm.deleteEntry(rootPath, relativePath);
    }),
    "/api/file/git-ignore": fileRoute("git-ignore", async (body) => {
      const { rootPath, relativePath, isDirectory } = validateIpc(fileGitIgnoreSchema, body, "/api/file/git-ignore");
      return fm.addToGitignore(rootPath, relativePath, isDirectory);
    }),
    "/api/file/move": fileRoute("move", async (body) => {
      const { rootPath, fromPath, toPath } = validateIpc(fileMoveSchema, body, "/api/file/move");
      return fm.moveEntry(rootPath, fromPath, toPath);
    }),
    "/api/file/copy": fileRoute("copy", async (body) => {
      const { rootPath, fromPath, toPath } = validateIpc(fileMoveSchema, body, "/api/file/copy");
      return fm.copyEntry(rootPath, fromPath, toPath);
    }),
    "/api/file/info": fileRoute("info", (body) => fm.getFileInfo(body.rootPath as string, body.relativePath as string)),
    "/api/file/git-status": fileRoute("git-status", (body) =>
      fm.getGitFileStatus(body.rootPath as string, { includeIgnored: !!body.includeIgnored }),
    ),
    "/api/file/git-refs": fileRoute("git-refs", (body) =>
      fm.getGitRefs(body.rootPath as string, (body.relativePath as string) || ""),
    ),
    "/api/file/git-diff": fileRoute("git-diff", (body) =>
      fm.computeFileDiff(body.rootPath as string, body.relativePath as string, {
        source: (body.source as string) || "head",
        revisionRef: (body.revisionRef as string) || "",
        baseRef: (body.baseRef as string) || "",
        targetRef: (body.targetRef as string) || "",
        basePath: (body.basePath as string) || undefined,
      }),
    ),
    "/api/file/commit-files": fileRoute("commit-files", (body) =>
      fm.getCommitFiles(body.rootPath as string, body.hash as string),
    ),
    "/api/file/commit-diff": fileRoute("commit-diff", (body) =>
      fm.computeCommitFileDiff(body.rootPath as string, body.relativePath as string, body.hash as string),
    ),
    // A recovery decision resumes or resets a supervised task and, when it
    // succeeds, stamps `lastWorkedAt`. Both need the caller's viewer id: the
    // dialog can list candidates from more than one profile, so the target is
    // taken from the authoritative candidate and the stamp is credited in the
    // deciding viewer's context (V5 review, Fáze 1).
    "/api/task-recovery/resolve": (body, windowId) => {
      assertPhoneRecoveryTargets(body.decisions, windowId);
      return runtime.resolveTaskRecovery(body.decisions, windowId);
    },
    "/api/azure/quickfix/create": (body, windowId) =>
      runtime.azureQuickFixCreate(validateIpc(quickFixCreateSchema, body, "POST /api/azure/quickfix/create"), windowId),
    "/api/github/quickfix/create": (body, windowId) =>
      runtime.githubQuickFixCreate(
        validateIpc(githubQuickFixCreateSchema, body, "POST /api/github/quickfix/create"),
        windowId,
      ),
    "/api/gitlab/quickfix/create": (body, windowId) =>
      runtime.gitlabQuickFixCreate(
        validateIpc(gitlabQuickFixCreateSchema, body, "POST /api/gitlab/quickfix/create"),
        windowId,
      ),
    // Provider-neutral: which provider + connection owns a git remote, resolved in the caller's profile.
    "/api/git/provider-for-remote": (body, windowId) =>
      runtime.gitProviderForRemote(
        validateIpc(gitProviderForRemoteSchema, body, "POST /api/git/provider-for-remote"),
        windowId,
      ),
    "/api/automation/create": (body, windowId) =>
      runtime.createAutomation(validateIpc(automationCreateSchema, body, "POST /api/automation/create"), windowId),
    "/api/automation/update": (body, windowId) =>
      runtime.updateAutomation(validateIpc(automationUpdateSchema, body, "POST /api/automation/update"), windowId),
    "/api/automation/set-enabled": (body, windowId) =>
      runtime.setAutomationEnabled(
        validateIpc(automationSetEnabledSchema, body, "POST /api/automation/set-enabled"),
        windowId,
      ),
    "/api/automation/run-now": (body, windowId) =>
      runtime.runAutomationNow(validateIpc(automationRunNowSchema, body, "POST /api/automation/run-now"), windowId),
    "/api/automation/stop-run": (body, windowId) =>
      runtime.stopAutomationRun(validateIpc(automationRunRefSchema, body, "POST /api/automation/stop-run"), windowId),
    "/api/automation/runs": (body, windowId) =>
      runtime.listAutomationRuns(validateIpc(automationRunsSchema, body, "POST /api/automation/runs"), windowId),
    "/api/automation/delete-runs": (body, windowId) =>
      runtime.deleteAutomationRuns(
        validateIpc(automationDeleteRunsSchema, body, "POST /api/automation/delete-runs"),
        windowId,
      ),
    "/api/automation/run-result": (body, windowId) =>
      runtime.getAutomationRunResult(
        validateIpc(automationRunRefSchema, body, "POST /api/automation/run-result"),
        windowId,
      ),
    "/api/automation/set-paused": (body, windowId) =>
      runtime.setAutomationsPaused(validateIpc(automationSetPausedSchema, body, "POST /api/automation/set-paused")),
    "/api/task/create": (body, windowId) =>
      runtime.createTaskWorkspace(validateIpc(taskWorkspaceCreateSchema, body, "POST /api/task/create"), windowId),
    "/api/git/create-worktree": (body, windowId) => runtime.createWorktree(body, windowId),
    "/api/git/preview-worktree-path": (body, windowId) =>
      runtime.previewWorktreePath(
        validateIpc(worktreePathPreviewSchema, body, "POST /api/git/preview-worktree-path"),
        windowId,
      ),
    "/api/sidebar-notes/list": (body, windowId) =>
      runtime.listSidebarNotes(validateIpc(sidebarNotesScopeSchema, body, "POST /api/sidebar-notes/list"), windowId),
    "/api/sidebar-notes/save": (body, windowId) =>
      runtime.saveSidebarNote(validateIpc(saveSidebarNoteSchema, body, "POST /api/sidebar-notes/save"), windowId),
    "/api/sidebar-notes/installation/get": () => Promise.resolve(runtime.getInstallationNote()),
    "/api/sidebar-notes/installation/save": installationNoteWrite(
      "save",
      (body) =>
        runtime.saveInstallationNote(
          validateIpc(saveInstallationNoteSchema, body, "POST /api/sidebar-notes/installation/save"),
        ),
      (body) => Buffer.byteLength(String((body as { text?: unknown })?.text ?? ""), "utf8"),
    ),
    "/api/sidebar-notes/installation/undo": installationNoteWrite(
      "undo",
      (body) =>
        runtime.undoInstallationNote(
          validateIpc(undoInstallationNoteSchema, body, "POST /api/sidebar-notes/installation/undo"),
        ),
      (_body, result) =>
        Buffer.byteLength(String((result as { note?: { text?: unknown } } | undefined)?.note?.text ?? ""), "utf8"),
    ),
    "/api/sidebar-notes/undo": (body, windowId) =>
      runtime.undoSidebarNote(validateIpc(undoSidebarNoteSchema, body, "POST /api/sidebar-notes/undo"), windowId),
    "/api/sidebar-notes/delete": async (body, windowId) => {
      await runtime.deleteSidebarNote(
        validateIpc(deleteSidebarNoteSchema, body, "POST /api/sidebar-notes/delete"),
        windowId,
      );
      return { ok: true };
    },
    "/api/sidebar-notes/set-color": (body, windowId) =>
      runtime.setSidebarNoteColor(
        validateIpc(setSidebarNoteColorSchema, body, "POST /api/sidebar-notes/set-color"),
        windowId,
      ),
    // saveWorkspace can change profileId or overwrite an existing
    // workspace; without slot-aware routing a remote on profile B
    // could create entries in profile A or hijack profile-A workspaces.
    "/api/workspace/save": saveWorkspaceForViewer,
    "/api/project/save": saveWorkspaceForViewer,
    "/api/workspace/set-ui-state": (body, windowId) =>
      runtime.setWorkspaceUIState(body.workspaceId, body.uiState, windowId),
    // Task lifecycle ops drive the runner against the workspace's cwd
    // (edits TASK.md, signals PTY, etc). Cross-profile must refuse.
    "/api/task/start": (body, windowId) =>
      runtime.startTask(validateIpc(taskWorkspaceActionSchema, body, "POST /api/task/start").workspaceId, windowId),
    "/api/task/stop": (body, windowId) => Promise.resolve(runtime.stopTask(body.workspaceId, windowId)),
    "/api/task/pause": (body, windowId) => Promise.resolve(runtime.pauseTask(body.workspaceId, windowId)),
    "/api/task/resume": (body, windowId) => Promise.resolve(runtime.resumeTask(body.workspaceId, windowId)),
    "/api/task/reset": (body, windowId) => runtime.resetTask(body.workspaceId, windowId),
    "/api/task/update-settings": (body, windowId) => {
      requirePairedMobileViewer(windowId);
      const parsed = validateIpc(mobileTaskUpdateSettingsSchema, body, "POST /api/task/update-settings");
      return runtime.updateTaskSettings(parsed.workspaceId, parsed, windowId);
    },
    "/api/task/update-description": (body, windowId) => {
      const parsed = validateIpc(taskUpdateDescriptionSchema, body, "POST /api/task/update-description");
      return runtime.updateTaskDescription(parsed.workspaceId, parsed.description, windowId);
    },
    // Companion loop (attached mode) — validated explicitly here (unlike the
    // legacy /api/task/create gap noted above) since remote/mobile clients
    // are the least-trusted caller for a new create channel.
    "/api/task/create-companion": (body, windowId) => {
      const parsed = validateIpc(taskCompanionCreateSchema, body, "POST /api/task/create-companion");
      return runtime.createCompanionTask(parsed, windowId);
    },
    "/api/task/answer-companion": (body, windowId) => {
      const parsed = validateIpc(taskCompanionAnswerSchema, body, "POST /api/task/answer-companion");
      return runtime.answerCompanionTask(parsed.workspaceId, parsed.questionIds, parsed.answer, windowId);
    },
    // Activation also moves slot.activeWorkspaceId for the bound slot
    // (legacy activateWorkspace mirrors to windowSlots[0]) — must be
    // refused when the target lives in another profile.
    "/api/workspace/activate": (body, windowId) =>
      runtime.activateWorkspace((body.workspaceId || body.projectId) as string, windowId),
    "/api/project/activate": (body, windowId) =>
      runtime.activateWorkspace((body.workspaceId || body.projectId) as string, windowId),
    // Delete is irreversible — cross-profile delete is data loss in
    // another profile.
    "/api/workspace/delete": (body, windowId) => {
      const wsId = validateIpc(
        workspaceIdSchema,
        body.workspaceId || body.projectId,
        "remote-slot:workspace/delete.workspaceId",
      );
      const opts = validateIpc(
        workspaceDeleteOptionsSchema,
        { deleteFromDisk: body.deleteFromDisk, diskPath: body.diskPath },
        "remote-slot:workspace/delete.options",
      );
      return runtime.deleteWorkspace(wsId, opts, windowId);
    },
    "/api/project/delete": (body, windowId) => {
      const wsId = validateIpc(
        workspaceIdSchema,
        body.workspaceId || body.projectId,
        "remote-slot:project/delete.workspaceId",
      );
      const opts = validateIpc(
        workspaceDeleteOptionsSchema,
        { deleteFromDisk: body.deleteFromDisk, diskPath: body.diskPath },
        "remote-slot:project/delete.options",
      );
      return runtime.deleteWorkspace(wsId, opts, windowId);
    },
    // Connection save/delete pins connection.profileId to the bound
    // window's profile; without slot-aware routing a remote on profile
    // B that omits profileId silently lands the connection in
    // windowSlots[0]'s profile (typically "default").
    "/api/azure/verify-connection": (body, windowId) => runtime.verifyAzureConnection(body.connection || {}, windowId),
    "/api/azure/save-connection": (body, windowId) => runtime.saveAzureConnection(body.connection || body, windowId),
    "/api/azure/delete-connection": (body, windowId) =>
      runtime.deleteAzureConnection(body.connectionId || body.id || "", windowId),
    "/api/telegram/verify-connection": (body, windowId) =>
      runtime.verifyTelegramConnection(body.connection || {}, windowId),
    "/api/telegram/detect-chats": (body, windowId) => runtime.detectTelegramChats(body.connection || {}, windowId),
    "/api/telegram/preferences": async (body, windowId) => {
      const preferences = validateIpc(telegramPreferencesSchema, body, "POST /api/telegram/preferences");
      const { payload } = await runtime.updateTelegramPreferences(preferences, windowId);
      // This mutation's state response is useful to the desktop renderer, but
      // Telegram connection identity is desktop-managed. V2 core adaptation
      // already empties these rows; do it here as well for legacy protocol
      // clients, which otherwise receive a full composed payload.
      const appState = payload?.appState;
      const settings = appState?.settings;
      const integrations = settings?.integrations;
      const telegram = integrations?.telegram;
      if (!telegram || typeof telegram !== "object") return payload;
      return {
        ...payload,
        appState: {
          ...appState,
          settings: {
            ...settings,
            integrations: {
              ...integrations,
              telegram: { ...telegram, connections: [] },
            },
          },
        },
      };
    },
    "/api/telegram/save-connection": async (body, windowId) => {
      const result = await runtime.saveTelegramConnection(body.connection || {}, windowId);
      return result.payload;
    },
    "/api/github/verify-connection": (body, windowId) =>
      runtime.verifyGitHubConnection(body.connection || {}, windowId),
    "/api/github/save-connection": (body, windowId) => runtime.saveGitHubConnection(body.connection || body, windowId),
    "/api/github/delete-connection": (body, windowId) =>
      runtime.deleteGitHubConnection(body.connectionId || body.id || "", windowId),
    // Same profile pinning as GitHub: save/delete refuse a foreign profile and derive tokenRef from the id.
    "/api/gitlab/verify-connection": (body, windowId) =>
      runtime.verifyGitLabConnection(
        validateIpc(gitlabConnectionSchema, body.connection || {}, "POST /api/gitlab/verify-connection"),
        windowId,
      ),
    "/api/gitlab/save-connection": (body, windowId) =>
      runtime.saveGitLabConnection(
        validateIpc(gitlabConnectionSchema, body.connection || {}, "POST /api/gitlab/save-connection"),
        windowId,
      ),
    "/api/gitlab/delete-connection": (body, windowId) =>
      runtime.deleteGitLabConnection(
        validateIpc(gitlabIdSchema, body.connectionId ?? body.id, "POST /api/gitlab/delete-connection"),
        windowId,
      ),
    // Activation in window slot — same cross-profile rules as workspace.
    "/api/session/activate-in-window": (body, windowId) => runtime.activateSessionInWindow(body.sessionId, windowId),
    // Reorder must be slot-aware: the runtime's profile-safe branch only
    // activates when windowId is supplied. Without it, the legacy global
    // branch replaces the entire workspaces array with the caller's IDs
    // and silently drops every workspace in other profiles.
    "/api/workspace/reorder": (body, windowId) =>
      runtime.reorderWorkspaces((body.workspaceIds || body.projectIds || []) as string[], windowId),
    "/api/project/reorder": (body, windowId) =>
      runtime.reorderWorkspaces((body.workspaceIds || body.projectIds || []) as string[], windowId),
    // Review-bridge handlers can publish comments to the PR provider
    // and sync queued drafts to the PR provider — externally
    // visible side effects that must refuse cross-profile.
    "/api/review-bridge/draft-comment/create": (body, windowId) =>
      runtime.createReviewBridgeDraftComment(body, windowId),
    "/api/review-bridge/draft/save": (body, windowId) => runtime.saveReviewBridgeDraft(body, windowId),
    "/api/review-bridge/draft/queue": (body, windowId) => runtime.queueReviewBridgeDraft(body, windowId),
    "/api/review-bridge/draft/delete": (body, windowId) => runtime.deleteReviewBridgeDraft(body, windowId),
    "/api/review-bridge/comment/delete": (body, windowId) => runtime.deleteReviewBridgeComment(body, windowId),
    "/api/review-bridge/comment/reply-with-changes": (body, windowId) => runtime.replyWithCodeChanges(body, windowId),
    // Git ops all mutate state in a workspace's cwd (and gitFetch/Push/Pull
    // touch external remotes). Routing them through slotAwareRoute pins
    // each request to the caller's bound profile so a remote/mobile
    // client can't drive git on a workspace they don't see.
    "/api/git/fetch": (body, windowId) => runtime.gitFetch(body, windowId),
    "/api/git/pull": (body, windowId) => runtime.gitPull(body, windowId),
    "/api/git/push": (body, windowId) => runtime.gitPush(body, windowId),
    "/api/git/checkout-branch": (body, windowId) => runtime.gitCheckoutBranch(body, windowId),
    "/api/git/create-branch": (body, windowId) => runtime.gitCreateBranch(body, windowId),
    "/api/git/merge-into-current": (body, windowId) =>
      runtime.gitMergeIntoCurrent(validateIpc(gitPayloadSchema, body, "POST /api/git/merge-into-current"), windowId),
    "/api/git/rebase-onto": (body, windowId) =>
      runtime.gitRebaseOnto(validateIpc(gitPayloadSchema, body, "POST /api/git/rebase-onto"), windowId),
    // Cherry-pick / squash rewrite history in the workspace's cwd —
    // validate like the IPC path (hash regex blocks option injection).
    "/api/git/cherry-pick": (body, windowId) =>
      runtime.gitCherryPick(validateIpc(gitCherryPickSchema, body, "POST /api/git/cherry-pick"), windowId),
    "/api/git/squash-commits": (body, windowId) =>
      runtime.gitSquashCommits(validateIpc(gitSquashSchema, body, "POST /api/git/squash-commits"), windowId),
    "/api/git/continue": (body, windowId) => runtime.gitContinueOperation(body, windowId),
    "/api/git/abort": (body, windowId) => runtime.gitAbortOperation(body, windowId),
    "/api/git/diff-preview": (body, windowId) => runtime.gitDiffPreview(body, windowId),
    // Names no target: the checkouts come from the caller's profile, never from the body.
    "/api/git/unmerged-worktrees": (_body, windowId) => runtime.gitUnmergedWorktrees(windowId),
    "/api/git/worktree-plan": (body, windowId) =>
      runtime.gitWorktreePlan(validateIpc(gitWorktreePlanSchema, body, "POST /api/git/worktree-plan"), windowId),
    "/api/git/worktree-statuses": (body, windowId) =>
      runtime.gitWorktreeStatuses(
        validateIpc(gitWorktreeStatusesSchema, body, "POST /api/git/worktree-statuses"),
        windowId,
      ),
    "/api/git/worktree-integrate": (body, windowId) =>
      runtime.gitWorktreeIntegrate(
        validateIpc(gitWorktreeIntegrateSchema, body, "POST /api/git/worktree-integrate"),
        windowId,
      ),
    "/api/git/task-result": (body, windowId) =>
      runtime.gitTaskResult(validateIpc(gitTaskResultSchema, body, "POST /api/git/task-result"), windowId),
    "/api/git/compare-branch": (body, windowId) => runtime.gitCompareBranch(body, windowId),
    "/api/git/merge-into-base": (body, windowId) => runtime.gitMergeCurrentIntoBase(body, windowId),
    "/api/git/remove-worktree": (body, windowId) => runtime.gitRemoveWorktree(body, windowId),
    "/api/git/commit-all": (body, windowId) =>
      runtime.gitCommitAll(validateIpc(gitCommitSchema, body, "POST /api/git/commit-all"), windowId),
    "/api/git/stage-file": (body, windowId) =>
      runtime.gitStageFile(validateIpc(gitStageFileSchema, body, "POST /api/git/stage-file"), windowId),
    "/api/git/stage-hunk": (body, windowId) =>
      runtime.gitStageHunk(validateIpc(gitStageHunkSchema, body, "POST /api/git/stage-hunk"), windowId),
    "/api/git/unstage-file": (body, windowId) =>
      runtime.gitUnstageFile(validateIpc(gitStageFileSchema, body, "POST /api/git/unstage-file"), windowId),
    "/api/git/commit-staged": (body, windowId) =>
      runtime.gitCommitStaged(validateIpc(gitCommitStagedSchema, body, "POST /api/git/commit-staged"), windowId),
    // Validate the same way the Electron IPC handlers do (ipc.ts) and the
    // branch routes below: this slot-aware map is the LIVE remote path for
    // stash ops (it intercepts before handleApiRequest), so without these
    // the `stash@{N}` ref regex and the 64 MiB import cap would never run
    // on the remote/mobile transport.
    "/api/git/stash": (body, windowId) =>
      runtime.gitStash(validateIpc(gitPayloadSchema, body, "POST /api/git/stash"), windowId),
    "/api/git/stash-pop": (body, windowId) =>
      runtime.gitStashPop(validateIpc(gitPayloadSchema, body, "POST /api/git/stash-pop"), windowId),
    // Stash detail/lifecycle ops are slot-aware too: write actions mutate
    // the workspace's working tree, and even the read actions expose file
    // content, so both must refuse cross-profile workspace IDs.
    "/api/git/stash-list": (body, windowId) =>
      runtime.gitListStashes(validateIpc(gitStashListSchema, body, "POST /api/git/stash-list"), windowId),
    "/api/git/stash-files": (body, windowId) =>
      runtime.gitStashFiles(validateIpc(gitStashFilesSchema, body, "POST /api/git/stash-files"), windowId),
    "/api/git/stash-file-diff": (body, windowId) =>
      runtime.gitStashFileDiff(validateIpc(gitStashFileDiffSchema, body, "POST /api/git/stash-file-diff"), windowId),
    "/api/git/stash-apply": (body, windowId) =>
      runtime.gitStashApply(validateIpc(gitStashApplySchema, body, "POST /api/git/stash-apply"), windowId),
    "/api/git/stash-drop": (body, windowId) =>
      runtime.gitStashDrop(validateIpc(gitStashDropSchema, body, "POST /api/git/stash-drop"), windowId),
    "/api/git/stash-branch": (body, windowId) =>
      runtime.gitStashBranch(validateIpc(gitStashBranchSchema, body, "POST /api/git/stash-branch"), windowId),
    "/api/git/stash-export": (body, windowId) =>
      runtime.gitStashExport(validateIpc(gitStashExportSchema, body, "POST /api/git/stash-export"), windowId),
    "/api/git/stash-import": (body, windowId) =>
      runtime.gitStashImport(validateIpc(gitStashImportSchema, body, "POST /api/git/stash-import"), windowId),
    "/api/git/commit-diff": (body, windowId) => runtime.gitCommitDiff(body, windowId),
    "/api/git/commit-info": (body, windowId) => runtime.gitCommitInfo(body, windowId),
    "/api/git/log-page": (body, windowId) => runtime.gitLogPage(body, windowId),
    "/api/git/list-tags": (body, windowId) => runtime.gitListTags(body, windowId),
    "/api/git/create-tag": (body, windowId) => runtime.gitCreateTag(body, windowId),
    "/api/git/delete-tag": (body, windowId) => runtime.gitDeleteTag(body, windowId),
    "/api/git/push-tag": (body, windowId) =>
      runtime.gitPushTag(validateIpc(gitPayloadSchema, body, "POST /api/git/push-tag"), windowId),
    "/api/git/push-all-tags": (body, windowId) =>
      runtime.gitPushAllTags(validateIpc(gitPayloadSchema, body, "POST /api/git/push-all-tags"), windowId),
    "/api/git/delete-remote-tag": (body, windowId) =>
      runtime.gitDeleteRemoteTag(validateIpc(gitPayloadSchema, body, "POST /api/git/delete-remote-tag"), windowId),
    "/api/git/force-push-with-lease": (body, windowId) => runtime.gitForcePushWithLease(body, windowId),
    "/api/git/list-branches": (body, windowId) =>
      runtime.gitListBranches(validateIpc(gitBranchListSchema, body, "POST /api/git/list-branches"), windowId),
    "/api/git/delete-branch": (body, windowId) =>
      runtime.gitDeleteBranch(validateIpc(gitBranchDeleteSchema, body, "POST /api/git/delete-branch"), windowId),
    "/api/git/delete-remote-branch": (body, windowId) =>
      runtime.gitDeleteRemoteBranch(
        validateIpc(gitRemoteBranchDeleteSchema, body, "POST /api/git/delete-remote-branch"),
        windowId,
      ),
    "/api/git/rename-branch": (body, windowId) =>
      runtime.gitRenameBranch(validateIpc(gitBranchRenameSchema, body, "POST /api/git/rename-branch"), windowId),
    "/api/git/checkout-remote-branch": (body, windowId) =>
      runtime.gitCheckoutRemoteBranch(
        validateIpc(gitCheckoutRemoteSchema, body, "POST /api/git/checkout-remote-branch"),
        windowId,
      ),
    "/api/git/log-graph": (body, windowId) =>
      runtime.gitLogGraph(validateIpc(gitLogGraphSchema, body, "POST /api/git/log-graph"), windowId),
    // Conflict-resolution ops mutate / read a workspace's working tree
    // (skip a commit, list/read conflicted files, stage/unstage a
    // resolution), so — like every other git op above — they must be pinned
    // to the caller's bound profile. Without slot-aware routing they fell
    // through to handleApiRequest with no windowId, and resolveGitWorkspace
    // then fell back to windowSlots[0]'s profile, letting a remote client on
    // profile B drive conflict resolution on a workspace in profile A. Same
    // gitPayloadSchema the IPC handlers validate with (ipc.ts).
    "/api/git/skip": (body, windowId) =>
      runtime.gitSkipCommit(validateIpc(gitPayloadSchema, body, "POST /api/git/skip"), windowId),
    "/api/git/list-conflicts": (body, windowId) =>
      runtime.gitListConflicts(validateIpc(gitPayloadSchema, body, "POST /api/git/list-conflicts"), windowId),
    "/api/git/conflict-detail": (body, windowId) =>
      runtime.gitConflictDetail(validateIpc(gitPayloadSchema, body, "POST /api/git/conflict-detail"), windowId),
    "/api/git/resolve-conflict": (body, windowId) =>
      runtime.gitResolveConflict(validateIpc(gitPayloadSchema, body, "POST /api/git/resolve-conflict"), windowId),
    "/api/git/unresolve-conflict": (body, windowId) =>
      runtime.gitUnresolveConflict(validateIpc(gitPayloadSchema, body, "POST /api/git/unresolve-conflict"), windowId),
    // Grid mutations resolve their target profile from windowId. Without
    // the slot-aware path a mobile client bound to profile B would mutate
    // profile A's grid (runtime falls back to windowSlots[0] when no
    // windowId is supplied — see resolveWorkspaceGridProfile).
    "/api/workspace-grid/enable": (body, windowId) => {
      const parsed = validateIpc(workspaceGridEnableSchema, body, "POST /api/workspace-grid/enable");
      return runtime.enableWorkspaceGrid(parsed.layout, parsed.workspaceIds, windowId);
    },
    "/api/workspace-grid/disable": (_body, windowId) => runtime.disableWorkspaceGrid(windowId),
    "/api/workspace-grid/set-layout": (body, windowId) => {
      const parsed = validateIpc(workspaceGridSetLayoutSchema, body, "POST /api/workspace-grid/set-layout");
      return runtime.setGridLayout(parsed.layout, windowId);
    },
    "/api/workspace-grid/set-cell": (body, windowId) => {
      const parsed = validateIpc(workspaceGridSetCellSchema, body, "POST /api/workspace-grid/set-cell");
      return runtime.setGridCell(parsed.cellIndex, parsed.workspaceId, windowId);
    },
    "/api/workspace-grid/swap-cells": (body, windowId) => {
      const parsed = validateIpc(workspaceGridSwapCellsSchema, body, "POST /api/workspace-grid/swap-cells");
      return runtime.swapGridCells(parsed.a, parsed.b, windowId);
    },
    // "Clear all" must stay scoped to the caller's profile — otherwise
    // a Clear from profile B's window would wipe attention alerts on
    // workspaces in profile A (and silence the bell on every other
    // open window). Slot-aware routing supplies the bound windowId,
    // and runtime.clearAllAttention resolves the profile from it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "/api/attention/clear-all": (_body, windowId) => (runtime as any).clearAllAttention(windowId),
    // Same reasoning as clear-all: clear-session deletes a workspace's
    // alert entry by sessionId — without scoping, a remote client on
    // profile B could clear alerts on a workspace in profile A by
    // submitting any sessionId. The runtime cross-checks the resolved
    // profile against the workspace's profileId and refuses mismatches.
    "/api/attention/clear-session": (body, windowId) =>
      runtime.clearAlertForSession(String(body?.sessionId || ""), {
        dismissed: body?.dismissed === true,
        expectedAlertId: typeof body?.expectedAlertId === "string" ? body.expectedAlertId : undefined,
        windowId,
      }),
    // Sync surfaces "user is currently looking at these tabs" and after
    // ATTENTION_MIN_DISPLAY_MS clears visible passive completions. Waiting
    // questions remain pending until meaningful input/source resolution.
    // Without scoping, profile B could mark profile A's
    // sessions visible and silently clear their bells.
    "/api/attention/sync": (body, windowId) =>
      runtime.syncAttentionContext({
        visibleSessionIds: Array.isArray(body?.visibleSessionIds) ? body.visibleSessionIds : [],
        windowFocused: body?.windowFocused !== false,
        windowId,
      }),
  };

  return { DETAIL_ROUTES, slotAwareRoute };
}
