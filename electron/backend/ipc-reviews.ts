import { giteaConnectionSchema, giteaRequestSchema } from "../shared/gitea-requests.js";
import { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
import type { ipcMain } from "electron";
import { type Runtime } from "./ipc-support.js";
import {
  startPullRequestReviewSchema,
  TRUST_REVIEW_FOLDER_CHANNEL,
  trustReviewFolderSchema,
} from "../shared/pull-request-review.js";
import { START_PIPELINE_AGENT_CHANNEL, startPipelineAgentSchema } from "../shared/pipeline-agent.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  startReviewAgentPreparationSchema,
  reviewAgentPreparationStopSchema,
  azureConnectionSchema,
  azureClosedPrCleanupSchema,
  azureCommentSchema,
  azureVoteSchema,
  azureThreadStatusSchema,
  openPrSchema,
  reviewBridgeDraftSchema,
  reviewBridgeDraftCommentSchema,
  reviewBridgeQueueSchema,
  reviewBridgeDeleteDraftSchema,
  reviewBridgeDeleteCommentSchema,
  reviewBridgeReplyWithChangesSchema,
  reviewBridgeSyncSchema,
  gitHubInlineReviewSyncSchema,
  prepareReviewPrActionSchema,
  reviewPrActionConfirmSchema,
  agentPromptSaveSchema,
  agentPromptDeleteSchema,
  gitPayloadSchema,
  azurePipelinePayloadSchema,
  quickFixListProjectsSchema,
  quickFixListRepositoriesSchema,
  quickFixListBranchesSchema,
  quickFixCreateSchema,
  azureAuditLogQuerySchema,
  azureAuditLogStatsSchema,
  gitlabConnectionSchema,
  gitlabCommentSchema,
  gitlabThreadStatusSchema,
  gitlabReviewDecisionSchema,
  gitlabJobLogSchema,
  gitlabOpenByReferenceSchema,
  gitlabMergeRequestFollowSchema,
  gitlabMergeRequestLookupSchema,
  gitlabMergeRequestSearchSchema,
  gitlabAuditLogQuerySchema,
  gitlabAuditLogStatsSchema,
  gitlabQuickFixListReposSchema,
  gitLabProjectPipelinesListSchema,
  gitLabProjectPipelineProjectsSchema,
  gitLabProjectPipelineSchema,
  gitLabProjectPipelineRefsSchema,
  gitLabProjectJobLogSchema,
  gitLabRunProjectPipelineSchema,
  gitLabProjectPipelineActionSchema,
  gitLabIssueProjectsSchema,
  gitLabIssueAssigneesSchema,
  gitLabIssueSearchSchema,
  gitLabIssueRefSchema,
  gitLabIssueCreateSchema,
  gitLabIssueUpdateSchema,
  gitLabIssueCommentSchema,
  gitLabIssueStatusSchema,
  gitLabIssueAttachmentUploadSchema,
  gitLabIssueWorkspaceLinkSchema,
  gitLabIssueWorkspaceUnlinkSchema,
  gitlabQuickFixListBranchesSchema,
  gitlabQuickFixCreateSchema,
  gitlabIdSchema,
  rerunCheckSchema,
} from "./ipc-schemas.js";

export interface ReviewIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
  registerSshOwnerWindowClose: (event: Electron.IpcMainInvokeEvent, windowId: string) => void;
}

export function registerReviewIpc(ctx: ReviewIpcCtx): void {
  const { runtime, handle, getWindowIdByWebContentsId, registerSshOwnerWindowClose } = ctx;

  handle("azure:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:verify-connection" }, () =>
      runtime.verifyAzureConnection(
        validateIpc(azureConnectionSchema, connection, "azure:verify-connection"),
        windowId,
      ),
    );
  });
  handle("azure:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:save-connection" }, () =>
      runtime.saveAzureConnection(validateIpc(azureConnectionSchema, connection, "azure:save-connection"), windowId),
    );
  });
  handle("azure:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:delete-connection" }, () =>
      runtime.deleteAzureConnection(connectionId, windowId),
    );
  });
  handle("azure:refresh", async () =>
    withOperationPromise({ opId: "azure:refresh" }, () => runtime.refreshAzureState()),
  );
  handle("azure:workspace:cleanup-closed-prs", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const validated = validateIpc(azureClosedPrCleanupSchema, payload, "azure:workspace:cleanup-closed-prs");
    return withOperationPromise(
      { workspaceId: validated.parentWorkspaceId, opId: "azure:workspace:cleanup-closed-prs" },
      () => runtime.cleanupAzureClosedPullRequests(validated.parentWorkspaceId, windowId),
    );
  });
  handle("azure:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "azure:audit-log:query" }, () =>
      runtime.queryAzureAuditLog(validateIpc(azureAuditLogQuerySchema, payload, "azure:audit-log:query")),
    ),
  );
  handle("azure:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "azure:audit-log:stats" }, () =>
      runtime.getAzureAuditStats(validateIpc(azureAuditLogStatsSchema, payload, "azure:audit-log:stats")),
    ),
  );
  handle("azure:pull-request:seen", async (_event, prKey) =>
    withOperationPromise({ opId: "azure:pull-request:seen" }, () => runtime.markAzurePullRequestSeen(prKey)),
  );
  handle("azure:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:open" }, () =>
      runtime.openAzurePullRequest(validateIpc(openPrSchema, payload, "azure:pull-request:open"), windowId),
    );
  });
  // The five review MUTATIONS below pass the window slot id, exactly like
  // `azure:pull-request:open` and the recovery route already do. Dropping
  // `event` here left `resolveReviewWorkTarget` asking
  // `getViewerActiveWorkspaceId(undefined)`, which falls back to the LEGACY
  // global `activeWorkspaceId` — so in a multi-window / multi-profile session
  // the provider-root stamp could land on another window's workspace, or not
  // happen at all, and `assertPrInViewerProfile` had no caller profile to
  // refuse a foreign PR with (V6 review, §"P1 — desktop Azure/GitHub mutation
  // ztrácí viewer/window kontext").
  handle("azure:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:comment" }, () =>
      runtime.commentAzurePullRequest(validateIpc(azureCommentSchema, payload, "azure:pull-request:comment"), windowId),
    );
  });
  handle("azure:pull-request:thread-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:thread-status" }, () =>
      runtime.updateAzureThreadStatus(
        validateIpc(azureThreadStatusSchema, payload, "azure:pull-request:thread-status"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft-comment:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft-comment:create" }, () =>
      runtime.createReviewBridgeDraftComment(
        validateIpc(reviewBridgeDraftCommentSchema, payload, "review-bridge:draft-comment:create"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:save", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:save" }, () =>
      runtime.saveReviewBridgeDraft(
        validateIpc(reviewBridgeDraftSchema, payload, "review-bridge:draft:save"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:queue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:queue" }, () =>
      runtime.queueReviewBridgeDraft(
        validateIpc(reviewBridgeQueueSchema, payload, "review-bridge:draft:queue"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:delete", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:delete" }, () =>
      runtime.deleteReviewBridgeDraft(
        validateIpc(reviewBridgeDeleteDraftSchema, payload, "review-bridge:draft:delete"),
        windowId,
      ),
    );
  });
  handle("review-bridge:comment:delete", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:comment:delete" }, () =>
      runtime.deleteReviewBridgeComment(
        validateIpc(reviewBridgeDeleteCommentSchema, payload, "review-bridge:comment:delete"),
        windowId,
      ),
    );
  });
  handle("review-bridge:comment:reply-with-changes", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:comment:reply-with-changes" }, () =>
      runtime.replyWithCodeChanges(
        validateIpc(reviewBridgeReplyWithChangesSchema, payload, "review-bridge:comment:reply-with-changes"),
        windowId,
      ),
    );
  });
  handle("review-bridge:agent-prompt:save", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:save" }, () =>
      runtime.saveAgentPrompt(validateIpc(agentPromptSaveSchema, payload, "review-bridge:agent-prompt:save")),
    ),
  );
  handle("review-bridge:agent-prompt:delete", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:delete" }, () =>
      runtime.deleteAgentPrompt(validateIpc(agentPromptDeleteSchema, payload, "review-bridge:agent-prompt:delete")),
    ),
  );
  handle("review-bridge:agent-prompt:reset", async () =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:reset" }, () => runtime.resetAgentPrompts()),
  );
  handle("review-bridge:pull-request:sync", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:pull-request:sync" }, () =>
      runtime.syncReviewBridgePullRequest(
        validateIpc(reviewBridgeSyncSchema, payload, "review-bridge:pull-request:sync"),
      ),
    ),
  );

  handle("review-bridge:github-inline-review:sync", async (event, payload) =>
    withOperationPromise({ opId: "review-bridge:github-inline-review:sync" }, () =>
      runtime.syncGitHubInlineReview(
        validateIpc(gitHubInlineReviewSyncSchema, payload, "review-bridge:github-inline-review:sync"),
        getWindowIdByWebContentsId?.(event.sender.id) ?? "",
      ),
    ),
  );
  handle("azure:pull-request:vote", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:vote" }, () =>
      runtime.voteAzurePullRequest(validateIpc(azureVoteSchema, payload, "azure:pull-request:vote"), windowId),
    );
  });
  handle("review-pr-action:prepare", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-pr-action:prepare" }, () =>
      runtime.prepareReviewPrAction(
        validateIpc(prepareReviewPrActionSchema, payload, "review-pr-action:prepare"),
        windowId,
      ),
    );
  });
  handle("review-pr-action:confirm", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-pr-action:confirm" }, () =>
      runtime.confirmReviewPrAction(
        validateIpc(reviewPrActionConfirmSchema, payload, "review-pr-action:confirm"),
        windowId,
      ),
    );
  });
  handle("review:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review:start" }, () =>
      runtime.startPullRequestReview(validateIpc(startPullRequestReviewSchema, payload, "review:start"), windowId),
    );
  });
  handle(TRUST_REVIEW_FOLDER_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.trustReviewFolder(
      validateIpc(trustReviewFolderSchema, payload, TRUST_REVIEW_FOLDER_CHANNEL),
      windowId || undefined,
    );
  });
  handle("review:agent-prepare", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "review:agent-prepare" }, () =>
      runtime.startReviewAgentPreparation(
        validateIpc(startReviewAgentPreparationSchema, payload, "review:agent-prepare"),
        windowId,
      ),
    );
  });
  handle("review:agent-prepare:stop", async (event, payload) => {
    const ownerWindowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    if (!ownerWindowId) throw new Error("Review setup client is unavailable.");
    return runtime.stopReviewAgentPreparation(
      validateIpc(reviewAgentPreparationStopSchema, payload, "review:agent-prepare:stop"),
      ownerWindowId,
    );
  });
  handle("azure:create-pull-request", async (_event, payload) =>
    withOperationPromise({ opId: "azure:create-pull-request" }, () =>
      runtime.azureCreatePullRequest(validateIpc(gitPayloadSchema, payload, "azure:create-pull-request")),
    ),
  );
  handle("azure:list-remote-branches", async (_event, payload) =>
    withOperationPromise({ opId: "azure:list-remote-branches" }, () =>
      runtime.azureListRemoteBranches(validateIpc(gitPayloadSchema, payload, "azure:list-remote-branches")),
    ),
  );
  handle("azure:quickfix:list-projects", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-projects" }, () =>
      runtime.azureQuickFixListProjects(
        validateIpc(quickFixListProjectsSchema, payload, "azure:quickfix:list-projects"),
      ),
    ),
  );
  handle("azure:quickfix:list-repositories", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-repositories" }, () =>
      runtime.azureQuickFixListRepositories(
        validateIpc(quickFixListRepositoriesSchema, payload, "azure:quickfix:list-repositories"),
      ),
    ),
  );
  handle("azure:quickfix:list-branches", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-branches" }, () =>
      runtime.azureQuickFixListBranches(
        validateIpc(quickFixListBranchesSchema, payload, "azure:quickfix:list-branches"),
      ),
    ),
  );
  handle("azure:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:quickfix:create" }, () =>
      runtime.azureQuickFixCreate(validateIpc(quickFixCreateSchema, payload, "azure:quickfix:create"), windowId),
    );
  });
  handle("azure:rerun-check", async (_event, prKey, checkItem) =>
    withOperationPromise({ opId: "azure:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "azure:rerun-check");
      return runtime.rerunAzureCheck(validated.prKey, validated.checkItem);
    }),
  );
  handle("azure:pipelines:list", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:list" }, () =>
      runtime.listAzurePipelines(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:list")),
    ),
  );
  handle("azure:pipelines:runs", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:runs" }, () =>
      runtime.listAzurePipelineRuns(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:runs")),
    ),
  );
  handle("azure:pipelines:run-seed", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-seed" }, () =>
      runtime.getAzurePipelineRunSeed(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-seed")),
    ),
  );
  handle("azure:pipelines:run-parameters", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-parameters" }, () =>
      runtime.getAzurePipelineRunParameters(
        validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-parameters"),
      ),
    ),
  );
  handle("azure:pipelines:refs", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:refs" }, () =>
      runtime.getAzurePipelineRefs(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:refs")),
    ),
  );
  handle("azure:pipelines:commits", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:commits" }, () =>
      runtime.getAzurePipelineCommits(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:commits")),
    ),
  );
  handle("azure:pipelines:run", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run" }, () =>
      runtime.runAzurePipeline(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run")),
    ),
  );
  handle("azure:pipelines:run-status", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-status" }, () =>
      runtime.getAzurePipelineRunStatus(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-status")),
    ),
  );
  handle("azure:pipelines:cancel", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:cancel" }, () =>
      runtime.cancelAzureBuild(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:cancel")),
    ),
  );
  handle("azure:pipelines:build-log", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:build-log" }, () =>
      runtime.getAzureBuildLog(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:build-log")),
    ),
  );
  handle("azure:pipelines:run-detail", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-detail" }, () =>
      runtime.getAzurePipelineRunDetail(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-detail")),
    ),
  );
  handle(START_PIPELINE_AGENT_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: START_PIPELINE_AGENT_CHANNEL }, () =>
      runtime.startPipelineAgent(
        validateIpc(startPipelineAgentSchema, payload, START_PIPELINE_AGENT_CHANNEL),
        windowId,
      ),
    );
  });
  handle("gitlab:review-history", async (event, payload) => {
    const input = validateIpc(gitLabReviewHistorySchema, payload, "gitlab:review-history");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runtime.getGitLabReviewHistory(input, windowId);
  });

  handle("gitea:verify-connection", (event, input) =>
    runtime.verifyGiteaConnection(
      validateIpc(giteaConnectionSchema, input, "gitea:verify-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:save-connection", (event, input) =>
    runtime.saveGiteaConnection(
      validateIpc(giteaConnectionSchema, input, "gitea:save-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:delete-connection", (event, id) =>
    runtime.deleteGiteaConnection(
      validateIpc(gitlabIdSchema, id, "gitea:delete-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:request", (event, input) =>
    runtime.giteaRequest(
      validateIpc(giteaRequestSchema, input, "gitea:request"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );

  // --- GitLab ---
  handle("gitlab:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:verify-connection" }, () =>
      runtime.verifyGitLabConnection(
        validateIpc(gitlabConnectionSchema, connection, "gitlab:verify-connection"),
        windowId,
      ),
    );
  });
  handle("gitlab:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:save-connection" }, () =>
      runtime.saveGitLabConnection(validateIpc(gitlabConnectionSchema, connection, "gitlab:save-connection"), windowId),
    );
  });
  handle("gitlab:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:delete-connection" }, () =>
      runtime.deleteGitLabConnection(validateIpc(gitlabIdSchema, connectionId, "gitlab:delete-connection"), windowId),
    );
  });
  handle("gitlab:refresh", async () =>
    withOperationPromise({ opId: "gitlab:refresh" }, () => runtime.refreshGitLabState()),
  );
  handle("gitlab:audit-log:query", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:audit-log:query" }, () =>
      runtime.queryGitLabAuditLog(validateIpc(gitlabAuditLogQuerySchema, payload, "gitlab:audit-log:query"), windowId),
    );
  });
  handle("gitlab:audit-log:stats", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:audit-log:stats" }, () =>
      runtime.getGitLabAuditStats(validateIpc(gitlabAuditLogStatsSchema, payload, "gitlab:audit-log:stats"), windowId),
    );
  });
  handle("gitlab:pull-request:seen", async (event, prKey) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:seen" }, () =>
      runtime.markGitLabPullRequestSeen(validateIpc(gitlabIdSchema, prKey, "gitlab:pull-request:seen"), windowId),
    );
  });
  handle("gitlab:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:open" }, () =>
      runtime.openGitLabPullRequest(validateIpc(openPrSchema, payload, "gitlab:pull-request:open"), windowId),
    );
  });
  handle("gitlab:pull-request:open-by-reference", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:open-by-reference" }, () =>
      runtime.openGitLabPullRequestByReference(
        validateIpc(gitlabOpenByReferenceSchema, payload, "gitlab:pull-request:open-by-reference"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:follow", async (event, payload) =>
    runtime.setGitLabMergeRequestFollow(
      validateIpc(gitlabMergeRequestFollowSchema, payload, "gitlab:pull-request:follow"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:search", async (event, payload) =>
    runtime.searchGitLabMergeRequests(
      validateIpc(gitlabMergeRequestSearchSchema, payload, "gitlab:pull-request:search"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:lookup", async (event, payload) =>
    runtime.lookupGitLabMergeRequest(
      validateIpc(gitlabMergeRequestLookupSchema, payload, "gitlab:pull-request:lookup"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:comment" }, () =>
      runtime.commentGitLabPullRequest(
        validateIpc(gitlabCommentSchema, payload, "gitlab:pull-request:comment"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:thread-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:thread-status" }, () =>
      runtime.updateGitLabThreadStatus(
        validateIpc(gitlabThreadStatusSchema, payload, "gitlab:pull-request:thread-status"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:review-decision", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:review-decision" }, () =>
      runtime.setGitLabReviewDecision(
        validateIpc(gitlabReviewDecisionSchema, payload, "gitlab:pull-request:review-decision"),
        windowId,
      ),
    );
  });
  handle("gitlab:rerun-check", async (event, prKey, checkItem) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "gitlab:rerun-check");
      return runtime.rerunGitLabCheck(validated.prKey, validated.checkItem, windowId);
    });
  });
  handle("gitlab:cancel-check", async (event, prKey, checkItem) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:cancel-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "gitlab:cancel-check");
      return runtime.cancelGitLabCheck(validated.prKey, validated.checkItem, windowId);
    });
  });
  handle("gitlab:job-log", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:job-log" }, () =>
      runtime.readGitLabJobLog(validateIpc(gitlabJobLogSchema, payload, "gitlab:job-log"), windowId),
    );
  });
  handle("gitlab:project-pipelines:list", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:list" }, () =>
      runtime.listGitLabProjectPipelines(
        validateIpc(gitLabProjectPipelinesListSchema, payload, "gitlab:project-pipelines:list"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:projects", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:projects" }, () =>
      runtime.listGitLabProjectPipelineProjects(
        validateIpc(gitLabProjectPipelineProjectsSchema, payload, "gitlab:project-pipelines:projects"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:detail", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:detail" }, () =>
      runtime.getGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineSchema, payload, "gitlab:project-pipelines:detail"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:refs", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:refs" }, () =>
      runtime.listGitLabProjectPipelineRefs(
        validateIpc(gitLabProjectPipelineRefsSchema, payload, "gitlab:project-pipelines:refs"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:job-log", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:job-log" }, () =>
      runtime.readGitLabProjectJobLog(
        validateIpc(gitLabProjectJobLogSchema, payload, "gitlab:project-pipelines:job-log"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:run", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:run" }, () =>
      runtime.runGitLabProjectPipeline(
        validateIpc(gitLabRunProjectPipelineSchema, payload, "gitlab:project-pipelines:run"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:retry", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:retry" }, () =>
      runtime.retryGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, payload, "gitlab:project-pipelines:retry"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:cancel", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:cancel" }, () =>
      runtime.cancelGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, payload, "gitlab:project-pipelines:cancel"),
        windowId,
      ),
    );
  });
  handle("gitlab:list-issue-projects", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listGitLabIssueProjects(
      validateIpc(gitLabIssueProjectsSchema, payload, "gitlab:list-issue-projects"),
      windowId,
    );
  });
  handle("gitlab:list-issue-assignees", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listGitLabIssueAssignees(
      validateIpc(gitLabIssueAssigneesSchema, payload, "gitlab:list-issue-assignees"),
      windowId,
    );
  });
  handle("gitlab:search-issues", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.searchGitLabIssues(validateIpc(gitLabIssueSearchSchema, payload, "gitlab:search-issues"), windowId);
  });
  handle("gitlab:get-issue-detail", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.getGitLabIssueDetail(
      validateIpc(gitLabIssueRefSchema, payload, "gitlab:get-issue-detail"),
      windowId,
    );
  });
  handle("gitlab:create-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.createGitLabIssue(validateIpc(gitLabIssueCreateSchema, payload, "gitlab:create-issue"), windowId);
  });
  handle("gitlab:update-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.updateGitLabIssue(validateIpc(gitLabIssueUpdateSchema, payload, "gitlab:update-issue"), windowId);
  });
  handle("gitlab:comment-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.commentGitLabIssue(validateIpc(gitLabIssueCommentSchema, payload, "gitlab:comment-issue"), windowId);
  });
  handle("gitlab:upload-issue-attachment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.uploadGitLabIssueAttachment(
      validateIpc(gitLabIssueAttachmentUploadSchema, payload, "gitlab:upload-issue-attachment"),
      windowId,
    );
  });
  handle("gitlab:set-issue-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setGitLabIssueStatus(
      validateIpc(gitLabIssueStatusSchema, payload, "gitlab:set-issue-status"),
      windowId,
    );
  });
  handle("gitlab:issue-link-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.linkGitLabIssueToWorkspace(
      validateIpc(gitLabIssueWorkspaceLinkSchema, payload, "gitlab:issue-link-workspace"),
      windowId,
    );
  });
  handle("gitlab:issue-unlink-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.unlinkGitLabIssueFromWorkspace(
      validateIpc(gitLabIssueWorkspaceUnlinkSchema, payload, "gitlab:issue-unlink-workspace"),
      windowId,
    );
  });
  handle("gitlab:list-remote-branches", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:list-remote-branches" }, () =>
      runtime.gitlabListRemoteBranches(validateIpc(gitPayloadSchema, payload, "gitlab:list-remote-branches"), windowId),
    );
  });
  handle("gitlab:create-pull-request", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:create-pull-request" }, () =>
      runtime.gitlabCreatePullRequest(validateIpc(gitPayloadSchema, payload, "gitlab:create-pull-request"), windowId),
    );
  });
  handle("gitlab:quickfix:list-repos", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:list-repos" }, () =>
      runtime.gitlabQuickFixListRepos(
        validateIpc(gitlabQuickFixListReposSchema, payload, "gitlab:quickfix:list-repos"),
        windowId,
      ),
    );
  });
  handle("gitlab:quickfix:list-branches", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:list-branches" }, () =>
      runtime.gitlabQuickFixListBranches(
        validateIpc(gitlabQuickFixListBranchesSchema, payload, "gitlab:quickfix:list-branches"),
        windowId,
      ),
    );
  });
  handle("gitlab:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:create" }, () =>
      runtime.gitlabQuickFixCreate(
        validateIpc(gitlabQuickFixCreateSchema, payload, "gitlab:quickfix:create"),
        windowId,
      ),
    );
  });
}
