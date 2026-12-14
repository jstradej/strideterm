/// <reference types="node" />
import { createAuditLogStore } from "./shared/base-audit-log-store.js";

interface Classification {
  operation: string;
  category: "read" | "write";
  resourceType: string;
}

const read = (operation: string, resourceType: string): Classification => ({
  operation,
  category: "read",
  resourceType,
});
const write = (operation: string, resourceType: string): Classification => ({
  operation,
  category: "write",
  resourceType,
});

/** The API-relative path (`/projects/3/…`) of a full URL or a path, without query string. Empty when unparsable. */
function apiPath(url: string | undefined | null): string {
  let pathname: string;
  try {
    pathname = new URL(url ?? "", "https://placeholder.invalid").pathname;
  } catch {
    return "";
  }
  const marker = pathname.indexOf("/api/v4");
  return (marker >= 0 ? pathname.slice(marker + "/api/v4".length) : pathname).replace(/\/+$/, "");
}

/**
 * Classify a GitLab API request by method and path. The kinds are the ones the audit viewer filters on:
 * `list-mrs`, `get-mr`, `discussions`, `create-discussion`, `reply`, `resolve`, `approve`, `merge`, `pipelines`,
 * `job-log`, `retry-job`, `create-mr`, …. Never looks at a body.
 */
export function classifyGitLabRequest(
  method: string | undefined | null,
  url: string | undefined | null,
): Classification {
  const m = method?.toUpperCase() || "GET";
  const p = apiPath(url);
  const mr = "/projects/[^/]+/merge_requests/\\d+";
  const issues = "/projects/[^/]+/issues";
  const issue = `${issues}/\\d+`;
  const is = (pattern: string) => new RegExp(`^${pattern}$`).test(p);

  if (m !== "GET") {
    if (is(`${mr}/discussions/[^/]+/notes`) && m === "POST") return write("reply", "note");
    if (is(`${mr}/discussions`) && m === "POST") return write("create-discussion", "discussion");
    if (is(`${mr}/discussions/[^/]+`) && m === "PUT") return write("resolve", "discussion");
    if (is(`${mr}/notes/\\d+`)) return write(m === "DELETE" ? "delete-note" : "update-note", "note");
    if (is(`${mr}/draft_notes/bulk_publish`)) return write("publish-drafts", "draftNote");
    if (is(`${mr}/draft_notes`) && m === "POST") return write("create-draft-note", "draftNote");
    if (is(`${mr}/draft_notes/\\d+`) && m === "DELETE") return write("delete-draft-note", "draftNote");
    if (is(`${mr}/approve`)) return write("approve", "approval");
    if (is(`${mr}/unapprove`)) return write("unapprove", "approval");
    if (is(`${mr}/merge`)) return write("merge", "mergeRequest");
    if (is(`${mr}/(cancel_auto_merge|cancel_merge_when_pipeline_succeeds)`))
      return write("cancel-auto-merge", "mergeRequest");
    if (is(`${mr}/rebase`)) return write("rebase", "mergeRequest");
    if (is(mr)) return write("update-mr", "mergeRequest");
    if (is("/projects/[^/]+/merge_requests") && m === "POST") return write("create-mr", "mergeRequest");
    if (is("/projects/[^/]+/jobs/\\d+/retry")) return write("retry-job", "job");
    if (is("/projects/[^/]+/jobs/\\d+/cancel")) return write("cancel-job", "job");
    if (is("/projects/[^/]+/pipeline") && m === "POST") return write("create-pipeline", "pipeline");
    if (is("/projects/[^/]+/pipelines/\\d+/retry")) return write("retry-pipeline", "pipeline");
    if (is("/projects/[^/]+/pipelines/\\d+/cancel")) return write("cancel-pipeline", "pipeline");
    if (m === "POST" && is(issues)) return write("create-issue", "issue");
    if (m === "POST" && is("/projects/[^/]+/uploads")) return write("upload-attachment", "attachment");
    if (m === "PUT" && is(issue)) return write("update-issue", "issue");
    if (m === "POST" && is(`${issue}/notes`)) return write("comment-issue", "note");
    return write(`${m.toLowerCase()}-request`, "");
  }

  if (is("/(projects/[^/]+/)?merge_requests")) return read("list-mrs", "mergeRequest");
  if (is(mr)) return read("get-mr", "mergeRequest");
  if (is(`${mr}/discussions`)) return read("discussions", "discussion");
  if (is(`${mr}/draft_notes`)) return read("draft-notes", "draftNote");
  if (is(`${mr}/reviewers`)) return read("reviewers", "reviewer");
  if (is(`${mr}/(approvals|approval_state)`)) return read("approvals", "approval");
  if (is(`${mr}/commits`)) return read("mr-commits", "commit");
  if (is(`${mr}/versions(/\\d+)?`)) return read("versions", "version");
  if (is(`${mr}/diffs`)) return read("diffs", "file");
  if (is(`${mr}/pipelines`)) return read("pipelines", "pipeline");
  if (is("/projects/[^/]+/pipelines(/\\d+)?")) return read("pipelines", "pipeline");
  if (is("/projects/[^/]+/pipelines/\\d+/jobs")) return read("pipeline-jobs", "job");
  if (is("/projects/[^/]+/jobs/\\d+/trace")) return read("job-log", "log");
  if (is("/projects/[^/]+/jobs/\\d+")) return read("get-job", "job");
  if (is("/projects/[^/]+/repository/commits/[^/]+/statuses")) return read("commit-statuses", "status");
  if (is("/projects/[^/]+/repository/branches")) return read("list-branches", "branch");
  if (is(issues) || is("/issues")) return read("list-issues", "issue");
  if (is(issue)) return read("get-issue", "issue");
  if (is(`${issue}/notes`)) return read("issue-notes", "note");
  if (is(`${issue}/resource_(label|state)_events`)) return read("issue-events", "issue");
  if (is("/projects/[^/]+/events")) return read("project-events", "project");
  if (is("/projects/[^/]+/members/all")) return read("project-members", "user");
  if (is("/projects")) return read("list-projects", "project");
  if (is("/projects/[^/]+")) return read("get-project", "project");
  if (is("/user")) return read("get-user", "user");
  if (is("/personal_access_tokens/self")) return read("token-info", "token");
  if (is("/(metadata|version)")) return read("server-info", "server");
  return read("get-request", "");
}

/**
 * Project and MR of an API URL. A project addressed by path (`/projects/group%2Fsub%2Fp`, only used for
 * lookups) fills `projectPath` instead of `projectId`.
 */
export function parseGitLabUrl(url: string | undefined | null): {
  projectId: string;
  projectPath: string;
  mrIid: string;
} {
  const segments = apiPath(url).split("/").filter(Boolean);
  if (segments[0] !== "projects" || !segments[1]) return { projectId: "", projectPath: "", mrIid: "" };
  const mrIid = segments[2] === "merge_requests" && /^\d+$/.test(segments[3] ?? "") ? segments[3] : "";
  let project = segments[1];
  try {
    project = decodeURIComponent(project);
  } catch {}
  return {
    projectId: /^\d+$/.test(project) ? project : "",
    projectPath: /^\d+$/.test(project) ? "" : project,
    mrIid,
  };
}

/** What the API client's audit callback hands over (see `gitlab-api.ts`; the error text is already body-free). */
export interface GitLabRawAudit {
  method?: string;
  url?: string;
  statusCode?: number;
  success?: boolean;
  errorMessage?: string | null;
  durationMs?: number | null;
  requestId?: string;
}

/** The row for `store.logEntry`: type, target, status, duration and request id — never a token, body or log text. */
export function toGitLabAuditEntry(
  raw: GitLabRawAudit,
  context: { connectionId?: string; userInitiated?: boolean } = {},
) {
  const target = parseGitLabUrl(raw.url);
  return {
    ...classifyGitLabRequest(raw.method, raw.url),
    timestamp: new Date().toISOString(),
    connectionId: context.connectionId || "",
    projectId: target.projectId,
    projectPath: target.projectPath,
    mrIid: target.mrIid,
    requestId: raw.requestId || "",
    method: raw.method || "GET",
    url: raw.url || "",
    statusCode: raw.statusCode,
    success: raw.success !== false,
    errorMessage: raw.errorMessage || null,
    durationMs: raw.durationMs ?? null,
    userInitiated: Boolean(context.userInitiated),
  };
}

export function createGitLabAuditLogStore(databasePath: string) {
  return createAuditLogStore(databasePath, {
    tableName: "gitlab_audit_log",
    indexPrefix: "gitlab_audit",
    providerColumns: [
      { name: "project_id", default: "" },
      { name: "project_path", default: "" },
      { name: "mr_iid", default: "" },
      { name: "request_id", default: "" },
    ],
    mapEntryToProviderValues: (entry) => [
      String(entry.projectId || ""),
      String(entry.projectPath || ""),
      String(entry.mrIid || ""),
      String(entry.requestId || ""),
    ],
    mapRowToProviderFields: (row) => ({
      projectId: row.project_id,
      projectPath: row.project_path,
      mrIid: row.mr_iid,
      requestId: row.request_id,
    }),
    searchFields: ["project_path", "project_id", "mr_iid", "request_id"],
  });
}
