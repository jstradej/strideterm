import { describe, expect, it, vi } from "vitest";
import { gitlabMcpTools, type GitLabMcpRequest } from "../../shared/internal-mcp-gitlab.js";
import type { GitLabConnection } from "../../shared/types/state.js";
import { InternalMcpError } from "./errors.js";
import { createGitLabInternalMcpApi } from "./gitlab-mcp-api.js";

const sha = "a".repeat(40);
const pipeline = { id: 77, project_id: 55, ref: "main", sha, status: "failed", web_url: "https://gitlab.test/p/77" };
const connection = {
  id: "gl-work",
  label: "Work GitLab",
  enabled: true,
  profileId: "profile-a",
  hostUrl: "https://gitlab.test",
  tokenRef: "secret-ref",
  projectFilters: ["acme/sub"],
} as GitLabConnection;

function makeApi(options: { projectPath?: string; grantFailsOnCall?: number } = {}) {
  let grantCalls = 0;
  let writePerformed = false;
  const assertGrant = vi.fn(async () => {
    grantCalls += 1;
    if (grantCalls === options.grantFailsOnCall) throw new InternalMcpError("scope_denied", "Grant revoked.");
  });
  const projectApi = {
    getProject: vi.fn(async () => ({ id: 55, path_with_namespace: options.projectPath || "acme/sub/app" })),
  };
  const manager = {
    runAsAgent: vi.fn(async (_sessionId: string, _connectionId: string, run: () => Promise<unknown>) => run()),
    getPublishDeps: () => ({
      api: projectApi,
      resolveConnectionAndToken: () => ({ connection, token: "token" }),
    }),
    getProjectPipeline: vi.fn(async () => ({
      pipeline,
      jobs: { items: [{ id: 88, name: "test", status: "failed" }], partial: false },
    })),
    readProjectJobLog: vi.fn(async () => ({
      jobId: 88,
      projectId: 55,
      pipelineId: 77,
      text: "bounded tail",
      truncated: true,
      totalBytes: 900_000,
      timedOut: false,
    })),
    retryProjectPipeline: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      writePerformed = true;
      return { pipeline: { ...pipeline, status: "pending" } };
    }),
    cancelProjectPipeline: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      return { pipeline: { ...pipeline, status: "canceled" } };
    }),
    searchGitLabIssues: vi.fn(async () => ({ issues: [{ iid: 12, projectId: 55, title: "Login" }], partial: false })),
    getGitLabIssueDetail: vi.fn(async () => ({
      issue: { iid: 12, projectId: 55, title: "Login" },
      notes: [],
      notesPartial: false,
    })),
    createGitLabIssue: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      writePerformed = true;
      return { issue: { iid: 13, projectId: 55, title: "Created" } };
    }),
    updateGitLabIssue: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      writePerformed = true;
      return { issue: { iid: 12, projectId: 55, title: "Updated" } };
    }),
    commentGitLabIssue: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      writePerformed = true;
      return { note: { id: 33 }, issue: { iid: 12, projectId: 55 } };
    }),
    setGitLabIssueStatus: vi.fn(async (_input: unknown, opts: { assertCurrent: () => Promise<void> }) => {
      await opts.assertCurrent();
      writePerformed = true;
      return { issue: { iid: 12, projectId: 55, state: "closed" } };
    }),
    readMergeRequestPipeline: vi.fn(async (_prKey: string, _pipeline: unknown) => ({
      pipeline,
      jobs: { items: [], partial: false },
    })),
    readJobLog: vi.fn(async (_prKey: string, _input: unknown, opts: { signal: AbortSignal }) => ({
      jobId: 88,
      text: "MR log",
      truncated: false,
      signalAborted: opts.signal.aborted,
    })),
  };
  const api = createGitLabInternalMcpApi({ manager: manager as never, connections: () => [connection] });
  const grant = {
    sessionId: "parent:agent",
    profileId: "profile-a",
    workspaceId: "parent",
    panelId: "agent",
    command: "claude",
    tasksEnabled: false,
    jiraEnabled: false,
    gitlabEnabled: true,
  };
  return { api, manager, projectApi, grant, assertGrant, writeWasPerformed: () => writePerformed };
}

function request(operation: GitLabMcpRequest["operation"], input: Record<string, unknown>) {
  return { operation, input } as GitLabMcpRequest;
}

describe("GitLab MCP project pipeline tools", () => {
  it("keeps MR forms and accepts standalone project pipeline forms with their required identity", () => {
    expect(
      gitlabMcpTools.gitlab_get_pipeline.schema.safeParse({ project: 55, iid: 7, pipelineId: 77, projectId: 99 })
        .success,
    ).toBe(true);
    expect(gitlabMcpTools.gitlab_get_pipeline.schema.safeParse({ project: 55, pipelineId: 77 }).success).toBe(true);
    expect(
      gitlabMcpTools.gitlab_get_pipeline.schema.safeParse({ project: 55, pipelineId: 77, projectId: 99 }).success,
    ).toBe(false);
    expect(gitlabMcpTools.gitlab_get_job_log.schema.safeParse({ project: 55, jobId: 88 }).success).toBe(false);
    expect(
      gitlabMcpTools.gitlab_get_job_log.schema.safeParse({ project: 55, iid: 7, pipelineId: 77, jobId: 88 }).success,
    ).toBe(false);
    expect(gitlabMcpTools.gitlab_get_job_log.schema.safeParse({ project: 55, iid: 7, jobId: 88 }).success).toBe(true);
    expect(gitlabMcpTools.gitlab_get_job_log.schema.safeParse({ project: 55, pipelineId: 77, jobId: 88 }).success).toBe(
      true,
    );
    expect(
      gitlabMcpTools.gitlab_retry_pipeline.schema.safeParse({
        project: 55,
        iid: 7,
        pipelineId: 77,
        projectId: 99,
        expectedHeadSha: sha,
      }).success,
    ).toBe(true);
    expect(
      gitlabMcpTools.gitlab_retry_pipeline.schema.safeParse({
        project: 55,
        pipelineId: 77,
        expectedRef: "main",
        expectedSha: sha,
      }).success,
    ).toBe(true);
    expect(
      gitlabMcpTools.gitlab_cancel_pipeline.schema.safeParse({
        project: 55,
        pipelineId: 77,
        expectedRef: "main",
        expectedSha: sha,
        projectId: 99,
      }).success,
    ).toBe(false);
    expect(
      gitlabMcpTools.gitlab_retry_pipeline.schema.safeParse({
        project: 55,
        pipelineId: 77,
        expectedRef: "main",
        expectedSha: sha,
        jobId: 88,
      }).success,
    ).toBe(false);
  });

  it("reads a standalone pipeline and passes the selected project scope", async () => {
    const { api, manager, projectApi, grant, assertGrant } = makeApi();
    const result = await api.execute(
      grant,
      request("gitlab_get_pipeline", { project: "acme/sub/app", pipelineId: 77 }),
      { assertGrant, signal: new AbortController().signal },
    );
    expect(projectApi.getProject).toHaveBeenCalledWith(connection, "token", "acme/sub/app");
    expect(manager.getProjectPipeline).toHaveBeenCalledWith(
      { connectionId: connection.id, projectId: 55, pipelineId: 77 },
      { callerProfileId: grant.profileId },
    );
    expect(result).toMatchObject({
      pipeline: { id: 77, projectId: 55, ref: "main" },
      jobs: [{ id: 88, status: "failed" }],
    });
  });

  it("requires a job to name the project pipeline and forwards the MCP cancellation signal", async () => {
    const { api, manager, grant, assertGrant } = makeApi();
    const controller = new AbortController();
    const result = await api.execute(grant, request("gitlab_get_job_log", { project: 55, pipelineId: 77, jobId: 88 }), {
      assertGrant,
      signal: controller.signal,
    });
    expect(manager.readProjectJobLog).toHaveBeenCalledWith(
      { connectionId: connection.id, projectId: 55, pipelineId: 77, jobId: 88 },
      { callerProfileId: grant.profileId, signal: controller.signal },
    );
    expect(result).toEqual({
      jobId: 88,
      projectId: 55,
      pipelineId: 77,
      text: "bounded tail",
      truncated: true,
      totalBytes: 900_000,
      timedOut: false,
    });
  });

  it("routes the old MR fork form through MR validation and preserves its project override", async () => {
    const { api, manager, grant, assertGrant } = makeApi();
    await api.execute(grant, request("gitlab_get_pipeline", { project: 55, iid: 7, pipelineId: 77, projectId: 99 }), {
      assertGrant,
      signal: new AbortController().signal,
    });
    expect(manager.readMergeRequestPipeline).toHaveBeenCalledWith(
      `${connection.id}:55:7`,
      { pipelineId: 77, projectId: 99 },
      { callerProfileId: grant.profileId },
    );
    expect(manager.getProjectPipeline).not.toHaveBeenCalled();
  });

  it("fails closed on a project filter denial or a revoked grant before reading the pipeline", async () => {
    const outside = makeApi({ projectPath: "acme/other/app" });
    await expect(
      outside.api.execute(outside.grant, request("gitlab_get_pipeline", { project: 55, pipelineId: 77 }), {
        assertGrant: outside.assertGrant,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(outside.manager.getProjectPipeline).not.toHaveBeenCalled();

    const revoked = makeApi({ grantFailsOnCall: 2 });
    await expect(
      revoked.api.execute(revoked.grant, request("gitlab_get_pipeline", { project: 55, pipelineId: 77 }), {
        assertGrant: revoked.assertGrant,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(revoked.manager.getProjectPipeline).not.toHaveBeenCalled();
  });

  it("runs project retries through the fresh-grant write gate", async () => {
    const { api, manager, grant, assertGrant, writeWasPerformed } = makeApi({ grantFailsOnCall: 3 });
    await expect(
      api.execute(
        grant,
        request("gitlab_retry_pipeline", {
          project: 55,
          pipelineId: 77,
          expectedRef: "main",
          expectedSha: sha,
        }),
        { assertGrant, signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(manager.retryProjectPipeline).toHaveBeenCalledOnce();
    expect(writeWasPerformed()).toBe(false);
  });

  it("rejects a project job retry before a pipeline-wide write can happen", async () => {
    const { api, manager, grant, assertGrant, writeWasPerformed } = makeApi();
    await expect(
      api.execute(
        grant,
        request("gitlab_retry_pipeline", {
          project: 55,
          pipelineId: 77,
          expectedRef: "main",
          expectedSha: sha,
          jobId: 88,
        }),
        { assertGrant, signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(manager.retryProjectPipeline).not.toHaveBeenCalled();
    expect(writeWasPerformed()).toBe(false);
  });
});

describe("GitLab MCP issue tools", () => {
  it("validates project-scoped issue operations and requires freshness for edits/status", () => {
    expect(
      gitlabMcpTools.gitlab_list_issues.schema.safeParse({ project: 55, search: "login", labels: ["bug"] }).success,
    ).toBe(true);
    expect(gitlabMcpTools.gitlab_list_issues.schema.safeParse({ state: "all" }).success).toBe(false);
    expect(gitlabMcpTools.gitlab_get_issue.schema.safeParse({ project: 55, iid: 12 }).success).toBe(true);
    expect(
      gitlabMcpTools.gitlab_create_issue.schema.safeParse({ project: 55, title: "Login", confidential: true }).success,
    ).toBe(true);
    expect(gitlabMcpTools.gitlab_update_issue.schema.safeParse({ project: 55, iid: 12, title: "New" }).success).toBe(
      false,
    );
    expect(
      gitlabMcpTools.gitlab_update_issue.schema.safeParse({
        project: 55,
        iid: 12,
        expectedUpdatedAt: "2026-12-10T12:00:00Z",
        title: "New",
      }).success,
    ).toBe(true);
    expect(
      gitlabMcpTools.gitlab_issue_action.schema.safeParse({
        project: 55,
        iid: 12,
        expectedUpdatedAt: "2026-12-10T12:00:00Z",
        action: "close",
      }).success,
    ).toBe(true);
  });

  it("searches issues across permitted projects on the caller's connection", async () => {
    const read = makeApi();
    await expect(
      read.api.execute(read.grant, request("gitlab_list_issues", { search: "login", page: 2 }), {
        assertGrant: read.assertGrant,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ issues: [{ iid: 12 }] });
    expect(read.manager.searchGitLabIssues).toHaveBeenCalledWith(
      { connectionId: "gl-work", search: "login", page: 2 },
      { callerProfileId: "profile-a" },
    );
  });

  it("routes issue reads and writes through the selected project and rechecks the grant before posting", async () => {
    const read = makeApi();
    const found = await read.api.execute(
      read.grant,
      request("gitlab_list_issues", { project: "acme/sub/app", search: "login" }),
      {
        assertGrant: read.assertGrant,
        signal: new AbortController().signal,
      },
    );
    expect(found).toMatchObject({ issues: [{ iid: 12 }] });
    expect(read.manager.searchGitLabIssues).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "gl-work", projectId: 55, search: "login" }),
      { callerProfileId: "profile-a" },
    );

    const created = makeApi();
    const result = await created.api.execute(
      created.grant,
      request("gitlab_create_issue", { project: 55, title: "Created", confidential: true }),
      { assertGrant: created.assertGrant, signal: new AbortController().signal },
    );
    expect(result).toMatchObject({ issue: { iid: 13 } });
    expect(created.manager.createGitLabIssue).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "gl-work", projectId: 55, title: "Created", confidential: true }),
      expect.objectContaining({ callerProfileId: "profile-a", assertCurrent: expect.any(Function) }),
    );

    const revoked = makeApi({ grantFailsOnCall: 3 });
    await expect(
      revoked.api.execute(revoked.grant, request("gitlab_create_issue", { project: 55, title: "No write" }), {
        assertGrant: revoked.assertGrant,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(revoked.writeWasPerformed()).toBe(false);
  });

  it("denies issue access outside project filters before calling the issue service", async () => {
    const { api, manager, grant, assertGrant } = makeApi({ projectPath: "other/private" });
    await expect(
      api.execute(grant, request("gitlab_get_issue", { project: 55, iid: 12 }), {
        assertGrant,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(manager.getGitLabIssueDetail).not.toHaveBeenCalled();
  });
});
