import { z } from "zod";
import {
  gitLabMergeRequestSearchAuthorPattern,
  gitLabMergeRequestSearchBranchPattern,
  gitLabMergeRequestSearchLabelPattern,
  gitLabMergeRequestSearchStates,
  gitLabMergeRequestSearchTitlePattern,
} from "../shared/gitlab-merge-request-discovery.js";
import { nonEmptyString } from "./ipc-schemas-primitives.js";
import { quickFixJiraIssueRefSchema } from "./ipc-schemas-jira.js";

const gitLabLineNumber = z.number().int().positive();
export const gitLabDraftAnchorSchema = z
  .object({
    v: z.literal(2).optional(),
    provider: z.literal("gitlab").optional(),
    baseSha: z.string().max(100).optional(),
    startSha: z.string().max(100).optional(),
    headSha: z.string().max(100).optional(),
    oldPath: z.string().min(1).max(4096),
    newPath: z.string().min(1).max(4096),
    oldLine: gitLabLineNumber.optional(),
    newLine: gitLabLineNumber.optional(),
    lineRange: z.object({ startLine: gitLabLineNumber, endLine: gitLabLineNumber }).strict().optional(),
    side: z.enum(["left", "right"]),
  })
  .strict();

/**
 * GitLab connection payload. Strict on purpose: `apiBaseUrl` is derived by the backend from `hostUrl`
 * and `tokenRef` from the connection id, so a request may carry neither (plan §2.6).
 */
export const gitlabConnectionSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    enabled: z.boolean().optional(),
    hostUrl: z.string().optional(),
    pat: z.string().optional(),
    sshHost: z.string().optional(),
    projectFilters: z.array(z.string()).optional(),
    pollSeconds: z.number().int().positive().optional(),
    reviewRoot: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveGitLabConnection. */
    profileId: z.string().optional(),
  })
  .strict();
export type GitLabConnectionPayload = z.infer<typeof gitlabConnectionSchema>;

const gitlabAnchorSchema = z
  .object({
    oldPath: z.string().min(1),
    newPath: z.string().min(1),
    side: z.enum(["left", "right"]),
    oldLine: z.number().int().positive().optional(),
    newLine: z.number().int().positive().optional(),
    lineRange: z
      .object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() })
      .strict()
      .optional(),
  })
  .strict();

/** Matches `GitLabCommentInput` in shared/gitlab-types.ts. */
export const gitlabCommentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("general"), prKey: nonEmptyString, body: z.string().min(1) }).strict(),
  z
    .object({ kind: z.literal("inline"), prKey: nonEmptyString, body: z.string().min(1), anchor: gitlabAnchorSchema })
    .strict(),
  z
    .object({ kind: z.literal("reply"), prKey: nonEmptyString, body: z.string().min(1), discussionId: nonEmptyString })
    .strict(),
]);
export type GitLabComment = z.infer<typeof gitlabCommentSchema>;

export const gitlabThreadStatusSchema = z
  .object({ prKey: nonEmptyString, discussionId: nonEmptyString, resolved: z.boolean() })
  .strict();
export type GitLabThreadStatus = z.infer<typeof gitlabThreadStatusSchema>;

/** Open a merge request by URL or `group/project!iid`; `connectionId` is optional (the runtime picks the caller profile's matching connection). */
export const gitlabOpenByReferenceSchema = z
  .object({
    reference: nonEmptyString.max(2048),
    connectionId: z.string().optional(),
    workspaceId: z.string().optional(),
    forceReview: z.boolean().optional(),
  })
  .strict();
export type GitLabOpenByReference = z.infer<typeof gitlabOpenByReferenceSchema>;

export const gitlabMergeRequestFollowSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    prKey: nonEmptyString.max(1000).optional(),
    follow: z.boolean(),
    expectedProjectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedIid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type GitLabMergeRequestFollow = z.infer<typeof gitlabMergeRequestFollowSchema>;

export const gitlabMergeRequestSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(120).regex(gitLabMergeRequestSearchTitlePattern).or(z.literal("")),
    state: z.enum(gitLabMergeRequestSearchStates).optional(),
    draft: z.boolean().optional(),
    author: z.string().trim().regex(gitLabMergeRequestSearchAuthorPattern).optional(),
    label: z.string().trim().regex(gitLabMergeRequestSearchLabelPattern).optional(),
    head: z.string().trim().regex(gitLabMergeRequestSearchBranchPattern).optional(),
    base: z.string().trim().regex(gitLabMergeRequestSearchBranchPattern).optional(),
    page: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .refine(
    ({ query, head, base, author, label, draft }) =>
      query.length >= 2 || (query === "" && Boolean(head || base || author || label || draft !== undefined)),
    "Enter a title keyword of at least two characters or choose an author, label, branch, or draft filter.",
  );
export type GitLabMergeRequestSearch = z.infer<typeof gitlabMergeRequestSearchSchema>;

export const gitlabMergeRequestLookupSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    expectedProjectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedIid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedHeadSha: nonEmptyString.max(128).optional(),
  })
  .strict();
export type GitLabMergeRequestLookup = z.infer<typeof gitlabMergeRequestLookupSchema>;

export const gitlabReviewDecisionSchema = z
  .object({
    prKey: nonEmptyString,
    decision: z.enum(["approve", "unapprove", "request_changes", "reviewed"]),
    expectedSha: nonEmptyString,
  })
  .strict();
export type GitLabReviewDecisionPayload = z.infer<typeof gitlabReviewDecisionSchema>;

export const gitlabJobLogSchema = z
  .object({
    prKey: nonEmptyString,
    jobId: z.number().int().positive(),
    projectId: z.number().int().positive().optional(),
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 * 1024)
      .optional(),
  })
  .strict();
export type GitLabJobLogPayload = z.infer<typeof gitlabJobLogSchema>;

export const gitlabAuditLogQuerySchema = z.object({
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
export type GitLabAuditLogQuery = z.infer<typeof gitlabAuditLogQuerySchema>;

export const gitlabAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type GitLabAuditLogStats = z.infer<typeof gitlabAuditLogStatsSchema>;

/** A bare GitLab connection id or prKey (delete-connection, pull-request/seen): a non-empty string, nothing else. */
export const gitlabIdSchema = nonEmptyString.max(512);

export const gitlabQuickFixListReposSchema = z.object({
  connectionId: nonEmptyString,
  search: z.string().max(256).optional(),
});
export type GitLabQuickFixListRepos = z.infer<typeof gitlabQuickFixListReposSchema>;

export const gitlabQuickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  projectId: nonEmptyString,
});
export type GitLabQuickFixListBranches = z.infer<typeof gitlabQuickFixListBranchesSchema>;

export const gitlabQuickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  projectId: nonEmptyString,
  /** `path_with_namespace`. */
  projectPath: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
  gitLabIssueRef: z
    .object({
      connectionId: nonEmptyString,
      projectId: z.number().int().positive(),
      iid: z.number().int().positive(),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
    })
    .strict()
    .optional(),
});
export type GitLabQuickFixCreate = z.infer<typeof gitlabQuickFixCreateSchema>;
