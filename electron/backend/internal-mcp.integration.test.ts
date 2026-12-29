import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createInternalMcpBroker, type InternalMcpGrantContext } from "./internal-mcp/internal-mcp-broker.js";
import { InternalMcpError } from "./internal-mcp/errors.js";
import { GITEA_MCP_TOOLS, INTERNAL_MCP_GITEA_ENABLED_ENV, giteaMcpCommand } from "../shared/gitea-mcp.js";
import { createInternalMcpStdioHandlers, readInternalMcpStdioConfig } from "./internal-mcp/internal-mcp-stdio.js";
import {
  INTERNAL_MCP_CAPABILITY_ENV,
  INTERNAL_MCP_GITHUB_ENABLED_ENV,
  INTERNAL_MCP_GITLAB_ENABLED_ENV,
  INTERNAL_MCP_JIRA_ENABLED_ENV,
  INTERNAL_MCP_TASKS_ENABLED_ENV,
  INTERNAL_MCP_URL_ENV,
} from "../shared/internal-mcp.js";
import { gitlabMcpTools } from "../shared/internal-mcp-gitlab.js";
import { createGitLabInternalMcpApi } from "./internal-mcp/gitlab-mcp-api.js";
import { createHarness, fixture, makeConnection, mrRoutes, TOKEN } from "../../test/helpers/gitlab-manager-harness.js";

const stdioEntry = fileURLToPath(new URL("./internal-mcp-stdio-entry.ts", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const context: InternalMcpGrantContext = {
  sessionId: "parent:agent",
  profileId: "profile-a",
  workspaceId: "parent",
  panelId: "agent",
  command: "claude",
  tasksEnabled: true,
  jiraEnabled: true,
};

function createService() {
  return {
    prepare: vi.fn(async (_scope: unknown, input: { assignment?: string }) => ({ echoed: input.assignment ?? null })),
    start: vi.fn(async () => {
      throw new InternalMcpError("needs_reprepare", "Show the user the current summary again.");
    }),
    operationGet: vi.fn(async () => ({ status: "running" })),
    taskList: vi.fn(() => ({ tasks: [], nextCursor: null })),
    taskGet: vi.fn(async () => ({ state: "idle" })),
    companionCreate: vi.fn(async (_scope: unknown, _session: string, input: unknown) => ({ created: input })),
    companionStart: vi.fn(async () => ({ ok: true })),
    companionPause: vi.fn(async () => ({ ok: true })),
    companionAnswer: vi.fn(async () => ({ ok: true })),
  };
}

async function startBroker(
  service = createService(),
  isGrantLive: () => boolean = () => true,
  featureFlags: Partial<Pick<InternalMcpGrantContext, "tasksEnabled" | "jiraEnabled">> = {},
) {
  const broker = createInternalMcpBroker({ service: service as never, isGrantLive });
  await broker.start();
  cleanups.push(() => broker.close());
  return { broker, service, grant: broker.mintGrant({ ...context, ...featureFlags }) };
}

function toolText(result: unknown): { text: string; isError: boolean } {
  const typed = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  return { text: typed.content?.find((item) => item.type === "text")?.text ?? "", isError: typed.isError === true };
}

async function connect(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", stdioEntry, "--internal-mcp"],
    env: {
      // The SDK supplies the system environment. Inheriting the parent tab's
      // MCP flags would advertise providers outside this fixture's grant.
      ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "1",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "1",
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "internal-mcp-integration-test", version: "1.0.0" });
  await client.connect(transport);
  cleanups.push(async () => client.close());
  return client;
}

describe("internal MCP stdio end-to-end", () => {
  test("exposes development tools only with task and provider grants and accepts runtime operation IDs", async () => {
    const operationId = "op-94b354f4-f56f-4710-a0af-48bbf99a6911";
    const execute = vi.fn(async (_grant: InternalMcpGrantContext, _request: unknown, assertGrant: () => void) => {
      assertGrant();
      return { operationId, startStatus: "succeeded" };
    });
    const broker = createInternalMcpBroker({
      service: createService() as never,
      development: { execute },
      isGrantLive: () => true,
    });
    await broker.start();
    cleanups.push(() => broker.close());
    const authorized = broker.mintGrant({ ...context, githubEnabled: true });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: authorized.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: authorized.capability,
      [INTERNAL_MCP_GITHUB_ENABLED_ENV]: "1",
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "development_prepare",
        "development_start",
        "development_get",
        "development_list",
        "development_continue",
        "jira_start_development",
        "github_start_development",
      ]),
    );
    const result = toolText(await client.callTool({ name: "development_get", arguments: { operationId } }));
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({ operationId, startStatus: "succeeded" });
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: context.workspaceId, profileId: context.profileId }),
      { operation: "development_get", input: { operationId } },
      expect.any(Function),
    );

    const readOnly = broker.mintGrant({ ...context, tasksEnabled: false });
    const jiraClient = await connect({
      [INTERNAL_MCP_URL_ENV]: readOnly.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: readOnly.capability,
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "0",
    });
    const readOnlyNames = (await jiraClient.listTools()).tools.map((tool) => tool.name);
    expect(readOnlyNames).toContain("jira_get_issue");
    expect(readOnlyNames.filter((name) => name.includes("development"))).toEqual([]);
    const denied = await fetch(readOnly.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnly.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "development_get", input: { operationId } }),
    });
    expect(denied.status).toBe(403);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test("lists only GitLab tools for a GitLab grant and carries a write through to the GitLab API", async () => {
    const connection = makeConnection({ profileId: context.profileId, projectFilters: ["acme/sub"] });
    const project = { ...fixture("project"), path_with_namespace: "acme/sub/widgets" };
    const auditLog = vi.fn();
    let live = true;
    let revokeOnProjectRead = false;
    const { manager, seedConnection, stub } = createHarness({
      connection,
      auditLogStore: { logEntry: auditLog },
      routes: [
        {
          method: "GET",
          match: /\/projects\/(?:3|acme%2Fsub%2Fwidgets)$/u,
          respond: () => {
            if (revokeOnProjectRead) live = false;
            return { json: project };
          },
        },
        {
          method: "POST",
          match: /\/projects\/3\/merge_requests\/12\/discussions$/u,
          respond: { json: { id: "discussion-1", notes: [{ id: 501 }] } },
        },
        {
          method: "PUT",
          match: /\/projects\/3\/merge_requests\/12$/u,
          respond: { json: { iid: 12, project_id: 3, title: "Draft: Updated title", draft: true } },
        },
        ...mrRoutes({ mr: { ...fixture("merge-request"), draft: true } }),
      ],
    });
    seedConnection();
    const gitlab = createGitLabInternalMcpApi({
      manager,
      connections: () => [connection, makeConnection({ id: "other", profileId: "profile-b" })],
    });
    const broker = createInternalMcpBroker({
      service: createService() as never,
      isGrantLive: async () => live,
      gitlab,
    });
    await broker.start();
    cleanups.push(() => broker.close());
    const grant = broker.mintGrant({ ...context, tasksEnabled: false, jiraEnabled: false, gitlabEnabled: true });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "0",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "0",
      [INTERNAL_MCP_GITLAB_ENABLED_ENV]: "1",
    });
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(gitlabMcpTools).sort(),
    );
    const list = toolText(await client.callTool({ name: "gitlab_list_connections", arguments: {} }));
    expect(list.isError).toBe(false);
    expect(list.text).toContain("Work GitLab");
    expect(list.text).not.toContain("profile-b");
    expect(list.text).not.toContain("cred:c1");

    const denied = toolText(
      await client.callTool({
        name: "gitlab_comment_merge_request",
        arguments: {
          project: "acme/not-allowed",
          iid: 12,
          body: "This must not reach GitLab",
        },
      }),
    );
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("scope_denied");
    const invalidRequest = {
      operation: "gitlab_get_merge_request" as const,
      input: { project: "acme/sub/../widgets", iid: 12 },
    };
    const invalid = toolText(
      await client.callTool({
        name: invalidRequest.operation,
        arguments: invalidRequest.input,
      }),
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toContain("Use a full GitLab project path.");
    const bypass = await fetch(grant.url, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.capability}`, "content-type": "application/json" },
      body: JSON.stringify(invalidRequest),
    });
    expect(bypass.status).toBe(400);
    expect(await bypass.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(stub.calls).toEqual([]);

    const posted = toolText(
      await client.callTool({
        name: "gitlab_comment_merge_request",
        arguments: {
          project: "acme/sub/widgets",
          iid: 12,
          body: "Verified in the checkout",
        },
      }),
    );
    expect(posted.isError).toBe(false);
    expect(JSON.parse(posted.text)).toEqual({ discussionId: "discussion-1", noteId: "501" });
    expect(stub.calls.at(-1)).toMatchObject({
      method: "POST",
      headers: { "private-token": TOKEN },
      body: { body: "Verified in the checkout" },
    });
    expect(auditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionId: "c1",
        method: "POST",
        userInitiated: true,
        details: JSON.stringify({ origin: "agent", sessionId: context.sessionId }),
      }),
    );
    expect(JSON.stringify(auditLog.mock.calls)).not.toContain("Verified in the checkout");

    const updated = toolText(
      await client.callTool({
        name: "gitlab_update_merge_request",
        arguments: {
          project: "acme/sub/widgets",
          iid: 12,
          title: "Updated title",
          reviewerIds: [],
        },
      }),
    );
    expect(updated.isError).toBe(false);
    expect(stub.calls.at(-1)).toMatchObject({
      method: "PUT",
      body: { title: "Draft: Updated title", reviewer_ids: [0] },
    });

    revokeOnProjectRead = true;
    const cancelled = toolText(
      await client.callTool({
        name: "gitlab_comment_merge_request",
        arguments: {
          project: "acme/sub/widgets",
          iid: 12,
          body: "Revoked after the project identity read",
        },
      }),
    );
    expect(cancelled.text).toContain("scope_denied");
    expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(1);

    broker.revokeSession(context.sessionId);
    const expired = toolText(await client.callTool({ name: "gitlab_list_connections", arguments: {} }));
    expect(expired.isError).toBe(true);
  });

  test("exposes Gitea tools for a Gitea grant and validates their domain and scope", async () => {
    const execute = vi.fn(
      async (scope: Readonly<InternalMcpGrantContext>, command: ReturnType<typeof giteaMcpCommand>) => ({
        profileId: scope.profileId,
        workspaceId: scope.workspaceId,
        command,
      }),
    );
    const broker = createInternalMcpBroker({
      service: createService() as never,
      isGrantLive: () => true,
      gitea: async (scope, command, assertGrant) => {
        assertGrant();
        return execute(scope, command);
      },
    });
    await broker.start();
    cleanups.push(() => broker.close());
    const grant = broker.mintGrant({ ...context, tasksEnabled: false, jiraEnabled: false, giteaEnabled: true });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
      [INTERNAL_MCP_GITEA_ENABLED_ENV]: "1",
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "0",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "0",
      [INTERNAL_MCP_GITHUB_ENABLED_ENV]: "0",
    });
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(GITEA_MCP_TOOLS).sort(),
    );
    const result = toolText(
      await client.callTool({
        name: "gitea_get_issue",
        arguments: { connectionId: "gitea-dev", repository: "team/service", number: 7 },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({
      profileId: "profile-a",
      workspaceId: "parent",
      command: { operation: "issue", connectionId: "gitea-dev", repository: "team/service", number: 7 },
    });
    const prKey = "gitea-dev:team/service:7";
    const revision = { headSha: "a".repeat(40), baseSha: "b".repeat(40), pullRequestId: 31 };
    for (const [tool, operation, params] of [
      ["gitea_update_pull_request", "edit-pull", { contentVersion: 0, body: "Updated description" }],
      ["gitea_pull_request_action", "pull-action", { action: "close" }],
      ["gitea_add_pull_request_labels", "add-pull-labels", { labels: [4] }],
      ["gitea_add_pull_request_assignees", "add-pull-assignees", { assignees: ["developer"] }],
    ] as const) {
      const target = { prKey, revision, ...params };
      const called = toolText(await client.callTool({ name: tool, arguments: target }));
      expect(called.isError).toBe(false);
      expect(JSON.parse(called.text)).toMatchObject({ command: { operation, ...target } });
    }
    for (const [tool, operation, params] of [
      ["gitea_get_issue_attachment", "get-issue-attachment", { number: 7, commentId: 3, attachmentId: 5 }],
      ["gitea_get_workflow_run", "run-detail", { runId: 4, attempt: 1 }],
    ] as const) {
      const target = { connectionId: "gitea-dev", repository: "team/service", ...params };
      const result = toolText(await client.callTool({ name: tool, arguments: target }));
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({
        profileId: "profile-a",
        workspaceId: "parent",
        command: { operation, ...target },
      });
    }
    const disabled = broker.mintGrant({ ...context, sessionId: "disabled:agent", giteaEnabled: false });
    const send = async (target: typeof grant, params: Record<string, unknown>) =>
      fetch(target.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${target.capability}`, "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "gitea", input: { tool: "gitea_get_issue", params } }),
      });
    const request = { connectionId: "gitea-dev", repository: "team/service", number: 7 };
    expect((await send(disabled, request)).status).toBe(403);
    expect((await send(grant, { ...request, profileId: "other-profile" })).ok).toBe(false);
    expect(execute).toHaveBeenCalledTimes(7);
  });

  test("exposes task, companion and Jira tools and carries calls to the broker", async () => {
    const { service, grant } = await startBroker();
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "automation_create",
      "automation_delete",
      "automation_event_catalog",
      "automation_get",
      "automation_list",
      "automation_run_now",
      "automation_set_enabled",
      "automation_stop_run",
      "automation_update",
      "companion_answer",
      "companion_create",
      "companion_pause",
      "companion_start",
      "jira_active_sprint",
      "jira_board_view",
      "jira_get_attachment",
      "jira_get_comments",
      "jira_get_filter",
      "jira_get_issue",
      "jira_get_transitions",
      "jira_linked_work",
      "jira_list_boards",
      "jira_list_connections",
      "jira_list_filters",
      "jira_list_projects",
      "jira_my_open_issues",
      "jira_propose_comment",
      "jira_search",
      "operation_get",
      "task_get",
      "task_list",
      "task_prepare",
      "task_start",
    ]);
    const prepared = toolText(await client.callTool({ name: "task_prepare", arguments: { assignment: "Do it" } }));
    expect(prepared.isError).toBe(false);
    expect(JSON.parse(prepared.text)).toEqual({ echoed: "Do it" });
    expect(service.prepare).toHaveBeenCalledWith(
      { profileId: "profile-a", workspaceId: "parent" },
      { assignment: "Do it" },
    );
    expect(toolText(await client.callTool({ name: "task_list", arguments: {} })).isError).toBe(false);
    await client.callTool({
      name: "companion_create",
      arguments: {
        companionRole: "reviewer",
        providerId: "codex",
        model: "gpt-5.5",
        idempotencyKey: "companion-123456",
      },
    });
    expect(service.companionCreate).toHaveBeenCalledWith(
      { profileId: "profile-a", workspaceId: "parent" },
      "parent:agent",
      expect.objectContaining({ companionRole: "reviewer" }),
    );
    await client.callTool({ name: "companion_start", arguments: { workspaceId: "companion-1" } });
    await client.callTool({ name: "companion_pause", arguments: { workspaceId: "companion-1" } });
    await client.callTool({
      name: "companion_answer",
      arguments: { workspaceId: "companion-1", questionIds: ["Q-1"], answer: "Proceed" },
    });
    expect(service.companionStart).toHaveBeenCalledWith(
      { profileId: "profile-a", workspaceId: "parent" },
      "parent:agent",
      "companion-1",
    );
    expect(service.companionPause).toHaveBeenCalledWith(
      { profileId: "profile-a", workspaceId: "parent" },
      "parent:agent",
      "companion-1",
    );
    expect(service.companionAnswer).toHaveBeenCalledWith(
      { profileId: "profile-a", workspaceId: "parent" },
      "parent:agent",
      expect.objectContaining({ workspaceId: "companion-1" }),
    );
    const deniedJira = toolText(
      await client.callTool({ name: "jira_get_issue", arguments: { connectionId: "jira-1", issueId: "OPS-1" } }),
    );
    expect(deniedJira.isError).toBe(true);
    expect(JSON.parse(deniedJira.text).error.code).toBe("jira_unavailable");
    expect(deniedJira.text).not.toMatch(/token|secret|credential/i);
  });

  test("Jira-only discovery omits task tools and broker rejects forged task operations", async () => {
    const { service, grant } = await startBroker(createService(), () => true, {
      tasksEnabled: false,
      jiraEnabled: true,
    });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "0",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "1",
    });
    const listed = await client.listTools();
    expect(
      listed.tools.some(
        (tool) => tool.name.startsWith("task_") || tool.name.startsWith("companion_") || tool.name === "operation_get",
      ),
    ).toBe(false);
    const forged = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "task_list", input: {} }),
    });
    expect(forged.status).toBe(403);
    expect(service.taskList).not.toHaveBeenCalled();
    const forgedCompanion = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "companion_start", input: { workspaceId: "companion-1" } }),
    });
    expect(forgedCompanion.status).toBe(403);
    expect(service.companionStart).not.toHaveBeenCalled();
  });

  test("task-only discovery omits Jira tools and broker rejects forged Jira operations", async () => {
    const { grant } = await startBroker(createService(), () => true, { tasksEnabled: true, jiraEnabled: false });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "1",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "0",
    });
    const listed = await client.listTools();
    expect(listed.tools.some((tool) => tool.name.startsWith("jira_"))).toBe(false);
    const forged = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "jira_list_connections", input: {} }),
    });
    expect(forged.status).toBe(403);
  });

  test("GitHub-only discovery exposes the GitHub tools and operation_get, and a call reaches the API with the grant", async () => {
    const execute = vi.fn(async () => ({ connections: [] }));
    const broker = createInternalMcpBroker({
      service: createService() as never,
      github: { execute, operationGet: () => null },
      isGrantLive: () => true,
    });
    await broker.start();
    cleanups.push(() => broker.close());
    const grant = broker.mintGrant({ ...context, tasksEnabled: false, jiraEnabled: false, githubEnabled: true });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
      [INTERNAL_MCP_TASKS_ENABLED_ENV]: "0",
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "0",
      [INTERNAL_MCP_GITHUB_ENABLED_ENV]: "1",
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names.filter((name) => name.startsWith("github_"))).toHaveLength(25);
    expect(names).toContain("github_start_development");
    expect(names).toContain("operation_get");
    expect(
      names.some((name) => name.startsWith("jira_") || name.startsWith("task_") || name.startsWith("companion_")),
    ).toBe(false);
    const result = toolText(await client.callTool({ name: "github_list_connections", arguments: {} }));
    expect(result.isError).toBe(false);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "profile-a", workspaceId: "parent", githubEnabled: true }),
      { operation: "github_list_connections", input: {} },
      expect.any(Function),
    );
    const widening = toolText(
      await client.callTool({
        name: "github_comment_issue",
        arguments: { repository: "acme/widgets", number: 1, body: "x", profileId: "other" },
      }),
    );
    // the tool layer drops fields the schema does not declare, so a scope the agent invents never reaches the API
    expect(widening.isError).toBe(false);
    expect(JSON.stringify(execute.mock.calls.at(-1))).not.toContain("other");
  });

  test("tools-only discovery omits the GitHub tools and the broker refuses forged GitHub operations", async () => {
    // Running tests inside a GitHub-enabled tab must not enable GitHub in the test client.
    vi.stubEnv(INTERNAL_MCP_GITHUB_ENABLED_ENV, "1");
    const { grant } = await startBroker(createService(), () => true, { tasksEnabled: true, jiraEnabled: false });
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    expect((await client.listTools()).tools.some((tool) => tool.name.startsWith("github_"))).toBe(false);
    const forged = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "github_list_connections", input: {} }),
    });
    expect(forged.status).toBe(403);
  });

  test("a broker refusal reaches the agent as a stable error code, not a crash", async () => {
    const { grant } = await startBroker();
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    const refused = toolText(
      await client.callTool({
        name: "task_start",
        arguments: { preparationId: "prep-1", approvedInputHash: "a".repeat(64), idempotencyKey: "key-12345678" },
      }),
    );
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.text)).toEqual({
      error: { code: "needs_reprepare", message: "Show the user the current summary again." },
    });
  });

  test("a grant revoked while a call is in flight still gets an answer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const service = createService();
    service.prepare.mockImplementation(async () => {
      await gate;
      return { echoed: null };
    });
    const { broker, grant } = await startBroker(service);
    const pending = fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.capability}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "prepare", input: { assignment: "Do it" } }),
      signal: AbortSignal.timeout(5000),
    });
    for (let attempt = 0; attempt < 100 && service.prepare.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(service.prepare).toHaveBeenCalledTimes(1);
    broker.revokeSession(context.sessionId);
    release();
    const response = await pending;
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("grant_expired");
  });

  test("task_start tells the host to poll until ready before reporting the trust dialog step", async () => {
    const { grant } = await startBroker();
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    const start = (await client.listTools()).tools.find((tool) => tool.name === "task_start");
    expect(start?.description).toContain("operation_get");
    expect(start?.description).toContain("awaitingUserInTerminal");
    expect(start?.description).not.toMatch(/Afterwards tell the user the pair is started/u);
  });

  test("companion tool descriptions cover capture, review, pause, and answering", async () => {
    const { grant } = await startBroker();
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    const listed = (await client.listTools()).tools;
    expect(listed.find((tool) => tool.name === "companion_create")?.description).toContain("Primary remains");
    expect(listed.find((tool) => tool.name === "companion_start")?.description).toContain("capture");
    expect(listed.find((tool) => tool.name === "companion_answer")?.description).toContain("user");
    expect(listed.find((tool) => tool.name === "task_get")?.description).toContain("pendingQuestions");
  });

  test("a revoked grant stops later calls", async () => {
    const { broker, grant } = await startBroker();
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    expect(toolText(await client.callTool({ name: "task_list", arguments: {} })).isError).toBe(false);
    broker.revokeSession(context.sessionId);
    const rejected = toolText(await client.callTool({ name: "task_list", arguments: {} }));
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(rejected.text).error.code).toBe("unauthorized");
  });

  test("a grant whose terminal or opt-in is gone is refused and dropped", async () => {
    let live = true;
    const { grant } = await startBroker(createService(), () => live);
    const client = await connect({
      [INTERNAL_MCP_URL_ENV]: grant.url,
      [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
    });
    live = false;
    const rejected = toolText(await client.callTool({ name: "task_list", arguments: {} }));
    expect(JSON.parse(rejected.text).error.code).toBe("grant_expired");
    live = true;
    expect(JSON.parse(toolText(await client.callTool({ name: "task_list", arguments: {} })).text).error.code).toBe(
      "unauthorized",
    );
  });

  test("the bridge reports an unreachable broker as data", async () => {
    const handlers = createInternalMcpStdioHandlers({
      config: {
        url: "http://127.0.0.1:1/internal-mcp",
        capability: "c".repeat(43),
        tasksEnabled: true,
        jiraEnabled: true,
      },
      fetchImpl: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as never,
    });
    const result = toolText(await handlers.send({ operation: "task_list", input: {} }));
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error.code).toBe("broker_unreachable");
  });

  test("the entry refuses to start without a valid connection", () => {
    const env = getDefaultEnvironment();
    const run = spawnSync(process.execPath, ["--import", "tsx", stdioEntry, "--internal-mcp"], {
      env,
      encoding: "utf8",
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Missing or invalid internal MCP connection environment");
    const noFlag = spawnSync(process.execPath, ["--import", "tsx", stdioEntry], { env, encoding: "utf8" });
    expect(noFlag.stderr).toContain("Missing --internal-mcp");
  });
});

describe("internal MCP connection environment", () => {
  const capability = "A".repeat(43);

  test("accepts only the loopback broker route", () => {
    const env = (url: string, cap = capability) => ({
      [INTERNAL_MCP_URL_ENV]: url,
      [INTERNAL_MCP_CAPABILITY_ENV]: cap,
      [INTERNAL_MCP_JIRA_ENABLED_ENV]: "1",
    });
    expect(readInternalMcpStdioConfig(env("http://127.0.0.1:4010/internal-mcp"))).toEqual({
      url: "http://127.0.0.1:4010/internal-mcp",
      capability,
      tasksEnabled: false,
      jiraEnabled: true,
      githubEnabled: false,
    });
    for (const bad of [
      "https://127.0.0.1:4010/internal-mcp",
      "http://localhost:4010/internal-mcp",
      "http://10.0.0.5:4010/internal-mcp",
      "http://127.0.0.1:4010/ssh-mcp",
      "http://user:pw@127.0.0.1:4010/internal-mcp",
      "http://127.0.0.1:4010/internal-mcp?x=1",
      "not a url",
    ]) {
      expect(readInternalMcpStdioConfig(env(bad)), bad).toBeNull();
    }
    expect(readInternalMcpStdioConfig(env("http://127.0.0.1:4010/internal-mcp", "short"))).toBeNull();
    expect(readInternalMcpStdioConfig({})).toBeNull();
  });
});

describe("internal MCP source shape", () => {
  const read = (relative: string) => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

  test("the bridge and broker never import Electron or the renderer", () => {
    for (const file of [
      "./internal-mcp/internal-mcp-stdio.ts",
      "./internal-mcp/internal-mcp-broker.ts",
      "./internal-mcp/task-service.ts",
      "./operation-registry.ts",
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(/from "electron"/);
      expect(source, file).not.toMatch(/from "\.\.\/\.\.\/src|from "vue"/);
    }
  });

  test("a tool argument cannot name a profile: the request schemas are strict and carry no profile field", () => {
    const shared = read("../shared/internal-mcp.ts");
    expect(shared).not.toMatch(/profileId:\s*z\./);
    expect((shared.match(/\.strict\(\)/g) ?? []).length).toBeGreaterThanOrEqual(8);
  });

  test("the capability is passed by name to Codex and never serialized into arguments", () => {
    const helper = read("./agent-mcp-launch.ts");
    expect(helper).toContain("env_vars");
    expect(helper).not.toContain("CAPABILITY_ENV]:");
  });
});
