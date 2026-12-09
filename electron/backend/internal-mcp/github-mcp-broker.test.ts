import { afterEach, describe, expect, it, vi } from "vitest";
import { createInternalMcpBroker, type GitHubInternalMcpApi } from "./internal-mcp-broker.js";
import type { TaskService } from "./task-service.js";

const brokerInstances: Array<ReturnType<typeof createInternalMcpBroker>> = [];
const operationGet = vi.fn();
const service = {
  prepare: vi.fn(),
  start: vi.fn(),
  operationGet,
  taskList: vi.fn(),
  taskGet: vi.fn(),
  companionCreate: vi.fn(),
  companionStart: vi.fn(),
  companionPause: vi.fn(),
  companionAnswer: vi.fn(),
} as unknown as Pick<
  TaskService,
  | "prepare"
  | "start"
  | "operationGet"
  | "taskList"
  | "taskGet"
  | "companionCreate"
  | "companionStart"
  | "companionPause"
  | "companionAnswer"
>;

afterEach(async () => {
  operationGet.mockReset();
  await Promise.all(brokerInstances.splice(0).map((broker) => broker.close()));
});

async function start(options: { github?: GitHubInternalMcpApi; githubEnabled?: boolean; live?: boolean }) {
  const broker = createInternalMcpBroker({
    service,
    ...(options.github ? { github: options.github } : {}),
    isGrantLive: () => options.live ?? true,
  });
  brokerInstances.push(broker);
  await broker.start();
  return broker.mintGrant({
    profileId: "profile-granted",
    workspaceId: "workspace-granted",
    sessionId: "session-1",
    panelId: "panel",
    command: "claude",
    tasksEnabled: false,
    jiraEnabled: false,
    githubEnabled: options.githubEnabled ?? true,
  });
}

const call = (grant: { url: string; capability: string }, body: unknown) =>
  fetch(grant.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function api(view: Record<string, unknown> | null = null) {
  const execute = vi.fn(async () => ({ ok: true }));
  const operationView = vi.fn(() => view);
  return { execute, operationView, api: { execute, operationGet: operationView } as GitHubInternalMcpApi };
}

describe("GitHub internal MCP grant dispatch", () => {
  it("hands the validated request and the grant's own context to the API, never input-supplied scope", async () => {
    const { api: github, execute } = api();
    const grant = await start({ github });
    const response = await call(grant, {
      operation: "github_comment_issue",
      input: { repository: "acme/widgets", number: 4, body: "Fixed in the branch" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { ok: true } });
    expect(execute).toHaveBeenCalledTimes(1);
    const [context, request] = execute.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>];
    expect(context).toMatchObject({
      profileId: "profile-granted",
      workspaceId: "workspace-granted",
      sessionId: "session-1",
      githubEnabled: true,
    });
    expect(request).toEqual({
      operation: "github_comment_issue",
      input: { repository: "acme/widgets", number: 4, body: "Fixed in the branch" },
    });
    const widened = await call(grant, {
      operation: "github_comment_issue",
      input: { repository: "acme/widgets", number: 4, body: "x", profileId: "profile-other" },
    });
    expect(widened.status).toBe(400);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("says which rule a refined input broke instead of a generic refusal", async () => {
    const { api: github, execute } = api();
    const grant = await start({ github });
    const response = await call(grant, {
      operation: "github_rerun_workflow",
      input: {
        connectionId: "gh-1",
        repository: "acme/widgets",
        runId: 1,
        attempt: 1,
        headSha: "a".repeat(40),
        mode: "all",
        jobId: 5,
      },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_request", message: "Invalid input: A job ID is required only for mode job." },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses every GitHub operation when the workspace flag is off, even though the API exists", async () => {
    const { api: github, execute } = api();
    const grant = await start({ github, githubEnabled: false });
    const response = await call(grant, { operation: "github_list_connections", input: {} });
    expect(response.status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not dispatch for a revoked grant or without an injected API", async () => {
    const { api: github, execute } = api();
    const dead = await start({ github, live: false });
    expect((await call(dead, { operation: "github_list_connections", input: {} })).status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    const noApi = await start({});
    expect((await call(noApi, { operation: "github_list_connections", input: {} })).status).toBe(500);
  });

  it("serves operation_get for GitHub operations to a GitHub-only grant and keeps task operations task-gated", async () => {
    const { api: github, operationView } = api({ operationId: "op-1", status: "running" });
    const grant = await start({ github });
    const found = await call(grant, { operation: "operation_get", input: { operationId: "op-1" } });
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ result: { operationId: "op-1", status: "running" } });
    expect(operationView).toHaveBeenCalledWith(
      { profileId: "profile-granted", workspaceId: "workspace-granted" },
      "op-1",
    );
    // Not a GitHub operation: a grant without task tools must not read task operations through it.
    operationView.mockReturnValueOnce(null);
    const other = await call(grant, { operation: "operation_get", input: { operationId: "op-task" } });
    expect(other.status).toBe(404);
    expect(operationGet).not.toHaveBeenCalled();
  });

  it("does not serve operation_get to a grant with neither tasks nor GitHub tools", async () => {
    const { api: github } = api({ operationId: "op-1" });
    const grant = await start({ github, githubEnabled: false });
    expect((await call(grant, { operation: "operation_get", input: { operationId: "op-1" } })).status).toBe(403);
  });
});
