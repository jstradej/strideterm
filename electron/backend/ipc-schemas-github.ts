import { githubWorkItemRepository } from "../shared/github-work-item.js";
import { gitHubReactionLabels, type GitHubReaction } from "../shared/github-reaction.js";
import {
  gitHubIssueBodyLimit,
  gitHubIssueCommentLimit,
  gitHubIssueNameLimit,
  gitHubIssueNamesLimit,
} from "../shared/github-issue.js";
import {
  gitHubPullRequestSearchPageLimit,
  gitHubMergeRequestIdPattern,
  gitHubPullRequestTitleQueryPattern,
  gitHubPullRequestSearchStates,
  gitHubPullRequestSearchAuthorPattern,
  gitHubPullRequestSearchLabelPattern,
  gitHubPullRequestSearchBranchPattern,
  gitHubNamedPullRequestTemplatePattern,
} from "../shared/github-pr-lookup.js";
import { z } from "zod";
import { gitHubReviewerLoginSchema } from "../shared/review-pr-actions.js";
import { nonEmptyString, safeGitRef } from "./ipc-schemas-primitives.js";
import { quickFixJiraIssueRefSchema } from "./ipc-schemas-jira.js";

export const gitHubInlineReviewSyncSchema = z.strictObject({
  prKey: nonEmptyString,
  event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
  body: z.string().optional(),
  selection: z
    .array(z.strictObject({ draftId: nonEmptyString, draftUpdatedAt: nonEmptyString, queueUpdatedAt: nonEmptyString }))
    .min(1)
    .refine((selection) => new Set(selection.map(({ draftId }) => draftId)).size === selection.length, {
      message: "Selected drafts must be unique.",
    }),
});
export type GitHubInlineReviewSync = z.infer<typeof gitHubInlineReviewSyncSchema>;

export const githubForkTargetSchema = z.strictObject({
  repository: z.string().max(200).regex(githubWorkItemRepository),
  sourceRepository: z.string().max(200).regex(githubWorkItemRepository),
  sourceBranch: safeGitRef.refine((value) => value.length > 0 && value.length <= 1024),
});

export const githubPullRequestCreationSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString.optional(),
  expectedGitHubRepositoryUrl: z.string().max(512).optional(),
  githubForkTarget: githubForkTargetSchema.optional(),
  sourceBranch: safeGitRef.optional(),
  targetBranch: safeGitRef.refine((value) => value.length > 0),
  title: nonEmptyString,
  description: z.string().optional(),
  isDraft: z.boolean().optional(),
  stackBaseConfirmation: z.string().optional(),
});

export const githubBranchListSchema = githubPullRequestCreationSchema.pick({
  workspaceId: true,
  rootPath: true,
  githubForkTarget: true,
});

export const githubPullRequestTemplateSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString,
  expectedGitHubRepositoryUrl: z.string().max(512),
  githubForkTarget: githubForkTargetSchema.optional(),
  templatePath: z.string().max(512).regex(gitHubNamedPullRequestTemplatePattern).optional(),
  includeAlternatives: z.boolean().optional(),
});

export const githubPullRequestLabelsSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString,
  pullRequestUrl: z.string().max(512),
  labels: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(50)
        .regex(/^[^\x00-\x1f\x7f]+$/u),
    )
    .min(1)
    .max(20),
  confirmation: z.uuid().optional(),
});

export const githubPullRequestAssigneesSchema = githubPullRequestLabelsSchema.omit({ labels: true }).extend({
  assignees: z.array(z.string().trim().regex(gitHubPullRequestSearchAuthorPattern)).min(1).max(10),
});

export const githubPullRequestReviewerSchema = githubPullRequestLabelsSchema.omit({ labels: true }).extend({
  reviewer: gitHubReviewerLoginSchema,
});

export const githubConnectionSchema = z
  .object({
    hostUrl: z.string().optional(),
    pat: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveGitHubConnection. */
    profileId: z.string().optional(),
  })
  .passthrough();
export type GithubConnectionPayload = z.infer<typeof githubConnectionSchema>;

export const githubCommentSchema = z.object({
  prKey: nonEmptyString,
  body: z.string().min(1),
  threadId: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .nullable()
    .optional(),
  filePath: nonEmptyString.optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  lineSide: z.enum(["old", "new"]).optional(),
});
export type GithubComment = z.infer<typeof githubCommentSchema>;

export const githubReviewSchema = z.object({
  prKey: nonEmptyString,
  event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
  body: z.string().optional(),
});
export type GithubReview = z.infer<typeof githubReviewSchema>;

export const githubAuditLogQuerySchema = z.object({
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
export type GithubAuditLogQuery = z.infer<typeof githubAuditLogQuerySchema>;

export const githubAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type GithubAuditLogStats = z.infer<typeof githubAuditLogStatsSchema>;

export const githubQuickFixListReposSchema = z.object({
  connectionId: nonEmptyString,
});
export type GithubQuickFixListRepos = z.infer<typeof githubQuickFixListReposSchema>;

export const githubQuickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  owner: nonEmptyString,
  repo: nonEmptyString,
});
export type GithubQuickFixListBranches = z.infer<typeof githubQuickFixListBranchesSchema>;

const githubIssueLinkRefSchema = z.strictObject({
  connectionId: nonEmptyString.max(200),
  repository: z
    .string()
    .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
    .max(200),
  number: z.number().int().positive(),
  issueId: z.string().regex(/^[1-9]\d{0,15}$/),
});

export const githubQuickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  owner: nonEmptyString,
  repo: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
  githubIssueRef: githubIssueLinkRefSchema.extend({ origin: z.string().max(512) }).optional(),
  githubPullRequestSource: z.object({ connectionId: nonEmptyString, reference: z.string().url().max(2048) }).optional(),
  githubProjectDraftSource: z
    .strictObject({
      connectionId: nonEmptyString.max(200),
      projectId: nonEmptyString.max(500),
      viewId: nonEmptyString.max(500).optional(),
      itemId: nonEmptyString.max(500),
    })
    .optional(),
  storeGitHubIssueContext: z.boolean().optional(),
  githubIssueAgent: z.enum(["claude", "codex", "copilot", "opencode"]).optional(),
  confirmDifferentRepository: z.boolean().optional(),
});
export type GithubQuickFixCreate = z.infer<typeof githubQuickFixCreateSchema>;

export const githubPullRequestLookupSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: z.string().trim().min(1).max(2048),
    repository: z.string().max(201).optional(),
    mergeRequestId: z.string().trim().regex(gitHubMergeRequestIdPattern).optional(),
    includeStack: z.boolean().optional(),
    includeFiles: z.boolean().optional(),
    fileListPage: z.number().int().min(2).max(100).optional(),
    reviewThread: z
      .strictObject({
        threadId: nonEmptyString.max(200),
        rootId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        continuation: z
          .strictObject({
            cursor: nonEmptyString.max(2048),
            knownReplyIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(1000),
          })
          .optional(),
      })
      .optional(),
    activityPage: z.number().int().min(2).max(10).optional(),
    expectedActivityNodeId: nonEmptyString.max(200).optional(),
    expectedActivityRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedDiffNodeId: nonEmptyString.max(500).optional(),
    expectedDiffRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    filePath: nonEmptyString.max(4096).optional(),
    expectedHeadSha: nonEmptyString.max(128).optional(),
    expectedBaseSha: nonEmptyString.max(128).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.expectedDiffNodeId === undefined && value.expectedDiffRestId === undefined) ||
      ((value.includeFiles === true || Boolean(value.filePath)) &&
        value.activityPage === undefined &&
        !value.reviewThread),
    "A pull request diff identity requires a file lookup.",
  )
  .refine(
    (value) =>
      (value.activityPage === undefined &&
        (value.reviewThread !== undefined ||
          (value.expectedActivityNodeId === undefined && value.expectedActivityRestId === undefined))) ||
      (value.activityPage !== undefined &&
        Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.includeStack &&
        !value.includeFiles &&
        !value.filePath &&
        !value.mergeRequestId),
    "A pull request timeline page requires head and base revisions and no other lookup options.",
  )
  .refine(
    (value) =>
      !value.reviewThread ||
      (Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.includeStack &&
        !value.includeFiles &&
        !value.filePath &&
        !value.mergeRequestId &&
        value.activityPage === undefined),
    "A review thread lookup requires head and base revisions and no other lookup options.",
  )
  .refine(
    (value) =>
      value.fileListPage === undefined ||
      (value.includeFiles === true &&
        Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.filePath &&
        !value.includeStack &&
        !value.mergeRequestId &&
        value.activityPage === undefined &&
        !value.reviewThread),
    "A file list page requires a verified pull request revision and no other lookup options.",
  );
export type GitHubPullRequestLookupRequest = z.infer<typeof githubPullRequestLookupSchema>;
export const githubStackBasePreviewSchema = z
  .object({
    workspaceId: nonEmptyString.max(200),
    rootPath: z.string().max(4096).optional(),
    targetBranch: nonEmptyString.max(1024),
  })
  .strict();
export type GitHubStackBasePreviewRequest = z.infer<typeof githubStackBasePreviewSchema>;

export const githubPullRequestFollowSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    follow: z.boolean(),
    expectedNodeId: nonEmptyString.max(500).optional(),
    expectedRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export const githubStackRegistrationRetrySchema = githubPullRequestFollowSchema.omit({ follow: true });
export type GitHubStackRegistrationRetryRequest = z.infer<typeof githubStackRegistrationRetrySchema>;
export type GitHubPullRequestFollowRequest = z.infer<typeof githubPullRequestFollowSchema>;
export const githubClosedPullRequestsSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    page: z.number().int().min(1).max(gitHubPullRequestSearchPageLimit).optional(),
  })
  .strict();
export type GitHubClosedPullRequestsRequest = z.infer<typeof githubClosedPullRequestsSchema>;
export const githubPullRequestSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(120).regex(gitHubPullRequestTitleQueryPattern).or(z.literal("")),
    state: z.enum(gitHubPullRequestSearchStates).optional(),
    draft: z.boolean().optional(),
    author: z.string().trim().regex(gitHubPullRequestSearchAuthorPattern).optional(),
    label: z.string().trim().regex(gitHubPullRequestSearchLabelPattern).optional(),
    head: z.string().trim().regex(gitHubPullRequestSearchBranchPattern).optional(),
    base: z.string().trim().regex(gitHubPullRequestSearchBranchPattern).optional(),
    page: z.number().int().min(1).max(gitHubPullRequestSearchPageLimit).optional(),
    repository: z.string().regex(githubWorkItemRepository).optional(),
  })
  .strict()
  .refine(
    ({ query, head, base, author, label, draft }) =>
      query.length >= 2 || (query === "" && Boolean(head || base || author || label || draft !== undefined)),
    "Enter a title keyword of at least two characters or choose an author, label, branch, or draft filter.",
  );
export type GitHubPullRequestSearchRequest = z.infer<typeof githubPullRequestSearchSchema>;

const githubProjectKeySchema = z.object({
  connectionId: nonEmptyString.max(200),
  projectId: nonEmptyString.max(500),
  viewId: nonEmptyString.max(500).optional(),
});
export const githubProjectBoardSchema = githubProjectKeySchema
  .extend({ cursor: nonEmptyString.max(1000).optional(), sourceDraftId: nonEmptyString.max(500).optional() })
  .strict()
  .refine((value) => !value.cursor || !value.sourceDraftId, "A source draft lookup requires the first board page.");
export const githubProjectManageSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("attach"), connectionId: nonEmptyString.max(200), url: z.string().url().max(2048) })
    .strict(),
  githubProjectKeySchema.extend({ action: z.literal("remove") }).strict(),
]);
export const githubProjectFieldChangeSchema = githubProjectKeySchema
  .extend({
    itemId: nonEmptyString.max(500),
    expectedItemType: z.enum(["DRAFT_ISSUE", "ISSUE", "PULL_REQUEST"]).optional(),
    expectedContentId: nonEmptyString.max(500).optional(),
    fieldId: nonEmptyString.max(500),
    fieldName: nonEmptyString.max(500),
    expectedOptionId: nonEmptyString.max(500).nullable(),
    expectedOptionName: nonEmptyString.max(500).nullable(),
    targetOptionId: nonEmptyString.max(500).nullable(),
    targetOptionName: nonEmptyString.max(500).nullable(),
  })
  .strict()
  .refine(({ targetOptionId, targetOptionName }) => (targetOptionId === null) === (targetOptionName === null), {
    message: "Provide both the target option ID and name, or set both to null to clear the field.",
  });
export type GitHubProjectFieldChangeRequest = z.infer<typeof githubProjectFieldChangeSchema>;
export type GitHubProjectBoardRequest = z.infer<typeof githubProjectBoardSchema>;
export type GitHubProjectManageRequest = z.infer<typeof githubProjectManageSchema>;

const githubIssueUpdateTarget = z.object({
  connectionId: nonEmptyString.max(200),
  repository: z
    .string()
    .max(200)
    .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  issueId: z.string().regex(/^[1-9]\d{0,15}$/),
  expectedNodeId: nonEmptyString.max(200).optional(),
  expectedUpdatedAt: z.iso.datetime(),
});
const githubIssueTitleEdit = z.strictObject({
  expected: z.string().max(1000),
  value: z.string().trim().min(1).max(256),
});
const githubIssueBodyEdit = z.strictObject({
  expected: z.string().max(gitHubIssueBodyLimit),
  value: z.string().max(gitHubIssueBodyLimit),
});
const githubIssueNameList = z
  .array(z.string().min(1).max(gitHubIssueNameLimit))
  .max(gitHubIssueNamesLimit)
  .refine(
    (names) => new Set(names.map((name) => name.toLowerCase())).size === names.length,
    "Use each name only once.",
  );
const githubIssueNamesEdit = z.strictObject({ expected: githubIssueNameList, value: githubIssueNameList });
const githubIssueClose = githubIssueUpdateTarget
  .extend({ action: z.literal("close"), reason: z.enum(["completed", "not_planned"]) })
  .strict();
const githubIssueReopen = githubIssueUpdateTarget.extend({ action: z.literal("reopen") }).strict();
export const githubIssueStateChangeSchema = z.discriminatedUnion("action", [githubIssueClose, githubIssueReopen]);
export type GitHubIssueStateChangeRequest = z.infer<typeof githubIssueStateChangeSchema>;

export const githubIssueCommentSchema = githubIssueUpdateTarget
  .extend({
    action: z.literal("comment"),
    body: z.string().trim().min(1).max(gitHubIssueCommentLimit),
    expectedCommentCount: z.number().int().nonnegative(),
  })
  .strict();

export const githubIssueUpdateSchema = z.discriminatedUnion("action", [
  githubIssueClose,
  githubIssueReopen,
  githubIssueCommentSchema,
  githubIssueUpdateTarget
    .extend({
      action: z.literal("edit"),
      title: githubIssueTitleEdit.optional(),
      body: githubIssueBodyEdit.optional(),
      labels: githubIssueNamesEdit.optional(),
      assignees: githubIssueNamesEdit.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.title !== undefined ||
        value.body !== undefined ||
        value.labels !== undefined ||
        value.assignees !== undefined,
      "Edit the issue title, body, labels, or assignees.",
    ),
]);
export type GitHubIssueUpdateRequest = z.infer<typeof githubIssueUpdateSchema>;

export const githubIssueStatusChangeSchema = githubIssueUpdateTarget
  .extend({ statusId: nonEmptyString.max(200), expectedUpdatedAt: z.iso.datetime().optional() })
  .strict();
export type GitHubIssueStatusChangeRequest = z.infer<typeof githubIssueStatusChangeSchema>;

export const githubIssueCreateSchema = githubIssueUpdateTarget
  .pick({ connectionId: true, repository: true })
  .extend({ title: z.string().trim().min(1).max(256), body: z.string().max(gitHubIssueBodyLimit) })
  .strict();
export type GitHubIssueCreateRequest = z.infer<typeof githubIssueCreateSchema>;

const githubIssueAttachmentTarget = githubIssueUpdateTarget.pick({ connectionId: true, repository: true }).extend({
  issueNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const githubCliStatusSchema = z.strictObject({
  connectionId: nonEmptyString.max(200),
  refresh: z.boolean().optional(),
});
export type GitHubCliStatusRequest = z.infer<typeof githubCliStatusSchema>;
// Files travel in the request (local IPC, desktop only), base64 encoded: 100 MB is the largest a video may be.
const githubAttachmentBase64Limit = Math.ceil((100 * 1024 * 1024) / 3) * 4;
const githubAttachmentTotalBase64Limit = Math.ceil((120 * 1024 * 1024) / 3) * 4;
export const githubIssueAddAttachmentsSchema = githubIssueAttachmentTarget
  .extend({
    files: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(255),
          data: z.string().min(1).max(githubAttachmentBase64Limit),
        }),
      )
      .min(1)
      .max(10),
  })
  .strict()
  .refine(
    (request) => request.files.reduce((sum, { data }) => sum + data.length, 0) <= githubAttachmentTotalBase64Limit,
    {
      message: "The files are too large to upload in one go.",
      path: ["files"],
    },
  );
export type GitHubIssueAddAttachmentsRequest = z.infer<typeof githubIssueAddAttachmentsSchema>;
export const githubIssueAttachmentSchema = githubIssueAttachmentTarget
  .extend({ assetUrl: z.string().min(1).max(300) })
  .strict();
export type GitHubIssueAttachmentRequest = z.infer<typeof githubIssueAttachmentSchema>;

export const githubIssueLinkSchema = z.strictObject({
  workspaceId: nonEmptyString.max(200),
  ref: githubIssueLinkRefSchema,
});
export const githubIssueUnlinkSchema = githubIssueLinkSchema.extend({ origin: z.string().max(512) });
export type GitHubIssueLinkRequest = z.infer<typeof githubIssueLinkSchema>;
export type GitHubIssueUnlinkRequest = z.infer<typeof githubIssueUnlinkSchema>;

export const githubIssueSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(500),
    workspaceId: nonEmptyString.max(200).optional(),
    repository: z
      .string()
      .trim()
      .max(200)
      .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
      .optional(),
    includeBody: z.boolean().optional(),
    /** Agent tools only (the renderer never sends it): with `includeBody`, skip the detail the tool does not return. */
    lean: z.enum(["read", "write"]).optional(),
    expectedIssueId: nonEmptyString.max(200).optional(),
    discussionPage: z.number().int().min(2).max(10).optional(),
    activityPage: z.number().int().min(2).max(10).optional(),
    projectPage: z
      .strictObject({ number: z.number().int().min(3).max(10), cursor: nonEmptyString.max(1000) })
      .optional(),
    projectActivityPage: z
      .strictObject({ number: z.number().int().min(2).max(10), cursor: nonEmptyString.max(1000) })
      .optional(),
    /** At most 5 pages of the default size 10, or 20 of size 50 (GitHub's search ends at 1000); the search enforces it. */
    page: z.number().int().min(1).max(20).optional(),
    /**
     * Results per page. Only the list UI sends 50, and only on a host that knows the field; the agent tools never
     * send it. An older paired host's strict schema rejects the field, which the renderer answers by retrying without it.
     */
    pageSize: z.union([z.literal(10), z.literal(50)]).optional(),
    state: z.enum(["open", "closed"]).optional(),
    assignedToMe: z.boolean().optional(),
    commentedByMe: z.boolean().optional(),
    assignee: z.string().trim().min(1).max(100).optional(),
    commenter: z.string().trim().min(1).max(100).optional(),
    authoredByMe: z.boolean().optional(),
    author: z.string().trim().min(1).max(100).optional(),
    label: z.string().trim().min(1).max(100).optional(),
    milestone: z.string().trim().min(1).max(100).optional(),
    /**
     * Exact issue status name. The renderer sends it only when a status is chosen: an older paired host's strict
     * schema rejects the unknown field, so such a host fails only a search that actually filters by status.
     */
    status: z.string().trim().min(1).max(100).optional(),
    updatedWithin: z.enum(["day", "week", "month", "quarter"]).optional(),
    /**
     * Search all of GitHub when no repository or configured scope narrows the search; agent tools ask for it.
     * Without it such a search stays within the owners of the repositories the account can reach. The default is the
     * narrow one so that an older client, which never sends this field, gets it too.
     */
    anywhereOnGitHub: z.boolean().optional(),
    /**
     * Cache controls, sent by the Issues list only and only when set: an older paired host's strict schema rejects an
     * unknown field, and the renderer then reads without them. `cacheOnly` answers from the stored result, stale or
     * not, and reports `cacheMiss` when there is none; `forceRefresh` skips a fresh stored result.
     */
    cacheOnly: z.boolean().optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict();
export type GitHubIssueSearchRequest = z.infer<typeof githubIssueSearchSchema>;

export const githubIssueFilterOptionsSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    repository: z
      .string()
      .trim()
      .max(200)
      .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
      .optional(),
  })
  .strict();
export type GitHubIssueFilterOptionsRequest = z.infer<typeof githubIssueFilterOptionsSchema>;

export const githubFileViewedSchema = z.strictObject({
  prKey: nonEmptyString,
  path: z.string().min(1).max(4096),
  headSha: nonEmptyString.max(128),
  baseSha: nonEmptyString.max(128),
  viewed: z.boolean(),
});
export type GitHubFileViewed = z.infer<typeof githubFileViewedSchema>;

export const gitHubCommentReactionSchema = z.strictObject({
  prKey: nonEmptyString.max(512),
  commentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  commentKind: z.enum(["github-review-comment", "github-issue-comment"]),
  reaction: z.custom<GitHubReaction>(
    (value) => typeof value === "string" && Object.hasOwn(gitHubReactionLabels, value),
  ),
  present: z.boolean(),
});

export const githubReviewThreadResolutionSchema = z.strictObject({
  prKey: nonEmptyString,
  rootCommentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  resolved: z.boolean(),
});
export type GitHubReviewThreadResolution = z.infer<typeof githubReviewThreadResolutionSchema>;

export const githubCheckDetailSchema = z
  .object({
    prKey: nonEmptyString.max(500),
    checkRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    expectedHeadSha: z.string().regex(/^[a-f0-9]{40,64}$/i),
    includeLog: z.boolean().optional(),
    comparePrevious: z.boolean().optional(),
    annotationPage: z
      .strictObject({
        page: z.number().int().min(2).max(100),
        total: z.number().int().positive(),
      })
      .optional(),
    requestId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => !value.annotationPage || (!value.includeLog && !value.comparePrevious),
    "Load annotation pages separately from logs and comparisons.",
  );
export type GitHubCheckDetailRequest = z.infer<typeof githubCheckDetailSchema>;

export const rerunCheckSchema = z.object({
  prKey: nonEmptyString,
  checkItem: z.object({
    /** Azure / GitHub check ids; a GitLab check item is identified by kind + jobId / pipelineId / projectId and carries none. */
    id: z.string().optional(),
    kind: z.string(),
    evaluationId: z.string().nullable().optional(),
    checkSuiteId: z.union([z.string(), z.number()]).nullable().optional(),
    name: z.string().optional(),
    /** GitLab: job / pipeline / project the check item belongs to (the backend re-verifies them against the MR). */
    jobId: z.number().int().positive().optional(),
    pipelineId: z.number().int().positive().optional(),
    projectId: z.number().int().positive().optional(),
    requestId: z.uuid().optional(),
    expectedPullRequestNodeId: z.string().min(1).max(500).optional(),
    expectedPullRequestRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedConnectionId: nonEmptyString.optional(),
    expectedConnectionRevision: z.number().int().nonnegative().optional(),
    verifiedPriorRerun: z.boolean().optional(),
    expectedHeadSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/i)
      .optional(),
    expectedBaseSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/i)
      .optional(),
  }),
});
export type RerunCheck = z.infer<typeof rerunCheckSchema>;
