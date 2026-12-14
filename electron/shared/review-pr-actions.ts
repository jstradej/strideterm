import { z } from "zod";
import { REVIEW_PROVIDER_IDS } from "./review-providers.js";

export const reviewPrProviderSchema = z.enum(REVIEW_PROVIDER_IDS);
export const reviewPrActionSchema = z.enum([
  "approve",
  "request_review",
  "rerequest_review",
  "complete",
  "enable_auto_complete",
  "disable_auto_complete",
  "merge",
  "enqueue_merge",
  "enable_auto_merge",
  "disable_auto_merge",
  "set_draft",
  "set_ready",
  "abandon",
  "reactivate",
  "close",
  "reopen",
]);
export const reviewPrMergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
export const reviewPrStateSchema = z.enum(["active", "completed", "abandoned", "open", "closed", "merged"]);
export const reviewPrCheckStateSchema = z.enum(["success", "failure", "pending", "unknown"]);
export const reviewPrMergeReadinessSchema = z
  .object({ state: z.enum(["ready", "blocked", "pending", "unknown"]), reason: z.string().optional() })
  .strict();

export const reviewPrCheckSchema = z
  .object({
    name: z.string(),
    state: reviewPrCheckStateSchema,
    kind: z.string().optional(),
    url: z.string().optional(),
    details: z.string().optional(),
  })
  .strict();

export const reviewPrCheckSummarySchema = z
  .object({
    state: reviewPrCheckStateSchema,
    total: z.number().int().nonnegative(),
    successful: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    items: z.array(reviewPrCheckSchema),
  })
  .strict();

const reviewPrRefSchema = z
  .object({
    repository: z.string(),
    repositoryId: z.number().int().positive().optional(),
    branch: z.string(),
    sha: z.string(),
  })
  .strict();

const reviewPrMergeMethodsSchema = z
  .object({
    allowed: z.array(reviewPrMergeMethodSchema),
    viewerDefault: reviewPrMergeMethodSchema.optional(),
  })
  .strict();

export const reviewPrActionSnapshotSchema = z
  .object({
    provider: reviewPrProviderSchema,
    prKey: z.string().min(1),
    connectionId: z.string().min(1),
    repository: z.string().min(1),
    number: z.union([z.string(), z.number()]),
    githubNodeId: z.string().min(1).optional(),
    githubRestId: z.number().int().positive().optional(),
    providerResourceId: z.string().min(1).optional(),
    url: z.string().optional(),
    title: z.string(),
    state: reviewPrStateSchema,
    isDraft: z.boolean(),
    autoMerge: z.boolean().nullable(),
    autoMergeMethod: reviewPrMergeMethodSchema.optional(),
    source: reviewPrRefSchema,
    target: reviewPrRefSchema,
    checks: reviewPrCheckSummarySchema,
    mergeReadiness: reviewPrMergeReadinessSchema,
    mergeMethods: reviewPrMergeMethodsSchema.optional(),
    teamReviewers: z.literal(true).optional(),
    review: z
      .object({
        approvals: z.number().int().nonnegative(),
        changesRequested: z.number().int().nonnegative(),
        requiredApprovals: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    supportedActions: z.array(reviewPrActionSchema),
  })
  .strict();

export const gitHubReviewerLoginSchema = z
  .string()
  .trim()
  .min(1)
  .max(140)
  .refine((value) => {
    const [owner, team, extra] = value.split("/");
    const valid = (part: string, maxLength: number) =>
      part.length <= maxLength && /^[a-z0-9-]+$/i.test(part) && !part.startsWith("-") && !part.endsWith("-");
    return extra === undefined && valid(owner, 39) && (team === undefined || valid(team, 100));
  }, "Enter a GitHub login or an organization/team slug.");

export const reviewPrActionOptionsSchema = z
  .object({
    mergeMethod: reviewPrMergeMethodSchema.optional(),
    reviewerLogin: gitHubReviewerLoginSchema.optional(),
    reviewerId: z.number().int().positive().optional(),
  })
  .strict();

export const reviewPrActionOutcomeStatusSchema = z.enum(["completed", "accepted", "queued", "stale", "failed"]);

export const reviewPrActionProposalSchema = z
  .object({
    proposalId: z.string().min(1),
    profileId: z.string().min(1),
    workspaceId: z.string().min(1),
    provider: reviewPrProviderSchema,
    prKey: z.string().min(1),
    action: reviewPrActionSchema,
    options: reviewPrActionOptionsSchema,
    title: z.string(),
    message: z.string(),
    snapshot: reviewPrActionSnapshotSchema,
    expiresAt: z.string().min(1),
  })
  .strict();

export const reviewPrActionOutcomeSchema = z
  .object({
    provider: reviewPrProviderSchema,
    prKey: z.string().min(1),
    action: reviewPrActionSchema,
    status: reviewPrActionOutcomeStatusSchema,
    message: z.string(),
    githubReviewReceipt: z
      .object({
        requestId: z.uuid().optional(),
        accountId: z.string().regex(/^[1-9]\d*$/),
        commitSha: z.string().regex(/^[a-f0-9]{40}$/i),
      })
      .strict()
      .optional(),
    warning: z.string().optional(),
    snapshot: reviewPrActionSnapshotSchema.optional(),
  })
  .strict();

export const reviewPrActionsStateSchema = z
  .object({
    pending: z.array(reviewPrActionProposalSchema),
  })
  .strict();

export const REVIEW_PR_ACTION_OPERATION_KIND = "review-pr-action";
export const REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND = "review-pr-action-proposal";
export const REVIEW_PR_INSPECT_OPERATION_KIND = "review-pr-inspect";

export type ReviewPrProvider = z.infer<typeof reviewPrProviderSchema>;
export type ReviewPrAction = z.infer<typeof reviewPrActionSchema>;
export type ReviewPrMergeMethod = z.infer<typeof reviewPrMergeMethodSchema>;
export type ReviewPrState = z.infer<typeof reviewPrStateSchema>;
export type ReviewPrActionOptions = z.infer<typeof reviewPrActionOptionsSchema>;
export type ReviewPrCheck = z.infer<typeof reviewPrCheckSchema>;
export type ReviewPrCheckSummary = z.infer<typeof reviewPrCheckSummarySchema>;
export type ReviewPrActionSnapshot = z.infer<typeof reviewPrActionSnapshotSchema>;
export type ReviewPrActionProposal = z.infer<typeof reviewPrActionProposalSchema>;
export type ReviewPrActionOutcome = z.infer<typeof reviewPrActionOutcomeSchema>;
export type ReviewPrActionsState = z.infer<typeof reviewPrActionsStateSchema>;

export const prepareReviewPrActionResultSchema = z.union([
  z.object({ snapshot: reviewPrActionSnapshotSchema }).strict(),
  z.object({ proposed: z.literal(true) }).strict(),
]);
export type PrepareReviewPrActionResult = z.infer<typeof prepareReviewPrActionResultSchema>;

export function selectReviewPrMergeMethod(
  methods: ReviewPrActionSnapshot["mergeMethods"],
  requested?: ReviewPrMergeMethod,
): ReviewPrMergeMethod | undefined {
  if (!methods) return requested ?? "merge";
  if (requested) return methods.allowed.includes(requested) ? requested : undefined;
  const preferred = methods.viewerDefault;
  return preferred && methods.allowed.includes(preferred) ? preferred : methods.allowed[0];
}

export const REVIEW_PR_MERGE_METHODS_CAPABILITY = "review-pr-merge-methods-v1";

export function withoutReviewPrMergeMethods(snapshot: ReviewPrActionSnapshot): ReviewPrActionSnapshot {
  const { mergeMethods: _mergeMethods, ...compatibleSnapshot } = snapshot;
  return compatibleSnapshot;
}

export const REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY = "review-pr-reviewer-actions-v1";

export function isReviewPrReviewerAction(action: ReviewPrAction): boolean {
  return action === "request_review" || action === "rerequest_review";
}

export function withoutReviewPrReviewerActions(snapshot: ReviewPrActionSnapshot): ReviewPrActionSnapshot {
  return {
    ...snapshot,
    supportedActions: snapshot.supportedActions.filter((action) => !isReviewPrReviewerAction(action)),
  };
}

export const REVIEW_PR_TEAM_REVIEWERS_CAPABILITY = "review-pr-team-reviewers-v1";

export function withoutReviewPrTeamReviewers(snapshot: ReviewPrActionSnapshot): ReviewPrActionSnapshot {
  const { teamReviewers: _teamReviewers, ...compatibleSnapshot } = snapshot;
  return compatibleSnapshot;
}
