import { z } from "zod";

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
