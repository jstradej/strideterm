import { gitHubReviewHistorySchema } from "../shared/github-review-history.js";
import {
  gitHubActionsCatalogSchema,
  gitHubActionsJobLogSchema,
  gitHubActionsCommandSchema,
} from "../shared/github-actions-catalog.js";
import type { ipcMain } from "electron";
import { type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  openPrSchema,
  gitPayloadSchema,
  githubConnectionSchema,
  githubCommentSchema,
  githubCheckDetailSchema,
  githubReviewThreadResolutionSchema,
  gitHubCommentReactionSchema,
  githubFileViewedSchema,
  githubIssueSearchSchema,
  githubIssueStatusChangeSchema,
  githubIssueFilterOptionsSchema,
  githubIssueUpdateSchema,
  githubIssueCreateSchema,
  githubCliStatusSchema,
  githubIssueAddAttachmentsSchema,
  githubIssueAttachmentSchema,
  githubIssueLinkSchema,
  githubIssueUnlinkSchema,
  githubIssueStateChangeSchema,
  githubProjectBoardSchema,
  githubProjectFieldChangeSchema,
  githubProjectManageSchema,
  githubPullRequestLookupSchema,
  githubStackBasePreviewSchema,
  githubStackRegistrationRetrySchema,
  githubReviewSchema,
  githubAuditLogQuerySchema,
  githubAuditLogStatsSchema,
  githubQuickFixListReposSchema,
  githubQuickFixListBranchesSchema,
  githubQuickFixCreateSchema,
  rerunCheckSchema,
} from "./ipc-schemas.js";

export interface GitHubIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
}

export function registerGitHubIpc(ctx: GitHubIpcCtx): () => void {
  const { runtime, handle, getWindowIdByWebContentsId } = ctx;

  // --- GitHub ---
  handle("github:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:verify-connection" }, () =>
      runtime.verifyGitHubConnection(
        validateIpc(githubConnectionSchema, connection, "github:verify-connection"),
        windowId,
      ),
    );
  });
  handle("github:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:save-connection" }, () =>
      runtime.saveGitHubConnection(validateIpc(githubConnectionSchema, connection, "github:save-connection"), windowId),
    );
  });
  handle("github:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:delete-connection" }, () =>
      runtime.deleteGitHubConnection(connectionId, windowId),
    );
  });
  handle("github:refresh", async () =>
    withOperationPromise({ opId: "github:refresh" }, () => runtime.refreshGitHubState()),
  );
  handle("github:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "github:audit-log:query" }, () =>
      runtime.queryGitHubAuditLog(validateIpc(githubAuditLogQuerySchema, payload, "github:audit-log:query")),
    ),
  );
  handle("github:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "github:audit-log:stats" }, () =>
      runtime.getGitHubAuditStats(validateIpc(githubAuditLogStatsSchema, payload, "github:audit-log:stats")),
    ),
  );
  handle("github:pull-request:seen", async (_event, prKey) =>
    withOperationPromise({ opId: "github:pull-request:seen" }, () => runtime.markGitHubPullRequestSeen(prKey)),
  );
  handle("github:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:open" }, () =>
      runtime.openGitHubPullRequest(validateIpc(openPrSchema, payload, "github:pull-request:open"), windowId),
    );
  });
  handle("github:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:comment" }, () =>
      runtime.commentGitHubPullRequest(
        validateIpc(githubCommentSchema, payload, "github:pull-request:comment"),
        windowId,
      ),
    );
  });
  handle("github:pull-request:review", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:review" }, () =>
      runtime.submitGitHubPullRequestReview(
        validateIpc(githubReviewSchema, payload, "github:pull-request:review"),
        windowId,
      ),
    );
  });
  handle("github:actions-catalog", async (event, payload) =>
    runtime.getGitHubActionsCatalog(
      validateIpc(gitHubActionsCatalogSchema, payload, "github:actions-catalog"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("github:pull-request-search", async (event, payload) =>
    runtime.searchGitHubPullRequests(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:closed-pull-requests", async (event, payload) =>
    runtime.listGitHubClosedPullRequests(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-lookup", async (event, payload) =>
    runtime.lookupGitHubPullRequest(
      validateIpc(githubPullRequestLookupSchema, payload, "github:pull-request-lookup"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:pull-request-follow", async (event, payload) =>
    runtime.setGitHubPullRequestFollow(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:project-board", async (event, payload) =>
    runtime.getGitHubProjectBoard(
      validateIpc(githubProjectBoardSchema, payload, "github:project-board"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:project-field-change", async (event, payload) =>
    runtime.setGitHubProjectCardField(
      validateIpc(githubProjectFieldChangeSchema, payload, "github:project-field-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:project-manage", async (event, payload) =>
    runtime.manageGitHubProject(
      validateIpc(githubProjectManageSchema, payload, "github:project-manage"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-state-change", async (event, payload) =>
    runtime.updateGitHubIssue(
      validateIpc(githubIssueStateChangeSchema, payload, "github:issue-state-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-update", async (event, payload) =>
    runtime.updateGitHubIssue(
      validateIpc(githubIssueUpdateSchema, payload, "github:issue-update"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-status-change", async (event, payload) =>
    runtime.setGitHubIssueStatus(
      validateIpc(githubIssueStatusChangeSchema, payload, "github:issue-status-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-create", async (event, payload) =>
    runtime.createGitHubIssue(
      validateIpc(githubIssueCreateSchema, payload, "github:issue-create"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:cli-status", async (event, payload) =>
    runtime.getGitHubCliStatus(
      validateIpc(githubCliStatusSchema, payload, "github:cli-status"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-attachments-add", async (event, payload) =>
    runtime.addGitHubIssueAttachments(
      validateIpc(githubIssueAddAttachmentsSchema, payload, "github:issue-attachments-add"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-attachment", async (event, payload) =>
    runtime.getGitHubIssueAttachment(
      validateIpc(githubIssueAttachmentSchema, payload, "github:issue-attachment"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-link", async (event, payload) =>
    runtime.linkGitHubIssue(
      validateIpc(githubIssueLinkSchema, payload, "github:issue-link"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-unlink", async (event, payload) =>
    runtime.unlinkGitHubIssue(
      validateIpc(githubIssueUnlinkSchema, payload, "github:issue-unlink"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-search", async (event, payload) =>
    runtime.searchGitHubIssues(
      validateIpc(githubIssueSearchSchema, payload, "github:issue-search"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-filter-options", async (event, payload) =>
    runtime.githubIssueFilterOptions(
      validateIpc(githubIssueFilterOptionsSchema, payload, "github:issue-filter-options"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:file-viewed", async (event, payload) =>
    runtime.setGitHubFileViewed(
      validateIpc(githubFileViewedSchema, payload, "github:file-viewed"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:comment-reaction", async (event, payload) =>
    runtime.setGitHubCommentReaction(
      validateIpc(gitHubCommentReactionSchema, payload, "github:comment-reaction"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:review-thread-resolution", async (event, payload) =>
    runtime.setGitHubReviewThreadResolved(
      validateIpc(githubReviewThreadResolutionSchema, payload, "github:review-thread-resolution"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  const githubReadRequests = new Map<string, AbortController>();
  async function runGitHubReadWithCancellation<T>(
    event: Electron.IpcMainInvokeEvent,
    requestId: string | undefined,
    read: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!requestId) return read();
    const key = `${event.sender.id}:${requestId}`;
    if (githubReadRequests.has(key)) throw new Error("This GitHub request is already in progress.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    githubReadRequests.set(key, controller);
    event.sender.once("destroyed", abort);
    try {
      return await read(controller.signal);
    } finally {
      githubReadRequests.delete(key);
      event.sender.removeListener("destroyed", abort);
    }
  }

  handle("github:review-history", async (event, payload) => {
    const input = validateIpc(gitHubReviewHistorySchema, payload, "github:review-history");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubReviewHistory(input, windowId, signal),
    );
  });
  handle("github:check-detail", async (event, payload) => {
    const input = validateIpc(githubCheckDetailSchema, payload, "github:check-detail");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubCheckDetail(input, windowId, signal),
    );
  });
  handle("github:actions-command", async (event, payload) =>
    runtime.runGitHubActionsCommand(
      validateIpc(gitHubActionsCommandSchema, payload, "github:actions-command"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:actions-job-log", async (event, payload) => {
    const input = validateIpc(gitHubActionsJobLogSchema, payload, "github:actions-job-log");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubActionsJobLog(input, windowId, signal),
    );
  });
  handle("github:cancel-check-detail", async (event, requestId: unknown) => {
    if (typeof requestId === "string" && requestId.length === 36) {
      githubReadRequests.get(`${event.sender.id}:${requestId}`)?.abort();
    }
  });
  handle("github:rerun-check", async (event, prKey, checkItem) =>
    withOperationPromise({ opId: "github:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "github:rerun-check");
      return runtime.rerunGitHubCheck(
        validated.prKey,
        validated.checkItem,
        getWindowIdByWebContentsId?.(event.sender.id),
      );
    }),
  );
  handle("github:workspace-pull-request", async (event, payload) =>
    runtime.changeGitHubWorkspacePullRequest(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-template", async (event, payload) =>
    runtime.githubGetPullRequestTemplate(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-labels", async (event, payload) =>
    runtime.githubUpdatePullRequestLabels(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-assignees", async (event, payload) =>
    runtime.githubUpdatePullRequestAssignees(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-request-reviewer", async (event, payload) =>
    runtime.githubRequestPullRequestReviewer(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:list-remote-branches", async (_event, payload) =>
    withOperationPromise({ opId: "github:list-remote-branches" }, () =>
      runtime.githubListRemoteBranches(
        validateIpc(gitPayloadSchema, payload, "github:list-remote-branches"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:retry-stack-registration", async (event, payload) =>
    withOperationPromise({ opId: "github:retry-stack-registration" }, () =>
      runtime.retryGitHubStackRegistration(
        validateIpc(githubStackRegistrationRetrySchema, payload, "github:retry-stack-registration"),
        getWindowIdByWebContentsId?.(event.sender.id),
      ),
    ),
  );
  handle("github:preview-stack-base", async (event, payload) =>
    withOperationPromise({ opId: "github:preview-stack-base" }, () =>
      runtime.previewGitHubStackBase(
        validateIpc(githubStackBasePreviewSchema, payload, "github:preview-stack-base"),
        getWindowIdByWebContentsId?.(event.sender.id),
      ),
    ),
  );
  handle("github:create-pull-request", async (_event, payload) =>
    withOperationPromise({ opId: "github:create-pull-request" }, () =>
      runtime.githubCreatePullRequest(
        validateIpc(gitPayloadSchema, payload, "github:create-pull-request"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:quickfix:list-repos", async (_event, payload) =>
    withOperationPromise({ opId: "github:quickfix:list-repos" }, () =>
      runtime.githubQuickFixListRepos(
        validateIpc(githubQuickFixListReposSchema, payload, "github:quickfix:list-repos"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:quickfix:list-branches", async (_event, payload) =>
    withOperationPromise({ opId: "github:quickfix:list-branches" }, () =>
      runtime.githubQuickFixListBranches(
        validateIpc(githubQuickFixListBranchesSchema, payload, "github:quickfix:list-branches"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:quickfix:create" }, () =>
      runtime.githubQuickFixCreate(
        validateIpc(githubQuickFixCreateSchema, payload, "github:quickfix:create"),
        windowId,
      ),
    );
  });

  return () => {
    for (const controller of githubReadRequests.values()) controller.abort();
    githubReadRequests.clear();
  };
}
