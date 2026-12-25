import { z } from "zod";
import { githubCommitShaSchema } from "../shared/github-review-history.js";
import {
  reviewGitConfirmationSchema,
  reviewGitOperationKindSchema,
  reviewGitReviewInputSchema,
} from "../shared/review-git-events.js";
import { reviewPrActionSchema, reviewPrActionOptionsSchema } from "../shared/review-pr-actions.js";
import { nonEmptyString } from "./ipc-schemas-primitives.js";
import { gitLabDraftAnchorSchema } from "./ipc-schemas-gitlab.js";

export const azureConnectionSchema = z
  .object({
    organization: z.string().optional(),
    project: z.string().optional(),
    pat: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveAzureConnection. */
    profileId: z.string().optional(),
  })
  .passthrough();
export type AzureConnectionPayload = z.infer<typeof azureConnectionSchema>;

export const azureCommentSchema = z.object({
  prKey: nonEmptyString,
  content: z.string(),
  threadId: z.number().nullable().optional(),
  parentCommentId: z.number().optional(),
});
export type AzureComment = z.infer<typeof azureCommentSchema>;

export const azureVoteSchema = z.object({
  prKey: nonEmptyString,
  vote: z.number(),
});
export type AzureVote = z.infer<typeof azureVoteSchema>;

export const azureThreadStatusSchema = z.object({
  prKey: nonEmptyString,
  threadId: z.number(),
  status: z.enum(["active", "fixed", "closed", "wontFix", "pending", "byDesign"]),
});
export type AzureThreadStatus = z.infer<typeof azureThreadStatusSchema>;

export const openPrSchema = z.object({
  prKey: nonEmptyString,
  workspaceId: z.string().optional(),
  expectedNodeId: z.string().min(1).max(500).optional(),
  expectedRestId: z.number().int().positive().optional(),
  /** Ask for a managed review checkout instead of attaching the PR to the
   *  author's workspace that happens to sit on its source branch. */
  forceReview: z.boolean().optional(),
});
export type OpenPr = z.infer<typeof openPrSchema>;

export const reviewBridgeDraftSchema = z
  .object({
    prKey: nonEmptyString,
  })
  .passthrough();
export type ReviewBridgeDraft = z.infer<typeof reviewBridgeDraftSchema>;

const reviewBridgeGitHubDiffIdentitySchema = z
  .object({
    accountId: nonEmptyString,
    profileId: nonEmptyString,
    repositoryId: nonEmptyString,
    apiOrigin: nonEmptyString,
  })
  .strict();

export const reviewBridgeReanchorSchema = z
  .object({
    prKey: nonEmptyString,
    reanchor: z
      .object({
        commentKey: nonEmptyString,
        draftId: nonEmptyString,
        draftUpdatedAt: nonEmptyString,
        filePath: nonEmptyString,
        lineNumber: z.number().int().positive(),
        startLine: z.number().int().positive().optional(),
        lineSide: z.enum(["old", "new"]),
        revision: z
          .object({
            headSha: nonEmptyString.max(128),
            baseSha: nonEmptyString.max(128),
            ...reviewBridgeGitHubDiffIdentitySchema.shape,
            mergeBaseSha: githubCommitShaSchema.optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type ReviewBridgeReanchor = z.infer<typeof reviewBridgeReanchorSchema>;

// Turns an inline draft GitHub cannot anchor into a PR conversation draft.
export const reviewBridgePostAsGeneralSchema = z
  .object({
    prKey: nonEmptyString,
    postAsGeneral: z
      .object({
        commentKey: nonEmptyString,
        draftId: nonEmptyString,
        draftUpdatedAt: nonEmptyString,
      })
      .strict(),
  })
  .strict();
export type ReviewBridgePostAsGeneral = z.infer<typeof reviewBridgePostAsGeneralSchema>;

const newReviewBridgeDraftCommentSchema = z.object({
  reanchor: z.never().optional(),
  postAsGeneral: z.never().optional(),
  prKey: nonEmptyString,
  body: z.string().min(1),
  title: z.string().optional(),
  filePath: z.string().optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  startLine: z.number().int().positive().optional(),
  lineSide: z.enum(["old", "new"]).optional(),
  priority: z.string().optional(),
  authorAgent: z.string().optional(),
  /** A number for Azure DevOps / GitHub threads, GitLab's opaque string discussion id for a reply draft. */
  threadId: z
    .union([z.number().int(), z.string().trim().min(1).max(200)])
    .nullable()
    .optional(),
  /**
   * GitLab inline anchor (`GitLabDraftAnchor` v2). The backend re-resolves it against the newest diff version and
   * fills the SHAs itself, so only the location fields are read; a client-supplied SHA is ignored.
   */
  anchor: gitLabDraftAnchorSchema.optional(),
  expectedGitLabDiffRefs: z
    .object({ baseSha: nonEmptyString.max(100), startSha: nonEmptyString.max(100), headSha: nonEmptyString.max(100) })
    .strict()
    .optional(),
  autoQueue: z.boolean().optional(),
  expectedGitHubIdentity: reviewBridgeGitHubDiffIdentitySchema.optional(),
  expectedGitHubMergeBaseSha: githubCommitShaSchema.optional(),
  expectedGitHubRevision: z
    .object({ headSha: nonEmptyString.max(128), baseSha: nonEmptyString.max(128) })
    .strict()
    .optional(),
});
export const reviewBridgeDraftCommentSchema = z.union([
  reviewBridgeReanchorSchema,
  reviewBridgePostAsGeneralSchema,
  newReviewBridgeDraftCommentSchema,
]);
export type ReviewBridgeDraftComment = z.infer<typeof reviewBridgeDraftCommentSchema>;

export const reviewBridgeQueueSchema = z
  .object({
    prKey: nonEmptyString,
    draftId: nonEmptyString.optional(),
    commentKey: nonEmptyString.optional(),
    confirmedUncertainAt: nonEmptyString.optional(),
  })
  .refine(({ draftId, commentKey }) => Boolean(draftId) !== Boolean(commentKey), {
    message: "Provide exactly one of draftId or commentKey.",
  });
export type ReviewBridgeQueue = z.infer<typeof reviewBridgeQueueSchema>;

export const reviewBridgeDeleteDraftSchema = z.object({
  prKey: nonEmptyString,
  draftId: nonEmptyString,
});
export type ReviewBridgeDeleteDraft = z.infer<typeof reviewBridgeDeleteDraftSchema>;

export const reviewBridgeDeleteCommentSchema = z.object({
  prKey: nonEmptyString,
  commentKey: nonEmptyString,
});
export type ReviewBridgeDeleteComment = z.infer<typeof reviewBridgeDeleteCommentSchema>;

export const reviewBridgeReplyWithChangesSchema = z
  .object({
    prKey: nonEmptyString,
  })
  .passthrough();
export type ReviewBridgeReplyWithChanges = z.infer<typeof reviewBridgeReplyWithChangesSchema>;

export const reviewBridgeSyncSchema = z.object({
  prKey: nonEmptyString,
});
export type ReviewBridgeSync = z.infer<typeof reviewBridgeSyncSchema>;

export const reviewGitStartSchema = z
  .object({
    kind: reviewGitOperationKindSchema,
    workspaceId: nonEmptyString,
    idempotencyKey: z.string().trim().min(8).max(100).optional(),
    confirmation: reviewGitConfirmationSchema.optional(),
    review: reviewGitReviewInputSchema.optional(),
  })
  .strict();
export type ReviewGitStart = z.infer<typeof reviewGitStartSchema>;

export const prepareReviewPrActionSchema = z
  .object({
    workspaceId: nonEmptyString,
    prKey: nonEmptyString,
    action: reviewPrActionSchema.optional(),
    options: reviewPrActionOptionsSchema.optional(),
  })
  .strict();
export type PrepareReviewPrAction = z.infer<typeof prepareReviewPrActionSchema>;

export const reviewPrActionConfirmSchema = z
  .object({
    proposalId: nonEmptyString,
    approved: z.boolean(),
    includeReviewReceipt: z.literal(true).optional(),
    reviewReceiptRequestId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => !value.reviewReceiptRequestId || (value.approved && value.includeReviewReceipt),
    "A receipt request ID requires an approved action with a receipt.",
  );
export type ReviewPrActionConfirm = z.infer<typeof reviewPrActionConfirmSchema>;

export const reviewPrActionProposalRequestSchema = z
  .object({
    action: reviewPrActionSchema,
    options: reviewPrActionOptionsSchema.default({}),
  })
  .strict();
export type ReviewPrActionProposalRequest = z.infer<typeof reviewPrActionProposalRequestSchema>;

export const agentPromptSaveSchema = z.object({}).passthrough();
export type AgentPromptSave = z.infer<typeof agentPromptSaveSchema>;

export const agentPromptDeleteSchema = z.object({
  promptId: nonEmptyString,
});
export type AgentPromptDelete = z.infer<typeof agentPromptDeleteSchema>;

// Permissive payload for the Azure DevOps Pipelines tab IPC calls. Only the
// connection is required; projectName / pipelineId / runId / branch /
// parameters / variables ride along via passthrough.
export const azurePipelinePayloadSchema = z
  .object({
    connectionId: nonEmptyString,
  })
  .passthrough();
export type AzurePipelinePayload = z.infer<typeof azurePipelinePayloadSchema>;

export const startReviewAgentPreparationSchema = z.discriminatedUnion("provider", [
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("gitea"),
      connectionId: nonEmptyString,
      repository: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("azure-devops"),
      connectionId: nonEmptyString,
      projectName: nonEmptyString,
      repositoryId: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("github"),
      connectionId: nonEmptyString,
      owner: nonEmptyString,
      repo: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("gitlab"),
      connectionId: nonEmptyString,
      /** Numeric GitLab project id (the one inside the prKey). */
      projectId: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
]);
export type StartReviewAgentPreparation = z.infer<typeof startReviewAgentPreparationSchema>;
export const reviewAgentPreparationStopSchema = z
  .object({ operationId: nonEmptyString.optional(), sessionId: nonEmptyString.optional() })
  .strict()
  .refine(
    (value) => Boolean(value.operationId) !== Boolean(value.sessionId),
    "Provide exactly one session or operation id",
  );

export const azureAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  category: z.string().optional(),
  connectionId: z.string().optional(),
  success: z.boolean().optional(),
  operation: z.string().optional(),
  userInitiated: z.boolean().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type AzureAuditLogQuery = z.infer<typeof azureAuditLogQuerySchema>;

export const azureAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type AzureAuditLogStats = z.infer<typeof azureAuditLogStatsSchema>;
