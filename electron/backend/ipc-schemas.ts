import { z } from "zod";
import { githubCommitShaSchema } from "../shared/github-review-history.js";
import {
  reviewGitConfirmationSchema,
  reviewGitOperationKindSchema,
  reviewGitReviewInputSchema,
} from "../shared/review-git-events.js";
import { REMOTE_CWD_MAX_LENGTH } from "../shared/ssh-remote-cwd.js";
import { normalizeSshTmuxName } from "../shared/ssh-tmux.js";
import { USAGE_INTERVAL_OPTIONS, USAGE_WARN_PERCENT_OPTIONS } from "../shared/agent-usage.js";
import { REVIEW_WORKSPACE_KINDS } from "../shared/review-providers.js";
import { reviewPrActionSchema, reviewPrActionOptionsSchema } from "../shared/review-pr-actions.js";
import type { AccountUiState } from "./account/account-state.js";
import { sshInlineSchema } from "./ipc-schemas-ssh.js";
import {
  nonEmptyString,
  safeGitRef,
  worktreeBranch,
  commitHashString,
  stashRefString,
  safeDateExpr,
  safeRepoPath,
  safeAuthorPattern,
  TASK_BRIEF_MAX_CHARS,
  providerConfigSchema,
  workspaceIdSchema,
  terminalResizeSchema,
} from "./ipc-schemas-primitives.js";
import { gitLabDraftAnchorSchema } from "./ipc-schemas-gitlab.js";
import { quickFixJiraIssueRefSchema } from "./ipc-schemas-jira.js";
export { remoteSessionRevokeSchema } from "../shared/remote-access.js";
export {
  gitLabProjectPipelinesListSchema,
  gitLabProjectPipelineProjectsSchema,
  gitLabProjectPipelineSchema,
  gitLabProjectPipelineRefsSchema,
  gitLabProjectJobLogSchema,
  gitLabRunProjectPipelineSchema,
  gitLabProjectPipelineActionSchema,
} from "../shared/gitlab-project-pipelines.js";
export type {
  GitLabProjectPipelinesList,
  GitLabProjectPipelineProjects,
  GitLabProjectPipelineRef,
  GitLabProjectPipelineRefs,
  GitLabProjectJobLog,
  GitLabRunProjectPipeline,
  GitLabProjectPipelineAction,
} from "../shared/gitlab-project-pipelines.js";
export { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
export {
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
} from "../shared/gitlab-issues.js";
export type {
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueSearch,
  GitLabIssueRef,
  GitLabIssueCreate,
  GitLabIssueUpdate,
  GitLabIssueComment,
  GitLabIssueStatus,
  GitLabIssueAttachmentUpload,
  GitLabIssueWorkspaceLinkRequest,
  GitLabIssueWorkspaceUnlinkRequest,
} from "../shared/gitlab-issues.js";
export * from "./ipc-schemas-primitives.js";
export * from "./ipc-schemas-ssh.js";
export * from "./ipc-schemas-jira.js";
export * from "./ipc-schemas-gitlab.js";
export * from "./ipc-schemas-github.js";

const panelLaunchSchema = z
  .object({
    kind: z.string().optional(),
    file: z.string().optional(),
    args: z.array(z.string()).optional(),
    sshHostId: z.string().optional(),
    sshInline: sshInlineSchema.optional(),
    remoteCwd: z.string().max(REMOTE_CWD_MAX_LENGTH).optional(),
    tmux: z
      .object({
        name: z.string().refine((name) => normalizeSshTmuxName(name) !== null, "Invalid tmux session name"),
        readOnly: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough()
  .refine((launch) => launch.tmux === undefined || launch.kind === "ssh", {
    path: ["tmux"],
    message: "A tmux target requires an SSH launch",
  })
  .nullable()
  .optional();

export const workspaceSchema = z
  .object({
    id: nonEmptyString,
    name: z.string(),
    cwd: z.string().optional(),
    gitRoots: z.array(z.string()).optional(),
    kind: z.string().optional(),
    internalMcpEnabled: z.boolean().optional(),
    sshMcpEnabled: z.boolean().optional(),
    sandboxEnabled: z.boolean().optional(),
    sandboxAllowedDomains: z.array(z.string().max(260)).max(200).optional(),
    sandboxBlockedDomains: z.array(z.string().max(260)).max(200).optional(),
    sandboxKeychainRead: z.boolean().optional(),
    sandboxHostCommands: z
      .array(
        // Limits and messages belong to `validateSandboxHostCommands`, which saveWorkspace runs: a limit here would
        // reach the user as a schema error instead of a sentence.
        z.object({
          name: z.string(),
          program: z.string(),
          fixedArgs: z.array(z.string()).max(200),
          blockedArgs: z.array(z.string()).max(200),
        }),
      )
      .max(200)
      .optional(),
    jiraMcpEnabled: z.boolean().optional(),
    githubMcpEnabled: z.boolean().optional(),
    gitlabMcpEnabled: z.boolean().optional(),
    giteaMcpEnabled: z.boolean().optional(),
    jiraMcpCommentDrafts: z
      .array(
        z
          .object({
            id: nonEmptyString.max(128),
            ref: z
              .object({
                provider: z.literal("jira"),
                connectionId: nonEmptyString.max(128),
                issueId: nonEmptyString.max(128),
                issueKey: nonEmptyString.max(128),
              })
              .strict(),
            body: z.string().min(1).max(32_000),
            sourceWorkspaceId: nonEmptyString.max(128),
            sourceTaskId: nonEmptyString.max(128).optional(),
            createdAt: z.string().max(64),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    panels: z
      .array(
        z
          .object({
            id: nonEmptyString,
            title: z.string(),
            command: z.string().optional(),
            cwd: z.string().optional(),
            shell: z.boolean().optional(),
            startup: z.string().optional(),
            sshMcpEnabled: z.boolean().optional(),
            sandboxShell: z.boolean().optional(),
            hostedBy: z.string().optional(),
            launch: panelLaunchSchema,
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
export type Workspace = z.infer<typeof workspaceSchema>;

export const projectSchema = workspaceSchema;
export type Project = z.infer<typeof projectSchema>;

export const workspaceUIStateSchema = z.object({
  workspaceId: nonEmptyString,
  uiState: z.object({
    activeViewId: z.string().optional(),
    splitLayout: z.enum(["cols", "rows", "top-split", "left-split", "grid"]).nullable().optional(),
    splitViewIds: z.array(z.string()).optional(),
    activeRootPath: z.string().optional(),
    gitViewPreferences: z.record(z.string(), z.enum(["history", "changes", "review"])).optional(),
  }),
});
export type WorkspaceUIState = z.infer<typeof workspaceUIStateSchema>;

export const settingsSchema = z
  .object({
    palette: z.enum(["default", "soft", "autumn", "winter", "forest"]).optional(),
    git: z
      .object({
        ui: z.object({}).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    remoteAccess: z.object({ paused: z.boolean().optional() }).passthrough().optional(),
    ssh: z
      .object({
        defaultLaunchVia: z.enum(["ssh2", "system-ssh", "wsl"]).optional(),
        systemSshPath: z.string().trim().optional(),
        wslDefaultDistro: z.string().trim().optional(),
        wslSshExec: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
          .optional(),
        agentPath: z.string().optional(),
        defaultAgentMode: z.enum(["auto", "socket", "pageant", "pipe", "off"]).optional(),
        requireEncryptedStorage: z.boolean().optional(),
      })
      .optional(),
  })
  .passthrough();
export type SettingsPayload = z.infer<typeof settingsSchema>;

export const agentUsageSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    intervalMinutes: z
      .number()
      .refine((value) => (USAGE_INTERVAL_OPTIONS as readonly number[]).includes(value), "Unsupported interval.")
      .optional(),
    recordHistory: z.boolean().optional(),
    limitWarnings: z.boolean().optional(),
    warnAtPercent: z
      .number()
      .refine((value) => (USAGE_WARN_PERCENT_OPTIONS as readonly number[]).includes(value), "Unsupported threshold.")
      .optional(),
    autoSnapshot: z.boolean().optional(),
  })
  .strict();

export const usageHistoryQuerySchema = z
  .object({
    provider: z.enum(["claude", "codex"]),
    accountKey: z.string().min(1).max(256),
    windowLabel: z.string().min(1).max(128),
    scope: z.string().max(128),
    from: z.number().finite(),
    to: z.number().finite(),
    maxPoints: z.number().int().min(1).max(2000),
  })
  .strict();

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
/** Sandbox status query: the distro is only meaningful on Windows. */
export const sandboxStatusRequestSchema = z
  .object({ force: z.boolean().optional(), distro: z.string().max(128).optional() })
  .strict();
export const sandboxInstallRequestSchema = z.object({ distro: z.string().max(128).optional() }).strict();
export const sandboxDecisionSchema = z
  .object({
    requestId: nonEmptyString.max(128),
    allow: z.boolean(),
    /** Remember the answer for the workspace the request came from: allow adds it to the allowed list, deny to the blocked one. */
    remember: z.boolean().optional(),
  })
  .strict();
export const sandboxDestinationsRequestSchema = z.object({ workspaceId: nonEmptyString.max(128) }).strict();
export const sandboxDestinationRuleSchema = z
  .object({
    workspaceId: nonEmptyString.max(128),
    destination: nonEmptyString.max(260),
    rule: z.enum(["allow", "block", "ask"]),
  })
  .strict();
export const registrySaveSchema = z
  .object({
    id: nonEmptyString.max(128),
    label: z.string().max(120),
    kind: z.enum(["maven", "npm", "pip", "gradle"]),
    url: z.string().max(2048),
    mode: z.enum(["mirror", "additional"]),
    authKind: z.enum(["none", "basic", "bearer"]),
    username: z.string().max(256),
    npmScope: z.string().max(214),
    /** The secret to store; omitted to keep the stored one. Never echoed back. */
    secret: z.string().max(8192).optional(),
  })
  .strict();
export const registryIdSchema = nonEmptyString.max(128);
export const registryTestSchema = z
  .object({ connectionId: nonEmptyString.max(128), probePath: z.string().max(512).optional() })
  .strict();

/** `credentials:remove` payload: the credential-store reference only; the runtime re-classifies it. */
export const credentialRemoveSchema = z.object({ ref: nonEmptyString.max(512) }).strict();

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

export const gitPayloadSchema = z
  .object({
    workspaceId: nonEmptyString,
    baseBranch: safeGitRef.optional(),
    rootPath: z.string().optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .passthrough();
export type GitPayload = z.infer<typeof gitPayloadSchema>;
const worktreeHead = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const gitWorktreePlanSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  targetBranch: worktreeBranch.optional(),
});
export const gitWorktreeCleanupPlanSchema = gitWorktreePlanSchema.extend({ targetBranch: worktreeBranch });
export const gitWorktreeCleanupSchema = z.strictObject({
  workspaceId: nonEmptyString,
  token: z.string().uuid(),
  branches: z
    .array(worktreeBranch)
    .min(1)
    .max(100)
    .refine((a) => new Set(a).size === a.length),
  deleteBranches: z.boolean(),
});
export type GitWorktreeCleanupPlanPayload = z.infer<typeof gitWorktreeCleanupPlanSchema>;
export type GitWorktreeCleanupPayload = z.infer<typeof gitWorktreeCleanupSchema>;
export const gitWorktreeIntegrateSchema = gitWorktreePlanSchema.extend({
  targetBranch: worktreeBranch,
  targetHead: worktreeHead,
  sources: z
    .array(z.strictObject({ branch: worktreeBranch, head: worktreeHead }))
    .min(1)
    .max(100),
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export const gitTaskResultSchema = z.strictObject({ workspaceId: nonEmptyString, taskId: nonEmptyString });
export type GitWorktreeIntegratePayload = z.infer<typeof gitWorktreeIntegrateSchema>;
export type GitWorktreePlanPayload = z.infer<typeof gitWorktreePlanSchema>;
export type GitTaskResultPayload = z.infer<typeof gitTaskResultSchema>;

export const gitRefreshSchema = z.object({
  projectId: z.string().nullable().optional(),
  force: z.boolean().optional(),
  rootPath: z.string().max(4096).optional(),
  ackOnly: z.boolean().optional(),
});
export const gitInterestSchema = z.object({
  viewId: nonEmptyString.max(200),
  workspaceId: nonEmptyString,
  rootPath: z.string().max(4096).optional().default(""),
  scope: z.enum(["summary", "detail"]).default("detail"),
  active: z.boolean(),
  generation: z.number().int().nonnegative(),
});

// Permissive payload for the Azure DevOps Pipelines tab IPC calls. Only the
// connection is required; projectName / pipelineId / runId / branch /
// parameters / variables ride along via passthrough.
export const azurePipelinePayloadSchema = z
  .object({
    connectionId: nonEmptyString,
  })
  .passthrough();
export type AzurePipelinePayload = z.infer<typeof azurePipelinePayloadSchema>;

export const gitLogPageSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  baseBranch: safeGitRef.optional(),
  skip: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(500).default(100),
});
export type GitLogPage = z.infer<typeof gitLogPageSchema>;

export const gitDiffPreviewSchema = z.object({
  workspaceId: nonEmptyString,
  path: nonEmptyString,
  scope: z.string().optional(),
  baseBranch: safeGitRef.optional(),
  rootPath: z.string().optional(),
});
export type GitDiffPreview = z.infer<typeof gitDiffPreviewSchema>;

export const gitStageFileSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  path: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !value.startsWith("-") && !value.startsWith("/")),
});
export type GitStageFile = z.infer<typeof gitStageFileSchema>;

export const gitStageHunkSchema = gitStageFileSchema.extend({
  action: z.enum(["stage", "unstage"]).default("stage"),
  scope: z.enum(["staged", "unstaged"]).default("unstaged"),
  diffToken: z.string().regex(/^[a-f0-9]{64}$/),
  hunk: z.string().min(1).max(2_000_000),
});
export type GitStageHunk = z.infer<typeof gitStageHunkSchema>;

export const gitCommitStagedSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  message: z.string().trim().min(1).max(10000),
});
export type GitCommitStaged = z.infer<typeof gitCommitStagedSchema>;

export const gitCommitSchema = z
  .object({
    workspaceId: nonEmptyString,
    message: z.string().optional(),
    // When present, commit only these repo-relative paths; otherwise commit the
    // whole working tree (git add -A). An empty array is an explicitly-scoped
    // request with no files, which the handler rejects rather than committing
    // everything. Entries must be non-empty.
    paths: z.array(nonEmptyString).optional(),
    // Old names of selected staged renames — committed (never staged) so the
    // delete side of a rename is recorded. Kept separate from `paths`.
    previousPaths: z.array(nonEmptyString).optional(),
  })
  .passthrough();
export type GitCommit = z.infer<typeof gitCommitSchema>;

export const gitTagSchema = z.object({
  workspaceId: nonEmptyString,
  tagName: nonEmptyString,
  message: z.string().optional(),
  commit: safeGitRef.optional(),
  rootPath: z.string().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export type GitTag = z.infer<typeof gitTagSchema>;

export const gitCherryPickSchema = z.object({
  workspaceId: nonEmptyString,
  hashes: z.array(commitHashString).min(1).max(200),
  rootPath: z.string().optional(),
});
export type GitCherryPick = z.infer<typeof gitCherryPickSchema>;

export const gitSquashSchema = z.object({
  workspaceId: nonEmptyString,
  hashes: z.array(commitHashString).min(2).max(200),
  message: nonEmptyString,
  rootPath: z.string().optional(),
});
export type GitSquash = z.infer<typeof gitSquashSchema>;

export const gitStashListSchema = z.object({
  workspaceId: nonEmptyString,
  projectId: z.string().optional(),
  rootPath: z.string().optional(),
});
export type GitStashList = z.infer<typeof gitStashListSchema>;

export const gitStashRefSchema = gitStashListSchema.extend({ ref: stashRefString });
export type GitStashRef = z.infer<typeof gitStashRefSchema>;

export const gitStashFilesSchema = gitStashRefSchema;
export const gitStashFileDiffSchema = gitStashRefSchema.extend({ relativePath: z.string().min(1) });
export type GitStashFileDiff = z.infer<typeof gitStashFileDiffSchema>;
export const gitStashApplySchema = gitStashRefSchema;
export const gitStashDropSchema = gitStashRefSchema;
export const gitStashBranchSchema = gitStashRefSchema.extend({
  branchName: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9._/-]+$/),
  switchImmediately: z.boolean(),
});
export type GitStashBranch = z.infer<typeof gitStashBranchSchema>;
export const gitStashExportSchema = gitStashRefSchema;
export const gitStashImportSchema = gitStashListSchema.extend({
  // 64 MiB cap — anything larger is almost certainly a mistake.
  patch: z
    .string()
    .min(1)
    .max(64 * 1024 * 1024),
  message: z.string().optional(),
});
export type GitStashImport = z.infer<typeof gitStashImportSchema>;

export const gitBranchListSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
});
export type GitBranchList = z.infer<typeof gitBranchListSchema>;

export const gitBranchDeleteSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef,
  force: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type GitBranchDelete = z.infer<typeof gitBranchDeleteSchema>;

export const gitRemoteBranchDeleteSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef,
  remote: safeGitRef.optional(),
  rootPath: z.string().optional(),
});
export type GitRemoteBranchDelete = z.infer<typeof gitRemoteBranchDeleteSchema>;

export const gitBranchRenameSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef.optional(),
  newName: safeGitRef,
  rootPath: z.string().optional(),
});
export type GitBranchRename = z.infer<typeof gitBranchRenameSchema>;

export const gitCheckoutRemoteSchema = z.object({
  workspaceId: nonEmptyString,
  remoteBranch: safeGitRef,
  localBranch: safeGitRef.optional(),
  reset: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type GitCheckoutRemote = z.infer<typeof gitCheckoutRemoteSchema>;

export const gitLogGraphSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  limit: z.number().int().min(1).max(2000).optional(),
  skip: z.number().int().min(0).optional(),
  includeRemotes: z.boolean().optional(),
  branch: safeGitRef.optional(),
  sinceDate: safeDateExpr.optional(),
  untilDate: safeDateExpr.optional(),
  paths: z.array(safeRepoPath).max(32).optional(),
  topoOrder: z.boolean().optional(),
  author: safeAuthorPattern.optional(),
});
export type GitLogGraph = z.infer<typeof gitLogGraphSchema>;

// Safe identifier: alphanumeric + dash/underscore/colon, max 128 chars, cannot start with '-'.
const safeDockerId = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !v.startsWith("-"), { message: "Docker ID cannot start with '-'" });

// Docker volume names per docker source: `[a-zA-Z0-9][a-zA-Z0-9_.-]+`. We're a
// bit looser (allow leading underscore) but explicitly reject ':' so an
// attacker can't smuggle a host-path remount via `-v <name>:/_vol:ro`.
const safeDockerVolumeName = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => !v.startsWith("-") && !v.includes(":") && !v.includes("/"), {
    message: "Volume name cannot start with '-' or contain ':' or '/'",
  });

export const dockerActionSchema = z.object({
  action: nonEmptyString,
  // Container IDs/names are alphanumeric (`[a-zA-Z0-9][a-zA-Z0-9_.-]+`) per
  // docker. Reuse safeDockerId so a `-rf`-style argv injection is blocked at
  // the IPC boundary even though execFile already prevents shell injection.
  containerId: safeDockerId,
  backendId: z.string().optional(),
  contextName: safeDockerId.optional(),
});
export type DockerAction = z.infer<typeof dockerActionSchema>;

export const dockerSessionSchema = z
  .object({
    workspaceId: nonEmptyString,
    containerId: z.string().optional(),
    mode: z.string().optional(),
    backendId: z.string().optional(),
    contextName: safeDockerId.optional(),
  })
  .passthrough();
export type DockerSession = z.infer<typeof dockerSessionSchema>;

/**
 * Tail param accepts either a positive integer (capped at 1_000_000 so we
 * don't accidentally start a "replay the whole log file" DoS) or the literal
 * "all". The default is filled in by DockerLogSession.
 */
const tailParam = z.union([z.literal("all"), z.number().int().positive().max(1_000_000)]);

export const dockerLogsOpenSchema = z.object({
  sessionId: nonEmptyString,
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  timestamps: z.boolean().optional(),
  tail: tailParam.optional(),
});
export type DockerLogsOpen = z.infer<typeof dockerLogsOpenSchema>;

export const dockerLogsUpdateSchema = z.object({
  sessionId: nonEmptyString,
  timestamps: z.boolean().optional(),
  tail: tailParam.optional(),
});
export type DockerLogsUpdate = z.infer<typeof dockerLogsUpdateSchema>;

export const dockerLogsCloseSchema = z.object({
  sessionId: nonEmptyString,
});
export type DockerLogsClose = z.infer<typeof dockerLogsCloseSchema>;

export const dockerComposeActionSchema = z.object({
  action: z.enum(["start", "stop", "restart"]),
  backendId: z.string().min(1),
  contextName: safeDockerId,
  projectName: nonEmptyString,
});
export type DockerComposeAction = z.infer<typeof dockerComposeActionSchema>;

export const dockerInspectSchema = z.object({
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
});
export type DockerInspect = z.infer<typeof dockerInspectSchema>;

export const dockerTopSchema = dockerInspectSchema;
export type DockerTop = DockerInspect;

export const dockerStatsSchema = dockerInspectSchema;
export type DockerStats = DockerInspect;

export const dockerShellOpenSchema = z.object({
  sessionId: nonEmptyString,
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  cols: z.number().int().positive().max(1000).optional(),
  rows: z.number().int().positive().max(1000).optional(),
});
export type DockerShellOpen = z.infer<typeof dockerShellOpenSchema>;

export const dockerShellWriteSchema = z.object({
  sessionId: nonEmptyString,
  data: z.string().max(1024 * 1024),
});
export type DockerShellWrite = z.infer<typeof dockerShellWriteSchema>;

export const dockerShellResizeSchema = z.object({
  sessionId: nonEmptyString,
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});
export type DockerShellResize = z.infer<typeof dockerShellResizeSchema>;

export const dockerShellCloseSchema = z.object({
  sessionId: nonEmptyString,
});
export type DockerShellClose = z.infer<typeof dockerShellCloseSchema>;

export const dockerResourceRefSchema = z.object({
  /** Image ID, volume name, or network ID. Allow @, :, /, _, ., - in addition
   * to the strict alphanumeric set so we can target e.g. `repo/name:tag`. */
  resource: z
    .string()
    .min(1)
    .max(256)
    .refine((v) => !v.startsWith("-"), { message: "Resource ref cannot start with '-'" }),
  backendId: z.string().min(1),
  contextName: safeDockerId,
});
export type DockerResourceRef = z.infer<typeof dockerResourceRefSchema>;

export const dockerRemoveSchema = dockerResourceRefSchema.extend({
  force: z.boolean().optional(),
});
export type DockerRemove = z.infer<typeof dockerRemoveSchema>;

export const dockerSystemDfSchema = z.object({
  backendId: z.string().min(1).optional(),
  contextName: safeDockerId.optional(),
});
export type DockerSystemDf = z.infer<typeof dockerSystemDfSchema>;

/**
 * Prune actions (image / volume / network / builder). `all` is only meaningful
 * for image and builder prune; ignored for volume / network.
 */
export const dockerPruneSchema = z.object({
  backendId: z.string().min(1),
  contextName: safeDockerId,
  all: z.boolean().optional(),
});
export type DockerPrune = z.infer<typeof dockerPruneSchema>;

export const dockerVolumeBrowseSchema = z.object({
  volumeName: safeDockerVolumeName,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  // Cap path length defensively. The deeper guard against `..` lives in
  // DockerManager.sanitizeVolumePath; here we only reject obviously bogus
  // input before it crosses the IPC boundary.
  subPath: z
    .string()
    .max(1024)
    .refine((v) => !v.includes("\0"), { message: "NUL bytes are not allowed in paths" })
    .default("/"),
});
export type DockerVolumeBrowse = z.infer<typeof dockerVolumeBrowseSchema>;

export const terminalSubmitSchema = z.tuple([nonEmptyString, z.string(), z.string().optional()]);

export const terminalSessionSchema = z.object({
  sessionId: nonEmptyString,
});
export type TerminalSession = z.infer<typeof terminalSessionSchema>;

export const profileSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    sidebarWorkspaceViewMode: z.enum(["tree", "recent"]).optional(),
  })
  .passthrough();
export type ProfilePayload = z.infer<typeof profileSchema>;

export const worktreeBaseSchema = z
  .object({
    baseCommit: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
      .optional(),
    baseRef: z
      .string()
      .max(1024)
      .regex(/^refs\/(heads|remotes)\/[^\s]+$/u)
      .optional(),
  })
  .refine(({ baseCommit, baseRef }) => !!baseCommit === !!baseRef, "Select a starting branch and its commit together.");

export const worktreeSchema = z
  .object({
    workspaceId: nonEmptyString,
    name: nonEmptyString,
    rootPath: z.string().optional(),
  })
  .and(worktreeBaseSchema);
export type WorktreePayload = z.infer<typeof worktreeSchema>;

export const worktreePathPreviewSchema = z.object({
  workspaceId: nonEmptyString,
  name: z.string(),
  rootPath: z.string().optional(),
});
export type WorktreePathPreviewPayload = z.infer<typeof worktreePathPreviewSchema>;

export const removeWorktreeSchema = z.object({
  workspaceId: nonEmptyString,
  worktreePath: nonEmptyString,
  deleteBranch: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type RemoveWorktree = z.infer<typeof removeWorktreeSchema>;

export const quickFixListProjectsSchema = z.object({
  connectionId: nonEmptyString,
});
export type QuickFixListProjects = z.infer<typeof quickFixListProjectsSchema>;

export const quickFixListRepositoriesSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
});
export type QuickFixListRepositories = z.infer<typeof quickFixListRepositoriesSchema>;

export const quickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
  repositoryId: nonEmptyString,
});
export type QuickFixListBranches = z.infer<typeof quickFixListBranchesSchema>;

export const quickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
  repositoryId: nonEmptyString,
  repositoryName: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
});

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
export type QuickFixCreate = z.infer<typeof quickFixCreateSchema>;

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

/**
 * Filters for the permission auto-approval log. Same shape as the provider
 * audit-log queries — the underlying store is the same factory.
 */
export const approvalAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  /**
   * Exclusive keyset cursors on the row id — the column the store orders by.
   * The Notification Center back-fill pages with these because a timestamp
   * window cannot page an `id DESC` ordering losslessly (see `AuditLogFilters`).
   */
  afterId: z.number().int().positive().optional(),
  beforeId: z.number().int().positive().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
  /**
   * Scope the trail to one profile. Desktop IPC only — a remote caller's scope
   * comes from the SERVER's view of its bound session (see
   * `approvalAuditLogFilters` in remote-server.ts), never from the request, so
   * accepting the field here cannot widen anyone's reach.
   */
  profileId: z.string().optional(),
});
export type ApprovalAuditLogQuery = z.infer<typeof approvalAuditLogQuerySchema>;

/**
 * Rows the user asked to forget, from the Approvals tab in the notification
 * dock. Either an explicit `ids` list or `all: true` — see `deleteEntries`
 * in base-audit-log-store.ts for why there is no "delete what matches".
 *
 * Desktop IPC only. The remote server exposes no delete route: reading the
 * trail from a phone is fine, erasing the record of a bypass that ran on the
 * desktop is not — same reasoning as `autoApprovePermissions` itself, which
 * a remote caller may not arm.
 */
export const approvalAuditLogDeleteSchema = z
  .object({
    ids: z.array(z.number().int().positive()).max(500).optional(),
    all: z.boolean().optional(),
    /** Scope the clear to one profile. Omitted means the whole installation. */
    profileId: z.string().optional(),
  })
  .refine((value) => (value.ids?.length ?? 0) > 0 || value.all === true, {
    message: "approvals:audit-log:delete requires a non-empty ids list or all: true",
  });
export type ApprovalAuditLogDelete = z.infer<typeof approvalAuditLogDeleteSchema>;

export const operationDiscardSchema = z.object({ operationId: nonEmptyString }).strict();
export type OperationDiscard = z.infer<typeof operationDiscardSchema>;

export const approvalAuditLogStatsSchema = z.object({
  from: z.string().optional(),
});
export type ApprovalAuditLogStats = z.infer<typeof approvalAuditLogStatsSchema>;

export const telegramConnectionSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    botToken: z.string().optional(),
    botTokenRef: z.string().optional(),
    chatId: z.string().optional(),
    enabled: z.boolean().optional(),
    notificationsEnabled: z.boolean().optional(),
    pollSeconds: z.number().int().min(1).max(3600).optional(),
    profileId: z.string().optional(),
    forwardKinds: z.array(z.string()).optional(),
  })
  .passthrough();
export type TelegramConnectionPayload = z.infer<typeof telegramConnectionSchema>;

// Updating delivery preferences must never create a bot, change its identity, or send a verification message.
export const telegramPreferencesSchema = telegramConnectionSchema
  .pick({
    label: true,
    enabled: true,
    notificationsEnabled: true,
    pollSeconds: true,
    profileId: true,
    forwardKinds: true,
  })
  .extend({ id: nonEmptyString })
  .strict();
export type TelegramPreferences = z.infer<typeof telegramPreferencesSchema>;

/** Provider-neutral lookup of the review provider + connection that owns a git remote (profile-filtered by the runtime). */
export const gitProviderForRemoteSchema = z
  .object({ workspaceId: z.string().optional(), remoteUrl: nonEmptyString })
  .strict();
export type GitProviderForRemote = z.infer<typeof gitProviderForRemoteSchema>;

export const taskWorkspaceCreateSchema = z.object({
  cwd: nonEmptyString,
  jiraMcpEnabled: z.boolean().optional().default(false),
  githubMcpEnabled: z.boolean().optional().default(false),
  gitlabMcpEnabled: z.boolean().optional().default(false),
  isolated: z.boolean().optional().default(false),
  description: z.string().max(TASK_BRIEF_MAX_CHARS).optional().default(""),
  parentWorkspaceId: z.string().optional(),
  maxRounds: z.number().int().min(1).max(100).optional(),
  useWorktree: z.boolean().optional(),
  worktreeBranch: z.string().optional(),
  gitRoots: z.array(z.string()).optional(),
  name: z.string().max(60).optional(),
  icon: z.string().max(4).optional(),
  color: z.string().max(20).optional(),
  notes: z.string().max(500).optional(),
  workerCommand: z.string().max(500).optional(),
  judgeCommand: z.string().max(500).optional(),
  workerProvider: providerConfigSchema.optional(),
  judgeProvider: providerConfigSchema.optional(),
  jiraIssueRefs: z
    .array(
      z.object({
        provider: z.literal("jira"),
        connectionId: nonEmptyString,
        issueId: nonEmptyString,
        issueKey: nonEmptyString,
      }),
    )
    .max(20)
    .optional(),
  jiraPreparedContext: z.object({ token: nonEmptyString, hash: nonEmptyString }).optional(),
  repoBinding: z
    .object({
      provider: z.enum(REVIEW_WORKSPACE_KINDS),
      connectionId: nonEmptyString,
      repoId: nonEmptyString,
      projectId: nonEmptyString.optional(),
      repoName: nonEmptyString,
      remoteUrl: z.string().url(),
      baseBranch: nonEmptyString,
      branch: nonEmptyString,
      checkoutMode: z.enum(["existing", "worktree"]),
    })
    .optional(),
});
export type TaskWorkspaceCreate = z.infer<typeof taskWorkspaceCreateSchema>;

export const taskWorkspaceActionSchema = z.object({
  workspaceId: nonEmptyString,
});
export type TaskWorkspaceAction = z.infer<typeof taskWorkspaceActionSchema>;

// Desktop-only (no remote route). `extra` is left out on purpose: it can carry `--mcp-config`, and the handler keeps
// whatever the task's stored config already holds.
export const taskUpdateSettingsSchema = z.object({
  workspaceId: nonEmptyString,
  workerProvider: providerConfigSchema.omit({ extra: true }).optional(),
  judgeProvider: providerConfigSchema.omit({ extra: true }).optional(),
  maxRounds: z.number().int().min(1).max(100).optional(),
});
export type TaskUpdateSettings = z.infer<typeof taskUpdateSettingsSchema>;

export const taskRejectVerdictSchema = z.object({
  workspaceId: nonEmptyString,
  feedback: z.string().min(1).max(5000),
});
export type TaskRejectVerdict = z.infer<typeof taskRejectVerdictSchema>;

export const taskResendInstructionSchema = z.object({
  workspaceId: nonEmptyString,
  role: z.enum(["worker", "judge"]),
});
export type TaskResendInstruction = z.infer<typeof taskResendInstructionSchema>;

export const taskUpdateDescriptionSchema = z.object({
  workspaceId: nonEmptyString,
  description: z.string().max(TASK_BRIEF_MAX_CHARS),
});
export type TaskUpdateDescription = z.infer<typeof taskUpdateDescriptionSchema>;

export const taskRecoveryResolveSchema = z.object({
  decisions: z.record(z.string(), z.enum(["continue", "fresh", "skip"])),
});
export type TaskRecoveryResolve = z.infer<typeof taskRecoveryResolveSchema>;

// ---------------------------------------------------------------------------
// Attached mode (Companion loop) — plan §7. Separate create channel: the
// authoritative source workspace/panel/cwd/parent/profile are ALWAYS derived
// server-side from `sourceSessionId`, never accepted from the client.
// ---------------------------------------------------------------------------

export const taskCompanionCreateSchema = z.object({
  sourceSessionId: nonEmptyString,
  // Informational only — timeout/prompt-injection-style hint for the
  // existing Primary session. Never used to change its command/model/env.
  primaryProvider: providerConfigSchema.optional(),
  companionRole: z.enum(["reviewer", "planner", "consultant", "critic"]),
  companionProvider: providerConfigSchema,
  // Full CLI command, replacing the one built from companionProvider — the
  // same escape hatch a standard task's worker/judge already has.
  companionCommand: z.string().max(500).optional(),
  focus: z.string().max(5000).optional().default(""),
  maxRounds: z.number().int().min(1).max(100).optional(),
  // Skip the "Brief ready" confirmation and start the baseline evaluation as
  // soon as the capture validates. Absent means the manual gate is kept.
  autoStartAfterCapture: z.boolean().optional(),
});
export type TaskCompanionCreate = z.infer<typeof taskCompanionCreateSchema>;

export const taskCompanionAnswerSchema = z.object({
  workspaceId: nonEmptyString,
  questionIds: z
    .array(z.string().regex(/^Q-[0-9]+$/))
    .min(1)
    .max(5),
  answer: z.string().min(1).max(5000),
});
export type TaskCompanionAnswer = z.infer<typeof taskCompanionAnswerSchema>;

export const workspaceReorderSchema = z.array(nonEmptyString);
export type WorkspaceReorder = z.infer<typeof workspaceReorderSchema>;

export const azureClosedPrCleanupSchema = z.object({ parentWorkspaceId: nonEmptyString }).strict();
export type AzureClosedPrCleanup = z.infer<typeof azureClosedPrCleanupSchema>;

export const gitHubReviewCleanupSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    confirmation: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

export const workspaceDeleteOptionsSchema = z
  .object({
    deleteFromDisk: z.boolean().optional(),
    diskPath: z.string().optional(),
  })
  .strict();
export type WorkspaceDeleteOptions = z.infer<typeof workspaceDeleteOptionsSchema>;

export const nativeWorkspaceProfileSchema = z
  .object({
    profileId: z.string().min(1).max(128),
    requestId: z.string().max(128).optional(),
  })
  .strict();
export const nativeWorkspaceDirectoryListSchema = nativeWorkspaceProfileSchema.extend({
  path: z.string().max(4096).optional(),
  query: z.string().max(256).optional(),
  sort: z.enum(["nameAsc", "nameDesc"]).optional(),
});
export const nativeWorkspaceDirectoryCreateSchema = nativeWorkspaceProfileSchema.extend({
  parentPath: z.string().min(1).max(4096),
  name: z.string().min(1).max(128),
});
export const nativeWorkspaceCreateSchema = nativeWorkspaceProfileSchema.extend({
  path: z.string().min(1).max(4096),
  name: z.string().max(120).optional(),
});
export const nativeScratchpadKeepSchema = nativeWorkspaceProfileSchema.extend({
  workspaceId: workspaceIdSchema,
  name: z.string().max(120).optional(),
  parentPath: z.string().max(4096).optional(),
  directoryName: z.string().max(128).optional(),
});
export const nativeScratchpadDiscardSchema = nativeWorkspaceProfileSchema.extend({
  workspaceId: workspaceIdSchema,
  confirmed: z.literal(true),
});

export const attentionSyncSchema = z.object({
  visibleSessionIds: z.array(z.string()).optional(),
  windowFocused: z.boolean().optional(),
  inbox: z.object({ profileId: z.string().min(1), count: z.number().int().nonnegative() }).optional(),
});
export type AttentionSync = z.infer<typeof attentionSyncSchema>;

export const notificationShowSchema = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  urgency: z.enum(["normal", "urgent"]).optional(),
  requireInteraction: z.boolean().optional(),
  /** Alert session key — dedupes identical OS popups fired by multiple windows of the same profile. */
  dedupeKey: z.string().optional(),
  /** Exact Notification Center thread to reveal when the popup is clicked. */
  sessionId: z.string().max(1000).optional(),
});
export type NotificationShow = z.infer<typeof notificationShowSchema>;

export const wsTerminalInputSchema = z.object({
  type: z.literal("terminal:input"),
  replyToSeq: z.number().int().positive().optional(),
  sessionId: nonEmptyString,
  data: z.string(),
  /**
   * Workspace whose UI the viewer typed in. Only ever a HINT — the runtime
   * validates it against the session before crediting the workspace with
   * work, so a crafted value can at worst be ignored. Needed because an
   * attached task's Primary tab is presented in the task workspace while its
   * session id still names the source workspace.
   */
  originWorkspaceId: z.string().optional(),
  /**
   * Present when `data` is a click the viewer synthesised (a tap): the pointer
   * motion to deliver first, empty when the app does not track motion. The
   * runtime sequences focus, arrival and click at the PTY.
   */
  pointerArrival: z.string().max(256).optional(),
});
export type WsTerminalInput = z.infer<typeof wsTerminalInputSchema>;

export const wsTerminalSubmitSchema = z.object({
  type: z.literal("terminal:submit"),
  sessionId: nonEmptyString,
  text: z.string(),
  originWorkspaceId: z.string().optional(),
});
export type WsTerminalSubmit = z.infer<typeof wsTerminalSubmitSchema>;

export const wsTerminalResizeSchema = terminalResizeSchema.extend({
  type: z.literal("terminal:resize"),
  sessionId: nonEmptyString,
});
export type WsTerminalResize = z.infer<typeof wsTerminalResizeSchema>;

// The complete set of terminal sessions a remote client currently renders.
// Resending the same set is idempotent; an empty set means "render nothing".
// Bounded generously here; the server applies its own runtime cap as well.
export const wsTerminalSubscribeSchema = z.object({
  type: z.literal("terminal:subscribe"),
  sessionIds: z.array(nonEmptyString).max(256),
  // Ids of `sessionIds` to replay again even though this socket already streams
  // them — the client lost its proof of having rendered them. Ignored for an id
  // the same message does not subscribe.
  replay: z.array(nonEmptyString).max(256).optional(),
  // Present (even empty) when the client can append a delta replay: what it already shows, per id.
  // A malformed value only loses the savings, never the subscription.
  have: z
    .array(
      z.object({
        sessionId: nonEmptyString,
        epoch: z.string().min(1).max(64),
        seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      }),
    )
    .max(256)
    .optional()
    .catch([]),
});
export type WsTerminalSubscribe = z.infer<typeof wsTerminalSubscribeSchema>;

// Page-side timing of one connection's first parsed replay. Durations and sizes only.
const timingMs = z.number().int().min(0).max(86_400_000);
export const wsClientTerminalTimingSchema = z.object({
  type: z.literal("client:terminal-timing"),
  reconnect: z.boolean(),
  delta: z.boolean(),
  chars: z.number().int().min(0).max(10_000_000),
  pageMs: timingMs,
  openMs: timingMs,
  subscribeMs: timingMs.optional(),
  replayMs: timingMs,
  parsedMs: timingMs,
});

// The complete set of slim-core DETAIL resources a remote client currently
// renders (git panes, docker pane, provider inbox/review panes across every
// visible grid cell). Analogous to terminal:subscribe: the client sends the
// whole set, the server pushes resource:invalidate for changed/new ones.
export const wsResourceInterestSchema = z.object({
  type: z.literal("resource:interest"),
  resources: z.array(nonEmptyString).max(256),
});
export type WsResourceInterest = z.infer<typeof wsResourceInterestSchema>;

// Per-pane Git checkout interest. Unlike resource:interest (which identifies
// only a workspace for remote detail invalidation), this carries the selected
// repository root and is owned by the server socket that sent it.
export const wsGitInterestSchema = z.object({
  type: z.literal("git:interest"),
  viewId: nonEmptyString.max(200),
  workspaceId: nonEmptyString.max(512),
  rootPath: z.string().max(4096).default(""),
  scope: z.enum(["summary", "detail"]).default("detail"),
  active: z.boolean(),
  generation: z.number().int().nonnegative(),
});
export type WsGitInterest = z.infer<typeof wsGitInterestSchema>;

// Client → server over the WS socket: keystrokes/resizes for a docker exec
// shell session. Mirrors wsTerminalInputSchema/wsTerminalResizeSchema above —
// a docker shell is a PTY-like stream just like a regular terminal, and
// write/resize are per-keystroke frequent, so they ride the socket instead of
// an HTTP POST per keystroke. `data`/cols/rows caps match the existing IPC-side
// dockerShellWriteSchema/dockerShellResizeSchema above.
export const wsDockerShellWriteSchema = z.object({
  type: z.literal("docker:shell:write"),
  sessionId: nonEmptyString,
  data: z.string().max(1024 * 1024),
});
export type WsDockerShellWrite = z.infer<typeof wsDockerShellWriteSchema>;

export const wsDockerShellResizeSchema = z.object({
  type: z.literal("docker:shell:resize"),
  sessionId: nonEmptyString,
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});
export type WsDockerShellResize = z.infer<typeof wsDockerShellResizeSchema>;

export const fileSearchSchema = z.object({
  rootPath: z.string().min(1),
  session: z.string().min(1).max(80),
  action: z.enum(["start", "next", "cancel"]),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  query: z.string().max(512).default(""),
  recent: z.array(z.string().max(4096)).max(20).default([]),
});
export type FileSearch = z.input<typeof fileSearchSchema>;

export const fileContentSearchSchema = z.object({
  rootPath: z.string().min(1),
  query: z.string().min(1).max(512),
  regex: z.boolean().default(false),
  caseSensitive: z.boolean().default(false),
  glob: z.string().max(256).default(""),
});
export type FileContentSearch = z.input<typeof fileContentSearchSchema>;

export const fileListSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string(),
});
export type FileList = z.infer<typeof fileListSchema>;

export const fileReadSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
});
export type FileRead = z.infer<typeof fileReadSchema>;

export const filePreviewSchema = fileReadSchema.extend({ quickView: z.boolean().optional() });

export const fileWriteSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  content: z.string(),
  expectedMtimeMs: z.number().finite().optional(),
});
export type FileWrite = z.infer<typeof fileWriteSchema>;

export const fileCreateSchema = z.object({
  rootPath: z.string().min(1),
  parentPath: z.string(),
  name: z.string().min(1),
});
export type FileCreate = z.infer<typeof fileCreateSchema>;

export const fileRenameSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  newName: z.string().min(1),
});
export type FileRename = z.infer<typeof fileRenameSchema>;

export const fileDeleteSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
});
export type FileDelete = z.infer<typeof fileDeleteSchema>;

export const fileGitIgnoreSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  isDirectory: z.boolean().optional(),
});
export type FileGitIgnore = z.infer<typeof fileGitIgnoreSchema>;

export const fileMoveSchema = z.object({
  rootPath: z.string().min(1),
  fromPath: z.string().min(1),
  toPath: z.string().min(1),
});
export type FileMove = z.infer<typeof fileMoveSchema>;

export const fileGitStatusSchema = z.object({
  rootPath: z.string().min(1),
  includeIgnored: z.boolean().optional(),
});
export type FileGitStatus = z.infer<typeof fileGitStatusSchema>;

export const fileGitRefsSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().optional(),
});
export type FileGitRefs = z.infer<typeof fileGitRefsSchema>;

export const fileGitDiffSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  source: z.enum(["head", "staged", "commit", "branch", "tag", "range"]).default("head"),
  revisionRef: z.string().optional(),
  baseRef: z.string().optional(),
  targetRef: z.string().optional(),
  basePath: z.string().min(1).optional(),
});
export type FileGitDiff = z.infer<typeof fileGitDiffSchema>;

export const fileCommitFilesSchema = z.object({
  rootPath: z.string().min(1),
  hash: z.string().min(1),
});
export type FileCommitFiles = z.infer<typeof fileCommitFilesSchema>;

export const fileCommitDiffSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  hash: z.string().min(1),
});
export type FileCommitDiff = z.infer<typeof fileCommitDiffSchema>;

/** `dialog:browse-paths` — desktop-only native picker for upload sources. */
export const browsePathsSchema = z
  .object({
    title: z.string().max(200).optional(),
    defaultPath: z.string().max(4096).optional(),
    files: z.boolean().optional(),
    directories: z.boolean().optional(),
  })
  .strict();
export type BrowsePaths = z.infer<typeof browsePathsSchema>;

// ------- Workspace grid schemas -------

const workspaceGridLayoutSchema = z.enum(["cols", "rows", "top-split", "left-split", "grid"]);

export const workspaceGridEnableSchema = z.object({
  layout: workspaceGridLayoutSchema,
  workspaceIds: z.array(z.string().nullable()).optional(),
});
export type WorkspaceGridEnable = z.infer<typeof workspaceGridEnableSchema>;

export const workspaceGridSetLayoutSchema = z.object({
  layout: workspaceGridLayoutSchema,
});
export type WorkspaceGridSetLayout = z.infer<typeof workspaceGridSetLayoutSchema>;

export const workspaceGridSetCellSchema = z.object({
  cellIndex: z.number().int().min(0).max(3),
  workspaceId: z.string().nullable(),
});
export type WorkspaceGridSetCell = z.infer<typeof workspaceGridSetCellSchema>;

export const workspaceGridSwapCellsSchema = z.object({
  a: z.number().int().min(0).max(3),
  b: z.number().int().min(0).max(3),
});
export type WorkspaceGridSwapCells = z.infer<typeof workspaceGridSwapCellsSchema>;
export const attachmentWorkspaceSchema = z.object({ workspaceId: workspaceIdSchema });
export const attachmentWorkspaceDeleteSchema = attachmentWorkspaceSchema.extend({
  transferId: z.string().uuid(),
  name: z.string().min(1),
});

// ----------------------------------------

/**
 * The grants the pairing dialog may hand out.
 *
 * A closed enum, not `z.string()`: these values become the device's `capabilities`, and the
 * desktop's COMMAND_POLICY table decides which one each command type requires. A free-form string
 * here could only ever be a grant that matches nothing — which reads on screen as "this device may
 * do X" while denying every X (review 2 §P0.3). It is duplicated from `MobileCapability` in
 * shared/types/state.ts rather than derived, because zod needs a value and that is a type; the two
 * are pinned together by `ipc-schemas.test.ts`.
 */
export const mobileCapabilitySchema = z.enum([
  "notifications",
  "status.read",
  "task.control",
  "task.destructive",
  "review.start",
  "remote.request",
  "remote.webSession",
]);

/** `mobile:pairing:create` payload (plan §5.2/§10.5) — the allowlist/capabilities the user picks in the "Pair device" dialog. */
export const mobileCreatePairingInvitationSchema = z.object({
  profileAllowlist: z.array(nonEmptyString).min(1),
  capabilities: z.array(mobileCapabilitySchema).min(1),
});
export type MobileCreatePairingInvitation = z.infer<typeof mobileCreatePairingInvitationSchema>;

/** `mobile:device:rename` payload — desktop-local display label only. */
export const mobileRenameDeviceSchema = z.object({
  deviceId: nonEmptyString,
  label: z.string().min(1).max(60),
});
export type MobileRenameDevice = z.infer<typeof mobileRenameDeviceSchema>;

/**
 * `mobile:device:reject` payload (review 3 §P0.1).
 *
 * The reason is a closed enum, not free text: it is written to the durable audit log and shown to a
 * human during an incident, so a renderer must not be able to put arbitrary strings there.
 */
export const mobileRejectDeviceSchema = z.object({
  deviceId: nonEmptyString,
  reason: z.enum(["sas-mismatch", "dialog-dismissed", "key-proof-failed", "grant-mismatch", "timeout"]),
});
export type MobileRejectDevice = z.infer<typeof mobileRejectDeviceSchema>;

/** `mobile:device:update-allowlist` payload (plan §10.5 "update device capabilities/profile allowlist"). */
export const mobileUpdateDeviceAllowlistSchema = z.object({
  deviceId: nonEmptyString,
  capabilities: z.array(mobileCapabilitySchema).optional(),
  profileAllowlist: z.array(nonEmptyString).optional(),
  excludedProfileIds: z.array(nonEmptyString).optional(),
});
export type MobileUpdateDeviceAllowlist = z.infer<typeof mobileUpdateDeviceAllowlistSchema>;

/** Desktop-only, reversible gate for a paired phone's remote UI access. */
export const mobileSetRemoteUiPausedSchema = z.object({
  deviceId: nonEmptyString,
  paused: z.boolean(),
});
export type MobileSetRemoteUiPaused = z.infer<typeof mobileSetRemoteUiPausedSchema>;

/** `mobile:audit-log:query` payload — mirrors azureAuditLogQuerySchema's shape, scoped to MobileAuditLogFilters' fields. */
export const mobileAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  deviceId: z.string().optional(),
  action: z.string().optional(),
  status: z.enum(["success", "failure"]).optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type MobileAuditLogQuery = z.infer<typeof mobileAuditLogQuerySchema>;

// ----------------------------------------

/**
 * Body of the unauthenticated `POST /api/mobile/session/bootstrap` route
 * (remote-server.ts, plan §9.2/§10.6). The ticket IS the auth — no session
 * cookie or master token is required to call this route — so both fields
 * are validated as plain non-empty strings; the actual device/pair/profile
 * identity is read from the consumed ticket record, never trusted from here.
 */
export const mobileSessionBootstrapSchema = z.object({
  ticketId: nonEmptyString,
  secret: nonEmptyString,
});
export const mobileAttachmentEnvelopeSchema = z.object({
  version: z.literal(1),
  requestId: z.string().uuid(),
  pairId: z.string().min(1).max(256),
  sourceDeviceId: z.string().min(1).max(256),
  targetDeviceId: z.string().min(1).max(256),
  sessionKeyVersion: z.number().int().positive(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  nonce: z.string().min(16).max(32),
  ciphertext: z
    .string()
    .min(22)
    .max(8 * 1024 * 1024),
});
const attachmentOperationTimes = {
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
};
const attachmentWorkspacePayload = { workspaceId: workspaceIdSchema };
const attachmentTransferPayload = { ...attachmentWorkspacePayload, transferId: z.string().uuid() };
const attachmentB64Url = z
  .string()
  .min(1)
  .max(1024 * 1024 * 2)
  .regex(/^[A-Za-z0-9_-]+={0,2}$/);
export const mobileAttachmentOperationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("attachment.begin"),
      payload: z
        .object({
          ...attachmentWorkspacePayload,
          name: z.string().min(1).max(180),
          size: z
            .number()
            .int()
            .min(0)
            .max(25 * 1024 * 1024),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          idempotencyKey: z.string().min(1).max(256).optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.chunk"),
      payload: z
        .object({ ...attachmentTransferPayload, offset: z.number().int().nonnegative(), data: attachmentB64Url })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.status"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.finish"),
      payload: z
        .object({
          ...attachmentTransferPayload,
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.cancel"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.list"),
      payload: z.object(attachmentWorkspacePayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.delete"),
      payload: z
        .object({ ...attachmentWorkspacePayload, transferId: z.string().uuid(), name: z.string().min(1) })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
]);
export type MobileSessionBootstrap = z.infer<typeof mobileSessionBootstrapSchema>;

// ----------------------------------------
//
// ACCOUNT (plan §8.2, and the passwordless revision's §8 Fáze 3). Every one of these is
// DESKTOP-ONLY, including for the remote web renderer: `remote-server.ts` routes none of them and
// `src/transport.test.ts` lists them in `KNOWN_DESKTOP_ONLY_METHODS`. Signing in, paying and revoking
// are acts that belong at the machine whose consequences they land on.
//
// THERE IS NO PASSWORD FIELD ANY MORE, anywhere in this stack. What replaced it is an address and,
// for the manual fallback, the text of a sign-in link — and the link is the one payload here that
// carries a live credential, which is why it has its own schema, its own bound, and an explicit
// redaction test in `logger-redaction.test.ts`.
//
// NOTHING LOGS AN IPC PAYLOAD. `withOperationPromise` carries an `opId` and no arguments, and
// `validateIpc` names the CHANNEL rather than echoing what failed to parse — which matters most
// exactly here, because a link that failed validation is still a link (plan §8, Fáze 3: "Auth IPC
// nesmí logovat celý payload, ani když Zod validace selže").

const accountEmail = z.string().min(3).max(320);

export const accountEmailSchema = z.object({ email: accountEmail });
export type AccountEmail = z.infer<typeof accountEmailSchema>;

/**
 * `account:sign-in:start` — one address, one pinned purpose, and the operand of the one purpose that
 * has one.
 *
 * THE PURPOSE IS AN ENUM AND NOT FREE TEXT: it decides what happens once an identity is proved, and
 * the renderer names which of a closed set it wants rather than describing an action.
 */
export const accountSignInStartSchema = z
  .object({
    email: accountEmail,
    purpose: z.enum([
      "enrol",
      "enrol-with-trial",
      // The TRIAL ALONE, on a machine that is already registered — the resume of a half-finished
      // onboarding (follow-up F06). It is a purpose rather than a flag because it decides what
      // happens after the identity is proved, exactly like the others.
      "trial",
      "recover-uid",
      "reauth",
      "checkout",
      "portal",
      "change-email",
      "delete-account",
      "signout-installation",
      // A revocation whose local recent-auth window had already lapsed (plan §7/C2). Carries the
      // packed revoke target the same way `checkout` carries an offer id — see `account-manager.ts`'s
      // `decodeRevokeTarget` and `SettingsAccountTab.vue`'s `revokeOrReauth`.
      "revoke-device",
    ]),
    offerId: z.string().min(1).max(128).optional(),
    confirmationPhrase: z.string().max(64).optional(),
    // STRICT, so a field this channel does not have is a refusal rather than a silently dropped one.
    // Zod's default is to strip, which would let two builds of the renderer disagree about what a
    // request said while both were accepted.
  })
  .strict();
export type AccountSignInStart = z.infer<typeof accountSignInStartSchema>;

const bootstrapErrorOutputSchema = z
  .object({
    stage: z.enum(["fetch", "verify", "persist"]),
    category: z.enum([
      "dns",
      "timeout",
      "connection-refused",
      "connection-reset",
      "tls",
      "http",
      "redirect",
      "invalid-response",
      "verification",
      "not-configured",
      "storage",
      "network",
      "cancelled",
    ]),
    code: z.string().max(64).optional(),
    status: z.number().int().min(100).max(599).optional(),
    url: z.string().max(2048).optional(),
    retryAfterMs: z.number().finite().min(0).max(3_600_000).optional(),
    refusal: z
      .enum([
        "unsupported-version",
        "unknown-key",
        "bad-signature",
        "wrong-environment",
        "epoch-not-newer",
        "not-yet-valid",
        "insecure-endpoint",
        "malformed",
        "not-configured",
      ])
      .optional(),
    message: z.string().min(1).max(500),
  })
  .strict();

export const onlineBootstrapStateOutputSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("idle") }).strict(),
  z
    .object({
      phase: z.literal("downloading"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
    })
    .strict(),
  z
    .object({
      phase: z.literal("failed"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      phase: z.literal("cache-warning"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
]);

/**
 * Validates the new dynamic bootstrap substate while preserving the account DTO's existing fields.
 * If a future or malformed bootstrap field is present, omit that field so the rest of Account stays
 * usable; never forward unchecked server or network text to a renderer.
 */
export function sanitizeAccountUiStateOutput(value: unknown): AccountUiState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid account state output");
  }
  const state = value as Record<string, unknown>;
  if (state.onlineBootstrap === undefined) return state as unknown as AccountUiState;
  const onlineBootstrap = onlineBootstrapStateOutputSchema.safeParse(state.onlineBootstrap);
  if (onlineBootstrap.success) return { ...state, onlineBootstrap: onlineBootstrap.data } as unknown as AccountUiState;
  const { onlineBootstrap: _invalidBootstrapState, ...safeState } = state;
  return safeState as unknown as AccountUiState;
}

/**
 * `account:sign-in:link` — the whole link, pasted out of a mail client.
 *
 * The ONE payload in this file that carries a live credential. It is bounded before anything parses
 * it, it reaches exactly one backend method, and it is never broadcast, stored or logged. The parser
 * that reads it (`authlink-config.ts`) never fetches the URL it was given.
 */
export const accountSignInLinkSchema = z.object({ link: z.string().min(1).max(4096) }).strict();
export type AccountSignInLink = z.infer<typeof accountSignInLinkSchema>;

/**
 * `account:enrol` — `recover-uid` is the same-key re-enrolment after a lost installation token.
 *
 * The value is spelled EXACTLY as the generated server contract spells it. It used to be `recover`
 * all the way down this stack, and the server's `InstallationRegistrationRequestSchema` accepts only
 * `register` or `recover-uid` — so the one path that exists for a desktop that lost its refresh token
 * was refused as a malformed request against a correct backend.
 */
export const accountEnrolSchema = z.object({
  mode: z.enum(["register", "recover-uid"]).default("register"),
  /**
   * Pair ids this desktop already knows about, as LOCATOR HINTS only.
   *
   * The server re-reads each pair's `publicMeta` and accepts one only when its recorded desktop uid
   * is the challenge's own; a client-supplied id is never authority. Bounded, because an unbounded
   * hint list is an unbounded read somebody else pays for.
   */
  pairHints: z.array(nonEmptyString).max(32).optional(),
});
export type AccountEnrol = z.infer<typeof accountEnrolSchema>;

/** `account:recovery-refused:dismiss` — what the owner chose after a restore was refused. */
export const accountRecoveryAnswerSchema = z.object({ answer: z.enum(["register", "back"]) }).strict();
export type AccountRecoveryAnswer = z.infer<typeof accountRecoveryAnswerSchema>;

/** `account:checkout` — an opaque catalog offer id, never a provider price. */
export const accountCheckoutSchema = z.object({ offerId: nonEmptyString });
export type AccountCheckout = z.infer<typeof accountCheckoutSchema>;

/** `account:checkout:copy` — identifies which offer to copy; the URL never crosses IPC. */
export const accountCheckoutCopySchema = z.object({ offerId: nonEmptyString });

export const accountRevokeSchema = z.object({
  kind: z.enum(["installation", "mobile-device", "pair", "account-wide"]),
  targetId: nonEmptyString.optional(),
});
export type AccountRevoke = z.infer<typeof accountRevokeSchema>;

export const accountNoticeAckSchema = z.object({ noticeId: nonEmptyString });
export type AccountNoticeAck = z.infer<typeof accountNoticeAckSchema>;

/**
 * `account:sign-out` — `disconnect` is the deliberate second act.
 *
 * Sign-out is an online revocation: while this machine still has pairings or a live relay session
 * the UI offers "cancel" or "disconnect this installation", and only the second one proceeds. A
 * boolean the renderer must set explicitly is what stops a stray click disconnecting somebody's
 * phones.
 */
export const accountSignOutSchema = z.object({ disconnect: z.boolean() });
export type AccountSignOut = z.infer<typeof accountSignOutSchema>;

/**
 * `account:diagnostics:submit` / `account:diagnostics:export` — the note, and nothing else.
 *
 * The REPORT is not a payload: it is assembled in the main process from this installation's own
 * bounded log. A renderer that could hand over the entries would be a renderer that could put
 * anything in a document destined for the control plane, which is the opposite of what a redacted,
 * closed-vocabulary log is for. The note is the one thing the user actually wrote, bounded to the
 * same length the server keeps.
 */
export const accountDiagnosticsSchema = z.object({ note: z.string().max(500).optional() });
export type AccountDiagnostics = z.infer<typeof accountDiagnosticsSchema>;

/** `account:delete` — the phrase is compared server-side; nothing here is a confirmation on its own. */
export const accountDeleteSchema = z.object({ confirmationPhrase: z.string().min(1).max(64) });
export type AccountDelete = z.infer<typeof accountDeleteSchema>;

export const remoteClientTargetActivateSchema = z
  .object({
    profileId: z.string().min(1),
    workspaceId: z.string().min(1),
  })
  .strict();
export type RemoteClientTargetActivate = z.infer<typeof remoteClientTargetActivateSchema>;

// ----------------------------------------

export function validateIpc<T extends z.ZodTypeAny>(schema: T, payload: unknown, channel: string): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`IPC validation failed on '${channel}': ${issues}`);
  }
  return result.data as z.infer<T>;
}
