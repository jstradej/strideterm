import path from "node:path";
import { createHash } from "node:crypto";
import { isGitLabRequestError } from "./gitlab-api.js";
import { isAmbiguousSendError } from "./gitlab-publish.js";
import type { GitLabIssueWorkspaceSource } from "../shared/types/state.js";
import type {
  GitLabIssue,
  GitLabIssueAttachmentUpload,
  GitLabIssueAttachmentUploadResult,
  GitLabIssueComment,
  GitLabIssueCreate,
  GitLabIssueDetail,
  GitLabIssueNote,
  GitLabIssueProject,
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueRef,
  GitLabIssueSearch,
  GitLabIssueSearchResult,
  GitLabIssueStatus,
  GitLabIssueUpdate,
  GitLabIssueWorkspaceLinkRequest,
} from "../shared/gitlab-issues.js";
import { gitLabIssueAttachmentMaxBytes } from "../shared/gitlab-issues.js";
import { parseGitLabIssueReference, parseGitLabIssueTarget } from "../shared/gitlab-issues.js";
import { matchesGitLabProjectFilters as matchesProjectFilters } from "../shared/gitlab-host.js";
import { type GitLabManagerConnection, type Raw } from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export function gitLabIssue(this: GitLabManager, raw: Raw, connectionId: string, project: Raw): GitLabIssue {
  if (
    Number(raw.project_id) !== Number(project.id) ||
    !Number.isSafeInteger(Number(raw.iid)) ||
    !Number.isSafeInteger(Number(raw.id)) ||
    !["opened", "closed"].includes(String(raw.state))
  ) {
    throw new Error("GitLab returned an issue outside the selected project.");
  }
  const access = Math.max(
    Number(project.permissions?.project_access?.access_level || 0),
    Number(project.permissions?.group_access?.access_level || 0),
  );
  const userPermissions = raw.user_permissions || {};
  const storedConnection = this.findConnection(connectionId);
  const projectPath = String(project.path_with_namespace || "");
  if (
    !storedConnection?.hostUrl ||
    parseGitLabIssueReference(String(raw.web_url || ""), String(storedConnection.hostUrl), projectPath) !==
      Number(raw.iid)
  ) {
    throw new Error("GitLab returned an issue URL outside the selected project.");
  }
  const authored = String(raw.author?.id || "") === String(storedConnection?.currentUserId || "");
  const tokenScopes = (storedConnection as Raw | null)?.token?.scopes;
  const hasWriteScope = !Array.isArray(tokenScopes) || tokenScopes.includes("api");
  const guest = access >= 10;
  const planner = access >= 15;
  const reporter = access >= 20;
  const activeProject = project.archived !== true;
  return {
    provider: "gitlab",
    connectionId,
    projectId: Number(project.id),
    project: String(project.path_with_namespace || ""),
    id: Number(raw.id),
    iid: Number(raw.iid),
    title: String(raw.title || ""),
    description: String(raw.description || ""),
    state: raw.state === "closed" ? "closed" : "opened",
    webUrl: String(raw.web_url || ""),
    createdAt: String(raw.created_at || ""),
    updatedAt: String(raw.updated_at || ""),
    ...(raw.closed_at ? { closedAt: String(raw.closed_at) } : {}),
    ...(raw.author?.username ? { author: String(raw.author.username) } : {}),
    assignees: (Array.isArray(raw.assignees) ? raw.assignees : raw.assignee ? [raw.assignee] : [])
      .filter((user: Raw) => Number.isSafeInteger(Number(user.id)) && Number(user.id) > 0)
      .map((user: Raw) => ({
        id: Number(user.id),
        username: String(user.username || ""),
        name: String(user.name || user.username || ""),
      })),
    labels: Array.isArray(raw.labels) ? raw.labels.map(String) : [],
    confidential: raw.confidential === true,
    permissions: {
      edit:
        activeProject &&
        hasWriteScope &&
        (typeof userPermissions.update_issue === "boolean"
          ? userPermissions.update_issue
          : reporter || (guest && authored)),
      comment:
        activeProject &&
        hasWriteScope &&
        (typeof userPermissions.create_note === "boolean" ? userPermissions.create_note : guest),
      internalNote: activeProject && hasWriteScope && planner,
      assign: activeProject && hasWriteScope && reporter,
      label: activeProject && hasWriteScope && reporter,
      close: activeProject && hasWriteScope && reporter,
      reopen: activeProject && hasWriteScope && reporter,
    },
  };
}

export function assertCanWriteProjectIssues(
  this: GitLabManager,
  project: Raw,
  connection: GitLabManagerConnection,
): void {
  const access = Math.max(
    Number(project.permissions?.project_access?.access_level || 0),
    Number(project.permissions?.group_access?.access_level || 0),
  );
  const tokenScopes = (connection as Raw).token?.scopes;
  if (project.archived === true || access < 10 || (Array.isArray(tokenScopes) && !tokenScopes.includes("api"))) {
    throw new Error("This GitLab account does not have permission to change issues in that project.");
  }
}

export function assertIssueNoteTarget(this: GitLabManager, note: Raw, issue: GitLabIssue): void {
  if (
    (note.noteable_type !== undefined && note.noteable_type !== "Issue") ||
    (note.noteable_id !== undefined && Number(note.noteable_id) !== issue.id) ||
    (note.issue_iid !== undefined && Number(note.issue_iid) !== issue.iid) ||
    !Number.isSafeInteger(Number(note.id)) ||
    Number(note.id) <= 0
  ) {
    throw new Error("GitLab returned a note outside the selected issue.");
  }
}

export async function buildGitLabIssueWorkspaceSource(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  issue: GitLabIssue,
): Promise<GitLabIssueWorkspaceSource> {
  const hostUrl = new URL(connection.hostUrl);
  const origin = `${hostUrl.origin}${hostUrl.pathname.replace(/\/+$/u, "")}`;
  const identity = await this.currentIdentity(connection, token);
  const accountIdentity = identity.id.trim()
    ? `id:${identity.id.trim()}`
    : `login:${identity.login.trim().toLowerCase()}`;
  return {
    connectionId: connection.id,
    projectId: issue.projectId,
    projectPath: issue.project,
    iid: issue.iid,
    origin,
    accountIdentity,
    accountFingerprint: createHash("sha256").update(`${origin}|${accountIdentity}`).digest("hex"),
    webUrl: issue.webUrl,
    title: issue.title,
  };
}

export async function resolveGitLabIssueWorkspaceSource(
  this: GitLabManager,
  input: GitLabIssueWorkspaceLinkRequest,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
): Promise<GitLabIssueWorkspaceSource> {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const raw = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(raw.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
  const issue = this.gitLabIssue(raw, connection.id, project);
  if (issue.updatedAt !== input.expectedUpdatedAt) {
    throw new Error("This GitLab issue changed while it was being linked. Reload it before trying again.");
  }
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  const source = await this.buildGitLabIssueWorkspaceSource(connection, token, issue);
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  await opts.assertCurrent?.();
  return source;
}

export async function performGitLabIssueWrite<T>(
  this: GitLabManager,
  action: string,
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (isAmbiguousSendError(error)) {
      throw new Error(`GitLab may have accepted the ${action}. Reload the issue and verify before retrying.`, {
        cause: error,
      });
    }
    throw error;
  }
}

export function issueAssigneeWarning(
  this: GitLabManager,
  issue: GitLabIssue,
  requested: number[] | undefined,
): string | undefined {
  if (requested === undefined) return undefined;
  const expected = [...new Set(requested)].sort((a, b) => a - b);
  const actual = issue.assignees.map((assignee) => assignee.id).sort((a, b) => a - b);
  if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
    return "GitLab saved the issue, but did not apply every selected assignee. Reopen the issue to verify.";
  }
  return undefined;
}

export async function listGitLabIssueProjects(
  this: GitLabManager,
  input: GitLabIssueProjects,
  opts: { callerProfileId?: string } = {},
) {
  this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(input.connectionId);
  this.assertCallerProfile(connection, opts.callerProfileId);
  const page = await this.gl.listProjects(connection, token, {
    search: input.search?.trim() || undefined,
    minAccessLevel: 10,
  });
  const projects = (page.items as Raw[])
    .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
    .map((project): GitLabIssueProject | null => {
      const path = String(project.path_with_namespace || "");
      const access = Math.max(
        Number(project.permissions?.project_access?.access_level || 0),
        Number(project.permissions?.group_access?.access_level || 0),
      );
      if (!Number.isSafeInteger(Number(project.id)) || !path) return null;
      return {
        id: Number(project.id),
        name: String(project.name || project.path || ""),
        fullName: path,
        webUrl: String(project.web_url || ""),
        ...(project.default_branch ? { defaultBranch: String(project.default_branch) } : {}),
        canWrite:
          access >= 10 &&
          project.archived !== true &&
          (!(connection as Raw).token?.scopes || (connection as Raw).token.scopes.includes("api")),
      };
    })
    .filter((project): project is GitLabIssueProject => Boolean(project));
  return { projects, partial: page.partial };
}

export async function listGitLabIssueAssignees(
  this: GitLabManager,
  input: GitLabIssueAssignees,
  opts: { callerProfileId?: string } = {},
) {
  const { connection, token } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const page = await this.gl.listProjectMembers(connection, token, input.projectId, {
    search: input.search?.trim() || undefined,
  });
  const assignees = (page.items as Raw[])
    .filter((member) => Number.isSafeInteger(Number(member.id)) && Number(member.id) > 0 && member.state !== "blocked")
    .map((member) => ({
      id: Number(member.id),
      username: String(member.username || ""),
      name: String(member.name || member.username || ""),
    }));
  return { assignees, partial: page.partial };
}

export async function searchGitLabIssues(
  this: GitLabManager,
  input: GitLabIssueSearch,
  opts: { callerProfileId?: string } = {},
): Promise<GitLabIssueSearchResult> {
  if (input.projectId === undefined) return this.searchGitLabIssuesAcrossProjects(input, opts.callerProfileId);
  const projectId = input.projectId;
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    projectId,
    opts.callerProfileId,
  );
  const ref = input.ref?.trim();
  if (ref) {
    const iid = parseGitLabIssueReference(ref, connection.hostUrl, String(project.path_with_namespace || ""));
    if (iid !== null && Number.isSafeInteger(iid) && iid > 0) {
      const raw = await this.gl.getProjectIssue(connection, token, projectId, iid);
      if (Number(raw.iid) !== iid) throw new Error("GitLab returned a different issue than the requested reference.");
      const issue = this.gitLabIssue(raw, connection.id, project);
      if (input.state && input.state !== "all" && issue.state !== input.state) return { issues: [], partial: false };
      if (input.confidential !== undefined && issue.confidential !== input.confidential)
        return { issues: [], partial: false };
      if (input.labels?.some((label) => !issue.labels.includes(label))) return { issues: [], partial: false };
      if (input.assigneeId && !issue.assignees.some((assignee) => assignee.id === input.assigneeId))
        return { issues: [], partial: false };
      return { issues: [issue], partial: false };
    }
    if (/^(?:#?\d+|.+#\d+|https?:\/\/)/iu.test(ref)) return { issues: [], partial: false };
  }
  const pageNumber = input.page ?? 1;
  const page = await this.gl.listProjectIssues(connection, token, projectId, {
    search: input.search?.trim() || input.ref?.trim() || undefined,
    state: input.state,
    labels: input.labels,
    assigneeId: input.assigneeId,
    confidential: input.confidential,
    page: pageNumber,
    maxPages: 1,
  });
  const issues = (page.items as Raw[]).map((raw) => this.gitLabIssue(raw, connection.id, project));
  return { issues, partial: page.partial, ...(page.nextPage ? { nextPage: page.nextPage } : {}) };
}

export async function searchGitLabIssuesAcrossProjects(
  this: GitLabManager,
  input: GitLabIssueSearch,
  callerProfileId?: string,
): Promise<GitLabIssueSearchResult> {
  const { connection, token } = this.resolveGl(input.connectionId);
  this.assertCallerProfile(connection, callerProfileId);
  this.setAuditContext({ connectionId: connection.id, userInitiated: true });
  if (input.ref) {
    if (/^#?\d+$/u.test(input.ref)) throw new Error("Choose a GitLab project to look up an issue by number.");
    const target = parseGitLabIssueTarget(input.ref, connection.hostUrl);
    if (!target || !matchesProjectFilters(target.projectPath, connection.projectFilters)) {
      return { issues: [], partial: false };
    }
    const project = await this.gl.getProject(connection, token, target.projectPath);
    if (String(project.path_with_namespace).toLowerCase() !== target.projectPath.toLowerCase()) {
      throw new Error("GitLab returned a different project than the issue reference.");
    }
    return this.searchGitLabIssues({ ...input, projectId: Number(project.id) }, { callerProfileId });
  }

  const search = input.search?.trim();
  if (!search || search.length < 2) throw new Error("Enter at least two characters to search for GitLab issues.");
  const filters = {
    search,
    state: input.state,
    labels: input.labels,
    assigneeId: input.assigneeId,
    confidential: input.confidential,
    maxPages: 1,
  };
  try {
    const page = await this.gl.listProjectIssues(connection, token, undefined, { ...filters, page: input.page ?? 1 });
    const issues = page.items.flatMap((raw: Raw) => {
      const target = parseGitLabIssueTarget(String(raw.web_url || ""), connection.hostUrl);
      if (
        !target ||
        Number(raw.iid) !== target.iid ||
        !Number.isSafeInteger(Number(raw.project_id)) ||
        Number(raw.project_id) < 1 ||
        !matchesProjectFilters(target.projectPath, connection.projectFilters)
      )
        return [];
      return [this.gitLabIssue(raw, connection.id, { id: raw.project_id, path_with_namespace: target.projectPath })];
    });
    return { issues, partial: page.partial, ...(page.nextPage ? { nextPage: page.nextPage } : {}) };
  } catch (error) {
    if (!isGitLabRequestError(error) || error.status !== 400 || new URL(connection.hostUrl).hostname !== "gitlab.com") {
      throw error;
    }
    // GitLab.com can disable instance-wide searching. Search a bounded set of projects in the connection's scope.
    const page = await this.gl.listProjects(connection, token, { minAccessLevel: 10, maxPages: 2 });
    const projects = page.items.filter(
      (project: Raw) =>
        Number.isSafeInteger(Number(project.id)) &&
        Number(project.id) > 0 &&
        Boolean(project.path_with_namespace) &&
        matchesProjectFilters(String(project.path_with_namespace), connection.projectFilters),
    );
    const limit = 10;
    const results = await Promise.all(
      projects.slice(0, limit).map(async (project: Raw) => {
        try {
          const result = await this.gl.listProjectIssues(connection, token, Number(project.id), filters);
          return {
            issues: result.items.map((row: Raw) => this.gitLabIssue(row, connection.id, project)),
            partial: result.partial,
          };
        } catch (cause) {
          if (!isGitLabRequestError(cause) || !["forbidden", "not-found"].includes(cause.kind)) throw cause;
          return { issues: [], partial: true };
        }
      }),
    );
    const issues = results.flatMap((result) => result.issues).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      issues: issues.slice(0, 100),
      partial:
        page.partial || projects.length > limit || results.some((result) => result.partial) || issues.length > 100,
    };
  }
}

export async function getGitLabIssueDetail(
  this: GitLabManager,
  input: GitLabIssueRef,
  opts: { callerProfileId?: string } = {},
): Promise<GitLabIssueDetail> {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const raw = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(raw.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
  const issue = this.gitLabIssue(raw, connection.id, project);
  const notes = await this.gl.listIssueNotes(connection, token, input.projectId, input.iid, { maxPages: 5 });
  const mapped: GitLabIssueNote[] = (notes.items as Raw[])
    .map((note) => {
      this.assertIssueNoteTarget(note, issue);
      return note;
    })
    .filter((note) => note.system !== true)
    .map((note) => ({
      id: Number(note.id),
      author: String(note.author?.username || "Unknown"),
      body: String(note.body || ""),
      createdAt: String(note.created_at || ""),
      ...(note.updated_at ? { updatedAt: String(note.updated_at) } : {}),
      system: note.system === true,
      internal: note.internal === true,
    }));
  return { issue, notes: mapped, notesPartial: notes.partial };
}

export async function createGitLabIssue(
  this: GitLabManager,
  input: GitLabIssueCreate,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectIssues(project, connection);
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  await opts.assertCurrent?.();
  const raw = await this.performGitLabIssueWrite("issue creation", () =>
    this.gl.createProjectIssue(connection, token, input.projectId, input),
  );
  const issue = this.gitLabIssue(raw, connection.id, project);
  const warning = this.issueAssigneeWarning(issue, input.assigneeIds);
  return { issue, ...(warning ? { warning } : {}) };
}

export async function updateGitLabIssue(
  this: GitLabManager,
  input: GitLabIssueUpdate,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectIssues(project, connection);
  const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(current.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
  const issue = this.gitLabIssue(current, connection.id, project);
  if (issue.updatedAt !== input.expectedUpdatedAt)
    throw new Error("This GitLab issue changed after you opened it. Reload it before saving.");
  if (input.title !== undefined && !issue.permissions.edit)
    throw new Error("This GitLab account cannot edit this issue title.");
  if (input.description !== undefined && !issue.permissions.edit)
    throw new Error("This GitLab account cannot edit this issue description.");
  if (input.labels !== undefined && !issue.permissions.label)
    throw new Error("This GitLab account cannot change issue labels.");
  if (input.assigneeIds !== undefined && !issue.permissions.assign)
    throw new Error("This GitLab account cannot change issue assignees.");
  if (input.confidential !== undefined && !issue.permissions.edit)
    throw new Error("This GitLab account cannot change issue confidentiality.");
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  await opts.assertCurrent?.();
  const {
    connectionId: _connectionId,
    projectId: _projectId,
    iid: _iid,
    expectedUpdatedAt: _expectedUpdatedAt,
    ...changes
  } = input;
  const raw = await this.performGitLabIssueWrite("issue update", () =>
    this.gl.updateProjectIssue(connection, token, input.projectId, input.iid, {
      ...changes,
      ...(current.lock_version !== undefined &&
      current.lock_version !== null &&
      Number.isSafeInteger(Number(current.lock_version)) &&
      Number(current.lock_version) >= 0
        ? { lockVersion: Number(current.lock_version) }
        : {}),
    }),
  );
  if (Number(raw.iid) !== input.iid || Number(raw.id) !== issue.id || Number(raw.project_id) !== input.projectId) {
    throw new Error("GitLab returned a different issue than the one updated.");
  }
  const updated = this.gitLabIssue(raw, connection.id, project);
  const warning = this.issueAssigneeWarning(updated, input.assigneeIds);
  return { issue: updated, ...(warning ? { warning } : {}) };
}

export async function commentGitLabIssue(
  this: GitLabManager,
  input: GitLabIssueComment,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectIssues(project, connection);
  const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(current.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
  const issue = this.gitLabIssue(current, connection.id, project);
  if (!issue.permissions.comment) throw new Error("This GitLab account cannot comment on this issue.");
  if (input.internal && !issue.permissions.internalNote)
    throw new Error("This GitLab account cannot post an internal issue note.");
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  await opts.assertCurrent?.();
  const note = await this.performGitLabIssueWrite("issue comment", () =>
    this.gl.createIssueNote(connection, token, input.projectId, input.iid, input),
  );
  try {
    this.assertIssueNoteTarget(note, issue);
  } catch (error) {
    throw new Error(
      "GitLab may have accepted the note, but did not confirm which issue it belongs to. Verify the issue before retrying.",
      {
        cause: error,
      },
    );
  }
  return {
    issue,
    note: {
      id: Number(note.id),
      author: String(note.author?.username || "Unknown"),
      body: String(note.body || ""),
      createdAt: String(note.created_at || ""),
      system: note.system === true,
      internal: note.internal === true,
    },
  };
}

export async function uploadGitLabIssueAttachment(
  this: GitLabManager,
  input: GitLabIssueAttachmentUpload,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
): Promise<GitLabIssueAttachmentUploadResult> {
  if (/[\\/\u0000-\u001f\u007f]/u.test(input.fileName) || input.fileName === "." || input.fileName === "..") {
    throw new Error("Choose an attachment file name without path separators or control characters.");
  }
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectIssues(project, connection);
  const currentRawIssue = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(currentRawIssue.iid) !== input.iid || Number(currentRawIssue.project_id) !== input.projectId) {
    throw new Error("GitLab returned a different issue than the selected attachment target.");
  }
  const issue = this.gitLabIssue(currentRawIssue, connection.id, project);
  if (issue.updatedAt !== input.expectedUpdatedAt) {
    throw new Error("This GitLab issue changed after you opened it. Reload it before uploading an attachment.");
  }
  if (!issue.permissions.comment) throw new Error("This GitLab account cannot add attachments to this issue.");

  const bytes = Buffer.from(input.dataBase64, "base64");
  if (
    !bytes.byteLength ||
    bytes.byteLength > gitLabIssueAttachmentMaxBytes ||
    bytes.toString("base64") !== input.dataBase64
  ) {
    throw new Error("Choose an attachment between 1 byte and 10 MiB.");
  }
  const mimeType =
    input.mediaType && /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/iu.test(input.mediaType)
      ? input.mediaType
      : "application/octet-stream";
  const projectPath = String(project.path_with_namespace || "");
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, projectPath);
  await opts.assertCurrent?.();
  const raw = await this.performGitLabIssueWrite("attachment upload", () =>
    this.gl.uploadProjectMarkdownFile(connection, token, input.projectId, input.fileName, mimeType, bytes),
  );
  try {
    const configuredHost = new URL(connection.hostUrl);
    const prefix = configuredHost.pathname.replace(/\/+$/u, "");
    const decodedPrefix = decodeURIComponent(prefix);
    const responseUrl = new URL(String(raw.url || ""), configuredHost.origin);
    if (
      responseUrl.origin !== configuredHost.origin ||
      responseUrl.username ||
      responseUrl.password ||
      responseUrl.search ||
      responseUrl.hash
    ) {
      throw new Error("GitLab returned an attachment URL outside the configured instance.");
    }
    const decodedUploadPath = decodeURIComponent(responseUrl.pathname);
    const uploadPath =
      decodedPrefix && decodedUploadPath.startsWith(`${decodedPrefix}/`)
        ? decodedUploadPath.slice(decodedPrefix.length)
        : decodedUploadPath;
    const uploadMatch = uploadPath.match(/^\/uploads\/([a-f0-9]{32})\/([^/]+)$/iu);
    if (!uploadMatch) throw new Error("GitLab returned a non-canonical project attachment URL.");
    const secret = uploadMatch[1]!.toLowerCase();
    const savedFileName = uploadMatch[2]!;
    if (savedFileName === "." || savedFileName === ".." || /[\\/\u0000-\u001f\u007f]/u.test(savedFileName)) {
      throw new Error("GitLab returned an unsafe attachment file name.");
    }
    const encodedFileName = encodeURIComponent(savedFileName).replace(
      /[!'()*]/gu,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    const uploadSuffix = `/uploads/${secret}/${savedFileName}`;
    let projectRoute = `/-/project/${input.projectId}`;
    if (raw.full_path !== undefined) {
      const fullPath = decodeURIComponent(String(raw.full_path));
      const matchesProjectRoute = (route: string) =>
        fullPath === `${route}${uploadSuffix}` || fullPath === `${decodedPrefix}${route}${uploadSuffix}`;
      // GitLab 17.0 returns the full project path, while newer servers return the numeric project route.
      if (matchesProjectRoute(`/${projectPath}`)) {
        projectRoute = `/${projectPath.split("/").map(encodeURIComponent).join("/")}`;
      } else if (!matchesProjectRoute(projectRoute)) {
        throw new Error("GitLab returned an attachment path for a different project.");
      }
    }
    const canonicalPath = `${prefix}${projectRoute}/uploads/${secret}/${encodedFileName}`;
    const canonicalUrl = `${configuredHost.origin}${canonicalPath}`;
    const finalUrl = new URL(canonicalUrl);
    if (finalUrl.origin !== configuredHost.origin || finalUrl.pathname !== canonicalPath) {
      throw new Error("GitLab returned an attachment path outside the selected project.");
    }
    const safeAlt = input.fileName
      .replaceAll("\\", "\\\\")
      .replaceAll("[", "\\[")
      .replaceAll("]", "\\]")
      .replaceAll("(", "\\(")
      .replaceAll(")", "\\)");
    const markdown = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType.toLowerCase())
      ? `![${safeAlt}](${canonicalUrl})`
      : `[${safeAlt}](${canonicalUrl})`;
    return { markdown, url: canonicalUrl, fileName: savedFileName };
  } catch (error) {
    throw new Error(
      "GitLab may have accepted the attachment upload but did not confirm a canonical project file. Check the project before retrying.",
      { cause: error },
    );
  }
}

export async function setGitLabIssueStatus(
  this: GitLabManager,
  input: GitLabIssueStatus,
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectIssueScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectIssues(project, connection);
  const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
  if (Number(current.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
  const issue = this.gitLabIssue(current, connection.id, project);
  if (issue.updatedAt !== input.expectedUpdatedAt)
    throw new Error("This GitLab issue changed after you opened it. Reload it before changing its status.");
  if (input.action === "close" ? !issue.permissions.close : !issue.permissions.reopen)
    throw new Error("This GitLab account cannot change this issue's status.");
  this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
  await opts.assertCurrent?.();
  const raw = await this.performGitLabIssueWrite("issue status change", () =>
    this.gl.updateProjectIssue(connection, token, input.projectId, input.iid, {
      stateEvent: input.action === "close" ? "close" : "reopen",
      ...(current.lock_version !== undefined &&
      current.lock_version !== null &&
      Number.isSafeInteger(Number(current.lock_version)) &&
      Number(current.lock_version) >= 0
        ? { lockVersion: Number(current.lock_version) }
        : {}),
    }),
  );
  if (Number(raw.iid) !== input.iid || Number(raw.id) !== issue.id || Number(raw.project_id) !== input.projectId) {
    throw new Error("GitLab returned a different issue than the one updated.");
  }
  if (raw.state !== (input.action === "close" ? "closed" : "opened")) {
    throw new Error("GitLab did not confirm the requested issue status. Reload the issue before retrying.");
  }
  return { issue: this.gitLabIssue(raw, connection.id, project) };
}
