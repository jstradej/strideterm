import { z } from "zod";
import { parseGiteaRepository } from "./gitea-host.js";
import { reviewPrMergeMethodSchema } from "./review-pr-actions.js";

const key = z.string().trim().min(1).max(400);
const repository = key.refine((value) => parseGiteaRepository(value) !== null, "Enter owner/repository.");
const number = z.number().int().positive();
const body = z.string().max(64 * 1024);
const title = z.string().trim().min(1).max(255);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
export const giteaActionRunStatusSchema = z.enum(["pending", "queued", "in_progress", "failure", "success", "skipped"]);
export type GiteaActionRunStatus = z.infer<typeof giteaActionRunStatusSchema>;
export const giteaReviewRevisionSchema = z.strictObject({
  headSha: sha,
  baseSha: sha,
  pullRequestId: z.number().int().positive(),
});
export type GiteaReviewRevision = z.infer<typeof giteaReviewRevisionSchema>;
const pr = { prKey: key };
const account = { connectionId: key };
const repo = { ...account, repository };
const issue = { ...repo, number };
export const GITEA_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export interface GiteaAttachmentData {
  fileName: string;
  contentType: string;
  size: number;
  data: string;
}
export const giteaIssueLinkSchema = z.strictObject({
  ...issue,
  title,
  url: z
    .string()
    .url()
    .max(2048)
    .refine((value) => /^https?:\/\//iu.test(value)),
});
export type GiteaIssueLink = z.infer<typeof giteaIssueLinkSchema>;

export const giteaConnectionSchema = z
  .object({
    id: key.optional(),
    label: z.string().trim().max(200).optional(),
    hostUrl: key,
    pat: z.string().trim().max(4096).optional(),
    repositoryFilters: z.array(key).max(200).optional(),
    enabled: z.boolean().optional(),
    pollSeconds: z.number().int().min(30).max(86_400).optional(),
    reviewRoot: z.string().trim().max(4096).optional(),
  })
  .strict();
export type GiteaConnectionInput = z.infer<typeof giteaConnectionSchema>;

export const giteaRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("refresh") }).strict(),
  z.object({ operation: z.literal("repositories"), ...account, search: key.optional() }).strict(),
  z.object({ operation: z.literal("branches"), ...repo }).strict(),
  z.object({ operation: z.literal("pull"), ...pr }).strict(),
  z.object({ operation: z.literal("diff"), ...pr }).strict(),
  z.object({ operation: z.literal("seen"), ...pr }).strict(),
  z
    .object({
      operation: z.literal("edit-pull"),
      ...pr,
      revision: giteaReviewRevisionSchema,
      contentVersion: z.number().int().nonnegative(),
      expectedTitle: title.optional(),
      title: title.optional(),
      body: body.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.title === undefined
          ? value.body !== undefined && value.expectedTitle === undefined
          : value.body === undefined && value.expectedTitle !== undefined,
      "Update one field at a time. Include the current title when changing it.",
    ),
  z
    .object({
      operation: z.literal("pull-action"),
      ...pr,
      revision: giteaReviewRevisionSchema,
      action: z.enum(["merge", "close", "reopen", "set_draft", "set_ready"]),
      mergeMethod: reviewPrMergeMethodSchema.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("add-pull-labels"),
      ...pr,
      revision: giteaReviewRevisionSchema,
      labels: z.array(number).min(1).max(100),
    })
    .strict(),
  z
    .object({
      operation: z.literal("add-pull-assignees"),
      ...pr,
      revision: giteaReviewRevisionSchema,
      assignees: z.array(key).min(1).max(100),
    })
    .strict(),
  z
    .object({
      operation: z.literal("find-pulls"),
      ...account,
      repository: repository.optional(),
      query: z.string().max(255).optional(),
      state: z.enum(["open", "closed", "all"]).optional(),
    })
    .strict(),
  z
    .object({ operation: z.literal("reference"), ...account, reference: key, repository: repository.optional() })
    .strict(),
  z
    .object({
      operation: z.literal("open"),
      ...pr,
      workspaceId: key.optional(),
      isolated: z.boolean().optional(),
      forceReview: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("comment"),
      ...pr,
      body,
      threadId: z.union([key, number]).nullable().optional(),
      filePath: key.optional(),
      lineNumber: number.optional(),
      lineSide: z.enum(["left", "right"]).optional(),
      revision: giteaReviewRevisionSchema.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("review"),
      ...pr,
      body,
      event: z.enum(["APPROVED", "COMMENT", "REQUEST_CHANGES"]),
      headSha: sha,
    })
    .strict(),
  z.object({ operation: z.literal("resolve-thread"), ...pr, id: number, resolved: z.boolean() }).strict(),
  z.object({ operation: z.literal("follow"), ...pr, follow: z.boolean() }).strict(),
  z.object({ operation: z.literal("request-review"), ...pr, login: key, remove: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal("update-branch"), ...pr, headSha: sha }).strict(),
  z
    .object({
      operation: z.literal("quickfix"),
      ...repo,
      baseBranch: key,
      newBranchName: key,
      initialCommit: z.boolean().optional(),
      issueNumber: number.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("create-pull"),
      ...repo,
      workspaceId: key,
      rootPath: z.string().max(4096).optional(),
      title,
      body,
      targetBranch: key,
      draft: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("issues"),
      ...account,
      repository: repository.optional(),
      query: z.string().max(255).optional(),
      state: z.enum(["open", "closed", "all"]).optional(),
      assigned: z.boolean().optional(),
      created: z.boolean().optional(),
      labels: z.string().trim().max(255).optional(),
      milestones: z.string().trim().max(255).optional(),
      author: z.string().trim().max(255).optional(),
      assignee: z.string().trim().max(255).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("issue"), ...issue }).strict(),
  z.object({ operation: z.literal("link-issue"), ...issue, workspaceId: key, unlink: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal("milestones"), ...repo }).strict(),
  z
    .object({
      operation: z.literal("create-issue"),
      ...repo,
      title,
      body,
      labels: z.array(number).max(100).optional(),
      assignees: z.array(key).max(50).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("edit-issue"),
      ...issue,
      title: title.optional(),
      body: body.optional(),
      state: z.enum(["open", "closed"]).optional(),
      assignees: z.array(key).max(50).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("issue-comment"), ...issue, body }).strict(),
  z
    .object({
      operation: z.literal("get-issue-attachment"),
      ...issue,
      attachmentId: number,
      commentId: number.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("issue-attachment"),
      ...issue,
      name: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine((value) => !value.includes("/") && !value.includes("\\")),
      base64: z.base64().max(7_000_000),
    })
    .strict(),
  z.object({ operation: z.literal("projects"), ...repo }).strict(),
  z.object({ operation: z.literal("project"), ...repo, projectId: number }).strict(),
  z.object({ operation: z.literal("move-project-issue"), ...issue, projectId: number, columnId: number }).strict(),
  z.object({ operation: z.literal("labels"), ...repo }).strict(),
  z.object({ operation: z.literal("set-labels"), ...issue, labels: z.array(number).max(100) }).strict(),
  z
    .object({
      operation: z.literal("actions"),
      ...repo,
      headSha: sha.optional(),
      workflow: key.optional(),
      branch: key.optional(),
      event: key.optional(),
      status: giteaActionRunStatusSchema.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("cancel-run"),
      ...repo,
      runId: number,
      expectedAttempt: number,
      expectedHeadSha: sha,
    })
    .strict(),
  z.object({ operation: z.literal("jobs"), ...repo, runId: number }).strict(),
  z
    .object({
      operation: z.literal("run-detail"),
      ...repo,
      runId: number,
      attempt: number.optional(),
      expectedAttempt: number.optional(),
      expectedHeadSha: sha.optional(),
    })
    .strict(),
  z
    .object({ operation: z.literal("job-log"), ...repo, runId: number, jobId: number, attempt: number.optional() })
    .strict(),
  z
    .object({
      operation: z.literal("rerun"),
      ...repo,
      runId: number,
      failedOnly: z.boolean().optional(),
      expectedAttempt: number,
      expectedHeadSha: sha,
      jobId: number.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("dispatch"),
      ...repo,
      workflow: key,
      ref: key,
      inputs: z.record(z.string().max(100), z.string().max(4096)),
    })
    .strict(),
  z
    .object({
      operation: z.enum(["audit", "audit-stats"]),
      from: z.string().max(100).optional(),
      category: z.enum(["read", "write"]).optional(),
      success: z.boolean().optional(),
      userInitiated: z.boolean().optional(),
      search: z.string().max(255).optional(),
      limit: z.number().int().positive().max(1000).optional(),
      offset: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);

export type GiteaRequest = z.infer<typeof giteaRequestSchema>;
