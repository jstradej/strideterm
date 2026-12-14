import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyGitLabRequest,
  createGitLabAuditLogStore,
  parseGitLabUrl,
  toGitLabAuditEntry,
} from "./gitlab-audit-log-store.js";

const API = "https://gitlab.example.com/api/v4";
const MR = `${API}/projects/3/merge_requests/12`;

describe("classifyGitLabRequest", () => {
  it.each([
    ["GET", `${API}/merge_requests?scope=created_by_me&per_page=100`, "list-mrs", "read"],
    ["GET", MR, "get-mr", "read"],
    ["GET", `${MR}?include_rebase_in_progress=true`, "get-mr", "read"],
    ["GET", `${MR}/discussions?per_page=100&page=2`, "discussions", "read"],
    ["POST", `${MR}/discussions`, "create-discussion", "write"],
    ["POST", `${MR}/discussions/abc123/notes`, "reply", "write"],
    ["PUT", `${MR}/discussions/abc123`, "resolve", "write"],
    ["POST", `${MR}/approve`, "approve", "write"],
    ["POST", `${MR}/unapprove`, "unapprove", "write"],
    ["PUT", `${MR}/merge`, "merge", "write"],
    ["POST", `${MR}/cancel_auto_merge`, "cancel-auto-merge", "write"],
    ["POST", `${MR}/cancel_merge_when_pipeline_succeeds`, "cancel-auto-merge", "write"],
    ["PUT", `${MR}/rebase`, "rebase", "write"],
    ["PUT", MR, "update-mr", "write"],
    ["POST", `${MR}/draft_notes`, "create-draft-note", "write"],
    ["POST", `${MR}/draft_notes/bulk_publish`, "publish-drafts", "write"],
    ["DELETE", `${MR}/draft_notes/5`, "delete-draft-note", "write"],
    ["PUT", `${MR}/notes/9`, "update-note", "write"],
    ["DELETE", `${MR}/notes/9`, "delete-note", "write"],
    ["POST", `${API}/projects/3/merge_requests`, "create-mr", "write"],
    ["GET", `${MR}/pipelines`, "pipelines", "read"],
    ["GET", `${API}/projects/3/pipelines/77`, "pipelines", "read"],
    ["GET", `${API}/projects/3/pipelines/77/jobs?include_retried=true`, "pipeline-jobs", "read"],
    ["GET", `${API}/projects/3/jobs/5/trace`, "job-log", "read"],
    ["GET", `${API}/projects/3/jobs/5`, "get-job", "read"],
    ["POST", `${API}/projects/3/jobs/5/retry`, "retry-job", "write"],
    ["POST", `${API}/projects/3/jobs/5/cancel`, "cancel-job", "write"],
    ["POST", `${API}/projects/3/pipelines/77/retry`, "retry-pipeline", "write"],
    ["POST", `${API}/projects/3/pipelines/77/cancel`, "cancel-pipeline", "write"],
    ["GET", `${API}/projects/3/repository/commits/${"a".repeat(40)}/statuses`, "commit-statuses", "read"],
    ["GET", `${API}/projects?membership=true`, "list-projects", "read"],
    ["GET", `${API}/projects/group%2Fsub%2Fp`, "get-project", "read"],
    ["GET", `${API}/projects/3/repository/branches?search=x`, "list-branches", "read"],
    ["GET", `${API}/projects/3/issues?search=title`, "list-issues", "read"],
    ["GET", `${API}/issues?scope=all&search=title`, "list-issues", "read"],
    ["GET", `${API}/projects/3/issues/9`, "get-issue", "read"],
    ["GET", `${API}/projects/3/issues/9/resource_label_events`, "issue-events", "read"],
    ["GET", `${API}/projects/3/issues/9/resource_state_events`, "issue-events", "read"],
    ["GET", `${API}/projects/3/issues/9/notes`, "issue-notes", "read"],
    ["GET", `${API}/projects/3/events?target_type=note`, "project-events", "read"],
    ["GET", `${API}/projects/3/members/all`, "project-members", "read"],
    ["POST", `${API}/projects/3/issues`, "create-issue", "write"],
    ["POST", `${API}/projects/3/uploads`, "upload-attachment", "write"],
    ["PUT", `${API}/projects/3/issues/9`, "update-issue", "write"],
    ["POST", `${API}/projects/3/issues/9/notes`, "comment-issue", "write"],
    ["GET", `${API}/user`, "get-user", "read"],
    ["GET", `${API}/personal_access_tokens/self`, "token-info", "read"],
    ["GET", `${API}/metadata`, "server-info", "read"],
    ["GET", `${API}/version`, "server-info", "read"],
    ["GET", `${API}/something/else`, "get-request", "read"],
    ["PATCH", `${API}/something/else`, "patch-request", "write"],
  ])("%s %s -> %s", (method, url, operation, category) => {
    expect(classifyGitLabRequest(method, url)).toMatchObject({ operation, category });
  });

  it("works for a relative-URL prefix, a bare path and a missing method", () => {
    expect(
      classifyGitLabRequest(undefined, "https://h.example/gitlab/api/v4/projects/3/merge_requests/1").operation,
    ).toBe("get-mr");
    expect(classifyGitLabRequest("get", "/projects/3/merge_requests/1/discussions").operation).toBe("discussions");
    expect(classifyGitLabRequest("GET", null).operation).toBe("get-request");
  });
});

describe("parseGitLabUrl", () => {
  it("reads the numeric project id and the iid", () => {
    expect(parseGitLabUrl(`${MR}/discussions?page=1`)).toEqual({ projectId: "3", projectPath: "", mrIid: "12" });
    expect(parseGitLabUrl(`${API}/projects/3/jobs/5/trace`)).toEqual({ projectId: "3", projectPath: "", mrIid: "" });
  });
  it("puts a path lookup into projectPath, decoded", () => {
    expect(parseGitLabUrl(`${API}/projects/group%2Fsub%2Fp`)).toEqual({
      projectId: "",
      projectPath: "group/sub/p",
      mrIid: "",
    });
  });
  it("is empty for anything else", () => {
    expect(parseGitLabUrl(`${API}/user`)).toEqual({ projectId: "", projectPath: "", mrIid: "" });
    expect(parseGitLabUrl(undefined)).toEqual({ projectId: "", projectPath: "", mrIid: "" });
  });
});

describe("toGitLabAuditEntry", () => {
  it("carries type, target, status, duration and request id and nothing else", () => {
    const entry = toGitLabAuditEntry(
      {
        method: "POST",
        url: `${MR}/approve`,
        statusCode: 409,
        success: false,
        errorMessage: "GitLab conflict (HTTP 409)",
        durationMs: 12,
        requestId: "r1",
      },
      { connectionId: "c1", userInitiated: true },
    );
    expect(entry).toMatchObject({
      operation: "approve",
      category: "write",
      connectionId: "c1",
      projectId: "3",
      mrIid: "12",
      requestId: "r1",
      statusCode: 409,
      success: false,
      userInitiated: true,
    });
    expect(Object.keys(entry).sort()).toEqual(
      [
        "category",
        "connectionId",
        "durationMs",
        "errorMessage",
        "method",
        "mrIid",
        "operation",
        "projectId",
        "projectPath",
        "requestId",
        "resourceType",
        "statusCode",
        "success",
        "timestamp",
        "url",
        "userInitiated",
      ].sort(),
    );
  });
});

describe("createGitLabAuditLogStore", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("stores and returns the GitLab columns and filters by project", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-audit-"));
    const store = createGitLabAuditLogStore(path.join(dir, "audit.db"));
    try {
      store.logEntry(
        toGitLabAuditEntry(
          { method: "GET", url: MR, statusCode: 200, durationMs: 5, requestId: "r1" },
          { connectionId: "c1" },
        ),
      );
      store.logEntry(
        toGitLabAuditEntry(
          { method: "PUT", url: `${API}/projects/4/merge_requests/7/merge`, statusCode: 200 },
          { connectionId: "c1" },
        ),
      );
      const all = store.query({});
      expect(all.total).toBe(2);
      const merge = all.entries.find((e: Record<string, unknown>) => e.operation === "merge");
      expect(merge).toMatchObject({ projectId: "4", mrIid: "7", projectPath: "", requestId: "", category: "write" });
      const filtered = store.query({ providerFilters: { project_id: "3" } });
      expect(filtered.entries).toHaveLength(1);
      expect(filtered.entries[0]).toMatchObject({ operation: "get-mr", requestId: "r1", mrIid: "12" });
      expect(store.query({ search: "r1" }).total).toBe(1);
      expect(store.getStats({}).total).toBe(2);
    } finally {
      store.close();
    }
  });
});
