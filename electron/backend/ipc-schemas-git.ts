import { z } from "zod";
import { worktreeAgentSchema } from "../shared/worktree-agent.js";
import {
  nonEmptyString,
  safeGitRef,
  worktreeBranch,
  commitHashString,
  stashRefString,
  safeDateExpr,
  safeRepoPath,
  safeAuthorPattern,
} from "./ipc-schemas-primitives.js";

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
export const gitWorktreeStatusesSchema = gitWorktreePlanSchema.omit({ targetBranch: true });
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
export type GitWorktreeStatusesPayload = z.infer<typeof gitWorktreeStatusesSchema>;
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
    agent: worktreeAgentSchema.optional(),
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

/** Provider-neutral lookup of the review provider + connection that owns a git remote (profile-filtered by the runtime). */
export const gitProviderForRemoteSchema = z
  .object({ workspaceId: z.string().optional(), remoteUrl: nonEmptyString })
  .strict();
export type GitProviderForRemote = z.infer<typeof gitProviderForRemoteSchema>;
