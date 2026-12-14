import { z } from "zod";

export const gitLabIssueBodyLimit = 40_000;
export const gitLabIssueCommentLimit = 4_000;
export const gitLabIssueTitleLimit = 256;

export interface GitLabIssueProject {
  id: number;
  name: string;
  fullName: string;
  webUrl: string;
  defaultBranch?: string;
  canWrite: boolean;
}

export interface GitLabIssueAssignee {
  id: number;
  username: string;
  name: string;
}

export interface GitLabIssue {
  provider: "gitlab";
  connectionId: string;
  projectId: number;
  project: string;
  id: number;
  iid: number;
  title: string;
  description: string;
  state: "opened" | "closed";
  webUrl: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  author?: string;
  assignees: Array<{ id: number; username: string; name: string }>;
  labels: string[];
  confidential: boolean;
  permissions: {
    edit: boolean;
    comment: boolean;
    internalNote: boolean;
    assign: boolean;
    label: boolean;
    close: boolean;
    reopen: boolean;
  };
}

export interface GitLabIssueNote {
  id: number;
  author: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  system: boolean;
  internal: boolean;
}

export interface GitLabIssueSearchResult {
  issues: GitLabIssue[];
  partial: boolean;
  nextPage?: number;
}

export interface GitLabIssueDetail {
  issue: GitLabIssue;
  notes: GitLabIssueNote[];
  notesPartial: boolean;
}

export interface GitLabIssueWorkspaceLink {
  workspaceId: string;
  connectionId: string;
  projectId: number;
  iid: number;
  expectedUpdatedAt: string;
}

export interface GitLabIssueWorkspaceUnlink {
  workspaceId: string;
  connectionId: string;
  projectId: number;
  iid: number;
  expectedSource: {
    origin: string;
    projectPath: string;
    accountIdentity: string;
    accountFingerprint: string;
  };
}

export function canLinkGitLabIssueToWorkspace(workspace: {
  kind: string;
  gitRoots?: string[];
  review?: unknown;
  quickfix?: unknown;
}): boolean {
  return (
    !["group", "docker", "github", "azure", "gitlab", "jira", "jira-board", "automation"].includes(workspace.kind) &&
    Boolean(workspace.gitRoots?.length || workspace.review || workspace.quickfix)
  );
}

export function parseGitLabIssueTarget(
  reference: string,
  hostUrl: string,
): { projectPath: string; iid: number } | null {
  const value = reference.trim();
  const pathRef = /^([^#]+)#([1-9]\d*)$/u.exec(value);
  if (pathRef && validIssueTarget(pathRef[1], Number(pathRef[2]))) {
    return { projectPath: pathRef[1], iid: Number(pathRef[2]) };
  }
  try {
    const url = new URL(value);
    const configuredHost = new URL(hostUrl);
    const prefix = configuredHost.pathname.replace(/\/+$/u, "");
    if (
      url.origin !== configuredHost.origin ||
      url.username ||
      url.password ||
      (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))
    )
      return null;
    const relativePath = prefix ? url.pathname.slice(prefix.length) : url.pathname;
    const decoded = decodeURIComponent(relativePath);
    const match = /^\/(.+?)\/(?:-\/)?(?:issues|work_items)\/([1-9]\d*)\/?$/u.exec(decoded);
    if (!match || !validIssueTarget(match[1], Number(match[2]))) return null;
    return { projectPath: match[1], iid: Number(match[2]) };
  } catch {
    return null;
  }
}

function validIssueTarget(path: string, iid: number): boolean {
  const parts = path.split("/");
  return (
    Number.isSafeInteger(iid) &&
    iid > 0 &&
    parts.length >= 2 &&
    parts.every((part) => /^[\w.-]+$/u.test(part) && part !== "." && part !== "..")
  );
}

/** Parse a project-local GitLab issue reference or same-instance issue URL. */
export function parseGitLabIssueReference(reference: string, hostUrl: string, projectPath: string): number | null {
  const short = /^#?([1-9]\d*)$/u.exec(reference.trim());
  if (short) return Number.isSafeInteger(Number(short[1])) ? Number(short[1]) : null;
  const target = parseGitLabIssueTarget(reference, hostUrl);
  return target?.projectPath.toLowerCase() === projectPath.toLowerCase() ? target.iid : null;
}

const id = z.number().int().positive();
const connectionId = z.string().trim().min(1).max(128);
const search = z.string().trim().max(256).optional();

export const gitLabIssueProjectsSchema = z.object({ connectionId, search });
export type GitLabIssueProjects = z.infer<typeof gitLabIssueProjectsSchema>;

export const gitLabIssueAssigneesSchema = z.object({ connectionId, projectId: id, search });
export type GitLabIssueAssignees = z.infer<typeof gitLabIssueAssigneesSchema>;

export const gitLabIssueSearchSchema = z
  .object({
    connectionId,
    projectId: id.optional(),
    search,
    ref: z.string().trim().max(256).optional(),
    state: z.enum(["opened", "closed", "all"]).optional(),
    labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
    assigneeId: id.optional(),
    confidential: z.boolean().optional(),
    page: z.number().int().positive().max(1000).optional(),
  })
  .refine((value) => value.projectId || (value.search?.length ?? 0) >= 2 || value.ref, {
    message: "Choose a project or enter a GitLab issue search.",
  });
export type GitLabIssueSearch = z.infer<typeof gitLabIssueSearchSchema>;

export const gitLabIssueRefSchema = z.object({ connectionId, projectId: id, iid: id });
export type GitLabIssueRef = z.infer<typeof gitLabIssueRefSchema>;

export const gitLabIssueCreateSchema = z.object({
  connectionId,
  projectId: id,
  title: z.string().trim().min(1).max(gitLabIssueTitleLimit),
  description: z.string().max(gitLabIssueBodyLimit).optional(),
  labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
  assigneeIds: z.array(id).max(20).optional(),
  confidential: z.boolean().optional(),
});
export type GitLabIssueCreate = z.infer<typeof gitLabIssueCreateSchema>;

export const gitLabIssueUpdateSchema = z
  .object({
    connectionId,
    projectId: id,
    iid: id,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    title: z.string().trim().min(1).max(gitLabIssueTitleLimit).optional(),
    description: z.string().max(gitLabIssueBodyLimit).optional(),
    labels: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
    assigneeIds: z.array(id).max(20).optional(),
    confidential: z.boolean().optional(),
  })
  .refine(
    (value) =>
      [value.title, value.description, value.labels, value.assigneeIds, value.confidential].some(
        (item) => item !== undefined,
      ),
    {
      message: "At least one issue field must be updated.",
    },
  );
export type GitLabIssueUpdate = z.infer<typeof gitLabIssueUpdateSchema>;

export const gitLabIssueCommentSchema = z.object({
  connectionId,
  projectId: id,
  iid: id,
  body: z.string().trim().min(1).max(gitLabIssueCommentLimit),
  internal: z.boolean().optional(),
});
export type GitLabIssueComment = z.infer<typeof gitLabIssueCommentSchema>;

export const gitLabIssueStatusSchema = z.object({
  connectionId,
  projectId: id,
  iid: id,
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  action: z.enum(["close", "reopen"]),
});
export type GitLabIssueStatus = z.infer<typeof gitLabIssueStatusSchema>;

/** One local file is uploaded per request so a failed network write can be marked uncertain without replaying it. */
export const gitLabIssueAttachmentMaxBytes = 10 * 1024 * 1024;
export const gitLabIssueAttachmentUploadSchema = z
  .object({
    connectionId,
    projectId: id,
    iid: id,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    fileName: z.string().trim().min(1).max(255),
    mediaType: z.string().trim().max(128).optional(),
    dataBase64: z
      .string()
      .min(4)
      .max(Math.ceil(gitLabIssueAttachmentMaxBytes / 3) * 4),
  })
  .strict();
export type GitLabIssueAttachmentUpload = z.infer<typeof gitLabIssueAttachmentUploadSchema>;

export interface GitLabIssueAttachmentUploadResult {
  /** Markdown reference returned by GitLab, scoped to the project selected for this upload. */
  markdown: string;
  /** Canonical project upload page URL, suitable for showing or opening in the browser. */
  url: string;
  fileName: string;
}

export const gitLabIssueWorkspaceLinkSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(200),
    connectionId,
    projectId: id,
    iid: id,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type GitLabIssueWorkspaceLinkRequest = z.infer<typeof gitLabIssueWorkspaceLinkSchema>;

export const gitLabIssueWorkspaceUnlinkSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(200),
    connectionId,
    projectId: id,
    iid: id,
    expectedSource: z
      .object({
        origin: z.string().url().max(1000),
        projectPath: z.string().trim().min(1).max(500),
        accountIdentity: z.string().trim().min(1).max(500),
        accountFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
  })
  .strict();
export type GitLabIssueWorkspaceUnlinkRequest = z.infer<typeof gitLabIssueWorkspaceUnlinkSchema>;
