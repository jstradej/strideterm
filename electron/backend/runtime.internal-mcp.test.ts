import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileText } from "./process-utils.js";
import { createSessionId } from "./default-state.js";
import { startRemoteServer } from "./remote-server.js";
import { ClaudeProvider } from "./providers/claude-provider.js";
import { operationFinishedSchema } from "../shared/operation-events.js";
import { registerRuntimeCleanup, getFreePort, tempPaths } from "../../test/helpers/runtime-harness.js";
import {
  createRepo,
  createMcpFixture,
  parentWorkspace,
  launchAgent,
  brokerClient,
  waitForOperation,
  readyInput,
  prepareAndStart,
  taskWorkspaces,
  git,
} from "../../test/helpers/runtime-internal-mcp-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

/* eslint-disable @typescript-eslint/no-explicit-any -- the runtime fixtures and broker replies are untyped test data */

describe("internal MCP: creating and watching task agents", () => {
  test("launches GitLab-only internal MCP and revokes its capability when the workspace opts out", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { internalMcpEnabled: false, gitlabMcpEnabled: true })],
    });
    const { launch } = launchAgent(fixture);
    expect(launch.env).toMatchObject({
      STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_GITHUB_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED: "1",
    });
    const call = brokerClient(launch);
    expect(await call("gitlab_list_connections", {})).toMatchObject({ status: 200, result: { connections: [] } });
    expect(await call("github_list_connections", {})).toMatchObject({ status: 403, error: { code: "scope_denied" } });

    const workspace = fixture.store.getState().workspaces.find((item: { id: string }) => item.id === "parent")!;
    await fixture.runtime.saveWorkspace({ ...workspace, gitlabMcpEnabled: false });
    expect([401, 403]).toContain((await call("gitlab_list_connections", {})).status);
    expect(launchAgent(fixture).launch?.env?.STRIDETERM_INTERNAL_MCP_URL).toBeUndefined();
  });

  async function waitForFinishedEvents(finished: unknown[], count: number) {
    for (let attempt = 0; attempt < 200 && finished.length < count; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  test("internal MCP creates and updates an automation idempotently within its grant", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch, sessionId } = launchAgent(fixture);
    const call = brokerClient(launch);
    const definition = {
      enabled: false,
      trigger: { type: "schedule", kind: "interval", everyMinutes: 30, anchor: "2026-01-01T00:00:00Z" },
      executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: true } },
      prompt: "private instruction",
      location: "automation",
      policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
    };
    const input = { name: "Daily", definition, idempotencyKey: "auto-create-001" };
    const first = await call("automation_create", input);
    expect(first.status).toBe(200);
    const retry = await call("automation_create", input);
    expect(retry.result.workspaceId).toBe(first.result.workspaceId);
    const conflicting = await call("automation_create", { ...input, name: "Different" });
    expect(conflicting).toMatchObject({ status: 409, error: { code: "idempotency_conflict" } });
    const workspace = fixture.store.getState().workspaces.find((item: any) => item.id === first.result.workspaceId)!;
    expect(workspace.automation).toMatchObject({
      createdBy: { kind: "agent", sessionId },
      executor: { agent: { skipPermissions: false } },
    });
    const changed = await call("automation_update", {
      workspaceId: workspace.id,
      expectedUpdatedAt: workspace.automation!.updatedAt,
      definition: { ...definition, prompt: "updated instruction" },
    });
    expect(changed.status).toBe(200);
    const state = fixture.runtime.getPayload().automations;
    expect(state.recentAgentChanges?.map((item) => item.action)).toEqual(["created", "updated"]);
    expect(JSON.stringify(state.recentAgentChanges)).not.toContain("instruction");
    const mobile = vi.fn();
    fixture.runtime._externalNotificationEventsForTest().on("event", mobile);
    const current = () => fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id)!;
    expect(
      (
        await call("automation_set_enabled", {
          workspaceId: workspace.id,
          expectedUpdatedAt: current().automation!.updatedAt,
          enabled: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("automation_set_enabled", {
          workspaceId: workspace.id,
          expectedUpdatedAt: current().automation!.updatedAt,
          enabled: false,
        })
      ).status,
    ).toBe(200);
    expect(mobile).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Automation disabled", kind: "error" }));
    expect(fixture.runtime.getPayload().automations.recentAgentChanges?.at(-1)).toMatchObject({
      workspaceId: workspace.id,
      action: "disabled",
    });
    const deleted = await call("automation_delete", { workspaceId: workspace.id });
    expect(deleted.status).toBe(200);
    expect(fixture.store.getState().workspaces.some((item: any) => item.id === workspace.id)).toBe(false);
    expect(fixture.runtime.getPayload().automations.recentAgentChanges?.at(-1)?.action).toBe("deleted");
  });

  test("an automation agent inherits Jira and SSH access and loses both real broker grants when its parent revokes them", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { jiraMcpEnabled: true, sshMcpEnabled: true })],
      enableAgentSshMcp: true,
    });
    const definition = {
      enabled: true,
      trigger: { type: "schedule", kind: "interval", everyMinutes: 30, anchor: "2026-01-01T00:00:00Z" },
      executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
      prompt: "work",
      location: "automation",
      policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
    };
    const parentCall = brokerClient(launchAgent(fixture).launch);
    const agentCreated = await parentCall("automation_create", {
      name: "Agent job",
      definition,
      idempotencyKey: "agent-inheritance-1",
    });
    expect(agentCreated.status).toBe(200);
    const agentWorkspace = fixture.store
      .getState()
      .workspaces.find((item: any) => item.id === agentCreated.result.workspaceId)!;
    expect(agentWorkspace).toMatchObject({ jiraMcpEnabled: true, sshMcpEnabled: true });
    const { workspaceId } = await fixture.runtime.createAutomation(
      { parentWorkspaceId: "parent", name: "Job", definition },
      "remote:sess-1",
    );
    if (!workspaceId) throw new Error("Expected an automation workspace");
    const workspace = fixture.store.getState().workspaces.find((item: any) => item.id === workspaceId)!;
    expect(workspace).toMatchObject({ jiraMcpEnabled: true, sshMcpEnabled: true });
    const panel = workspace.panels.find((item: any) => item.command !== "__automation-dashboard__")!;
    const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "broker-running-test" });
    // Avoid holding the journal open while the runner atomically replaces it
    // on Windows. Verify the persisted record once the commit is visible.
    await vi.waitFor(() => {
      const summary = fixture.runtime.getPayload().automations.byWorkspaceId[workspaceId];
      expect(summary).toMatchObject({ currentRun: { runId, state: "running" } });
    });
    const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
    const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
    expect(journal.runs.find((item: { runId: string }) => item.runId === runId)?.state).toBe("running");
    const { launch } = launchAgent(fixture, workspaceId, panel.id);
    expect(launch.env).toMatchObject({
      STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "1",
    });
    const call = brokerClient(launch);
    const sshRequest = () =>
      fetch(launch.env!.STRIDETERM_SSH_MCP_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${launch.env!.STRIDETERM_SSH_MCP_CAPABILITY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operation: "list" }),
      });
    expect((await sshRequest()).status).toBe(200);
    expect((await call("jira_list_connections", {})).status).toBe(200);
    expect((await call("task_list", {})).status).toBe(403);
    const parent = fixture.store.getState().workspaces.find((item: any) => item.id === "parent")!;
    await fixture.runtime.saveWorkspace({ ...parent, jiraMcpEnabled: false, sshMcpEnabled: false });
    expect((await call("jira_list_connections", {})).status).toBe(401);
    expect((await sshRequest()).status).toBe(401);
    const current = fixture.store.getState().workspaces.find((item: any) => item.id === workspaceId)!;
    expect(current).toMatchObject({ jiraMcpEnabled: false, sshMcpEnabled: false });
    await expect(
      fixture.runtime.updateAutomation(
        { workspaceId, expectedUpdatedAt: current.automation!.updatedAt, definition, jiraMcpEnabled: true },
        "remote:sess-1",
      ),
    ).rejects.toThrow("Parent has not enabled Jira");
    await fixture.runtime.stopAutomationRun({ workspaceId, runId });
  });

  test("remote HTTP automation creation inherits parent grants and cannot re-enable revoked grants", async () => {
    const repo = await createRepo();
    const port = await getFreePort();
    const token = "automation-http-test-token";
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { jiraMcpEnabled: true, sshMcpEnabled: true })],
      settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token } },
    });
    const server = await startRemoteServer({
      runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const definition = {
      enabled: false,
      trigger: { type: "schedule", kind: "interval", everyMinutes: 30, anchor: "2026-01-01T00:00:00Z" },
      executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
      prompt: "work",
      location: "automation",
      policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
    };
    const post = (route: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${route}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Strideterm-Client-Id": "automation-http-client",
        },
        body: JSON.stringify(body),
      });
    try {
      const response = await post("/api/automation/create", {
        parentWorkspaceId: "parent",
        name: "Remote",
        definition,
      });
      expect(response.status).toBe(200);
      const { workspaceId } = (await response.json()) as { workspaceId: string };
      const current = () => fixture.store.getState().workspaces.find((item: any) => item.id === workspaceId)!;
      expect(current()).toMatchObject({ jiraMcpEnabled: true, sshMcpEnabled: true });
      const parent = fixture.store.getState().workspaces.find((item: any) => item.id === "parent")!;
      await fixture.runtime.saveWorkspace({ ...parent, jiraMcpEnabled: false, sshMcpEnabled: false });
      const denied = await post("/api/automation/update", {
        workspaceId,
        expectedUpdatedAt: current().automation!.updatedAt,
        definition,
        jiraMcpEnabled: true,
        sshMcpEnabled: true,
      });
      expect(denied.status).toBeGreaterThanOrEqual(400);
      expect(current()).toMatchObject({ jiraMcpEnabled: false, sshMcpEnabled: false });
    } finally {
      await server.close();
    }
  });

  test("internal MCP provisions an automation worktree using the agent grant", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch, sessionId } = launchAgent(fixture);
    const call = brokerClient(launch);
    const request = {
      name: "Isolated checkout",
      idempotencyKey: "worktree-create-001",
      checkout: { mode: "worktree", branch: "automation-test" },
      definition: {
        enabled: false,
        trigger: { type: "schedule", kind: "interval", everyMinutes: 30, anchor: "2026-01-01T00:00:00Z" },
        executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: true } },
        prompt: "work",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      },
    };
    const accepted = await call("automation_create", request);
    expect(accepted.status).toBe(200);
    const retry = await call("automation_create", request);
    expect(retry.result.operationId).toBe(accepted.result.operationId);
    const operation = await waitForOperation(call, accepted.result.operationId);
    expect(operation.status).toBe("succeeded");
    const workspace = fixture.store
      .getState()
      .workspaces.find((item: any) => item.id === operation.result.workspaceId)!;
    expect(workspace.automation).toMatchObject({
      createdBy: { kind: "agent", sessionId },
      executor: { agent: { skipPermissions: false } },
    });
    expect(workspace.cwd).not.toBe(repo);
    expect(await fs.realpath(workspace.cwd)).toBe(workspace.cwd);
  });

  test("internal MCP creates and controls a companion attached to its granted source panel", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          panels: [
            { id: "agent", title: "Codex", command: '"C:\\Program Files\\Codex\\codex.exe" --model gpt-5-codex' },
            { id: "other", title: "Other Codex", command: "codex" },
          ],
        }),
        parentWorkspace(repo, { id: "other-parent", name: "Other Parent", profileId: "default" }),
      ],
    });
    const { launch, sessionId } = launchAgent(fixture);
    const call = brokerClient(launch);

    const created = await call("companion_create", {
      companionRole: "reviewer",
      providerId: "claude",
      model: "sonnet",
      focus: "Review the current changes",
      autoStartAfterCapture: false,
      idempotencyKey: "companion-create-01",
    });
    expect(created.status, JSON.stringify(created)).toBe(200);
    expect(created.result.state).toBe("idle");
    const companionId = created.result.workspaceId as string;
    const companion = fixture.store.getState().workspaces.find((item: any) => item.id === companionId);
    expect(companion).toMatchObject({
      kind: "task",
      profileId: "default",
      task: {
        mode: "attached",
        workerWorkspaceId: "parent",
        workerPanelId: "agent",
        companionRole: "reviewer",
        state: "idle",
        workerProviderConfig: { providerId: "codex" },
      },
    });

    const replay = await call("companion_create", {
      companionRole: "reviewer",
      providerId: "claude",
      model: "sonnet",
      focus: "Review the current changes",
      autoStartAfterCapture: false,
      idempotencyKey: "companion-create-01",
    });
    expect(replay.result).toMatchObject({ workspaceId: companionId, replayed: true });

    // Real workspaces and panels still cannot borrow the source grant.
    const { launch: otherWorkspaceLaunch } = launchAgent(fixture, "other-parent", "agent");
    const crossWorkspace = await brokerClient(otherWorkspaceLaunch)("companion_pause", { workspaceId: companionId });
    expect(crossWorkspace.status).toBe(403);
    const { launch: otherPanelLaunch } = launchAgent(fixture, "parent", "other");
    const crossPanel = await brokerClient(otherPanelLaunch)("companion_pause", { workspaceId: companionId });
    expect(crossPanel.status).toBe(403);

    const started = await call("companion_start", { workspaceId: companionId });
    expect(started.status).toBe(200);
    expect(started.result).toMatchObject({ ok: true });
    expect(fixture.store.getState().workspaces.find((item: any) => item.id === companionId)!.task!.state).toBe(
      "capturing-context",
    );
    expect(fixture.sessionManager.writeCalls).toContainEqual(
      expect.objectContaining({ sessionId, data: expect.stringContaining("PROMPT.worker.md") }),
    );

    fixture.store.mutate((state: any) => {
      const task = state.workspaces.find((item: any) => item.id === companionId).task;
      task.state = "awaiting-user";
      task.pendingQuestions = [
        {
          id: "question-1",
          question: "Which API should the reviewer check?",
          whyNeeded: "The brief refers to an unnamed API.",
          options: ["Public API", "Internal API"],
        },
      ];
    });
    const detail = await call("task_get", { workspaceId: companionId });
    expect(detail.status).toBe(200);
    expect(detail.result.pendingQuestions).toEqual([
      expect.objectContaining({
        id: "question-1",
        whyNeeded: "The brief refers to an unnamed API.",
        options: ["Public API", "Internal API"],
      }),
    ]);
    const refusedResume = await call("companion_start", { workspaceId: companionId });
    expect(refusedResume.status).toBe(200);
    expect(refusedResume.result).toMatchObject({ ok: false });
    expect(fixture.store.getState().workspaces.find((item: any) => item.id === companionId)!.task).toMatchObject({
      state: "awaiting-user",
      pendingQuestions: [expect.objectContaining({ id: "question-1" })],
    });
    expect(sessionId).toBe("parent:agent");
  });

  /** State keeps paths with forward slashes on every platform. */
  const fwd = (value: string) => value.split("\\").join("/");

  beforeEach(() => {
    vi.spyOn(ClaudeProvider.prototype, "checkAvailability").mockResolvedValue({ available: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("hands the grant only to a plain Claude Code or Codex terminal of an opted-in workspace", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          panels: [
            { id: "agent", title: "Claude", command: "claude --model sonnet --mcp-config .mcp.json" },
            { id: "shell", title: "Shell", command: "" },
          ],
        }),
        parentWorkspace(repo, { id: "off", name: "Off", internalMcpEnabled: false }),
        parentWorkspace(repo, { id: "taskish", name: "Task", kind: "task", internalMcpEnabled: true }),
      ],
    });

    const { launch } = launchAgent(fixture);
    expect(launch.env.STRIDETERM_INTERNAL_MCP_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal-mcp$/);
    const capability = launch.env.STRIDETERM_INTERNAL_MCP_CAPABILITY;
    expect(launch.args.join(" ")).not.toContain(capability);
    expect(JSON.stringify(fixture.store.getState())).not.toContain(capability);
    const config = JSON.parse(launch.args[launch.args.indexOf("--mcp-config") + 2]);
    expect(Object.keys(config.mcpServers)).toEqual(["strideterm"]);
    expect(launch.args).toContain(".mcp.json");
    expect(launch.args).not.toContain("--strict-mcp-config");

    const byId = (id: string) => fixture.store.getState().workspaces.find((item: any) => item.id === id)!;
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: byId("parent"),
        panel: byId("parent").panels[1],
        sessionId: createSessionId("parent", "shell"),
      }),
    ).toBeNull();
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: byId("off"),
        panel: byId("off").panels[0],
        sessionId: createSessionId("off", "agent"),
      }),
    ).toBeNull();
    expect(byId("taskish").internalMcpEnabled).toBe(false);
  });

  test("provider inboxes stay ineligible while opted-in quickfix children can receive a grant", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          id: "quickfix-on",
          quickfix: { connectionId: "ado-main", parentWorkspaceId: "provider" },
          review: { provider: "azure-devops", prKey: "" },
        }),
        parentWorkspace(repo, {
          id: "quickfix-off",
          internalMcpEnabled: false,
          quickfix: { connectionId: "ado-main", parentWorkspaceId: "provider" },
          review: { provider: "azure-devops", prKey: "" },
        }),
        parentWorkspace(repo, { id: "provider", kind: "azure" }),
      ],
    });

    expect(launchAgent(fixture, "quickfix-on").launch.env.STRIDETERM_INTERNAL_MCP_URL).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/internal-mcp$/,
    );
    expect(launchAgent(fixture, "quickfix-off").launch).toBeNull();
    expect(launchAgent(fixture, "provider").launch).toBeNull();
  });

  test("deleting a managed review parent leaves a task worktree and session intact", async () => {
    const repo = await createRepo();
    const quickfixPath = path.join(repo, "quickfix", "feature");
    const taskPath = path.join(repo, ".strideterm", "tree", "task", "review-fix");
    await fs.mkdir(quickfixPath, { recursive: true });
    await fs.mkdir(taskPath, { recursive: true });
    const taskSessionId = createSessionId("task-child", "worker");
    const quickfix = parentWorkspace(repo, {
      id: "quickfix-parent",
      cwd: quickfixPath,
      quickfix: { connectionId: "ado-main", parentWorkspaceId: "provider" },
      review: {
        provider: "azure-devops",
        prKey: "",
        checkout: { mode: "managed-worktree", rootPath: quickfixPath, cacheRepoPath: repo },
      },
    });
    const task = {
      id: "task-child",
      name: "Review task",
      kind: "task",
      cwd: taskPath,
      profileId: "default",
      task: { taskId: "task-id", parentWorkspaceId: "quickfix-parent", worktreeBase: repo, state: "running" },
      panels: [{ id: "worker", title: "Worker", command: "claude" }],
    };
    const fixture = await createMcpFixture({ workspaces: [quickfix, task] });
    fixture.sessionManager.sessions.set(taskSessionId, {
      id: taskSessionId,
      status: "running",
      workspaceId: task.id,
      panelId: "worker",
      kind: "terminal",
    });

    await fixture.runtime.deleteWorkspace("quickfix-parent", {
      deleteFromDisk: true,
      diskPath: quickfixPath,
      skipGitRefresh: true,
    });

    expect(fixture.store.getState().workspaces.map((workspace: any) => workspace.id)).toContain("task-child");
    expect(fixture.sessionManager.sessions.has(taskSessionId)).toBe(true);
    await expect(fs.access(taskPath)).resolves.toBeUndefined();
    await expect(fs.access(quickfixPath)).rejects.toThrow();
  });

  test("an OpenCode terminal gets the grant in its env and config, a Copilot one by placeholder, and Gemini one by a settings file naming variables", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          panels: [
            { id: "agent", title: "OpenCode", command: "opencode --model anthropic/sonnet" },
            { id: "copilot", title: "Copilot", command: "copilot" },
            { id: "gemini", title: "Gemini", command: "gemini" },
          ],
        }),
      ],
    });

    const { launch } = launchAgent(fixture);
    const capability = launch.env.STRIDETERM_INTERNAL_MCP_CAPABILITY;
    expect(launch.file).toMatch(/opencode(\.cmd)?$/u);
    expect(launch.args).toEqual(["--model", "anthropic/sonnet"]);
    const mcp = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT).mcp.strideterm;
    expect(mcp.environment).toMatchObject({
      STRIDETERM_INTERNAL_MCP_URL: launch.env.STRIDETERM_INTERNAL_MCP_URL,
      STRIDETERM_INTERNAL_MCP_CAPABILITY: capability,
    });
    expect(mcp.command.at(-1)).toBe("--internal-mcp");
    expect(launch.args.join(" ")).not.toContain(capability);
    expect(JSON.stringify(fixture.store.getState())).not.toContain(capability);

    const copilot = launchAgent(fixture, "parent", "copilot").launch;
    const copilotCapability = copilot.env.STRIDETERM_INTERNAL_MCP_CAPABILITY;
    const copilotConfig = JSON.parse(copilot.args[copilot.args.indexOf("--additional-mcp-config") + 1]);
    expect(copilotConfig.mcpServers.strideterm.env.STRIDETERM_INTERNAL_MCP_CAPABILITY).toBe(
      "${STRIDETERM_INTERNAL_MCP_CAPABILITY}",
    );
    expect(copilot.args.join(" ")).not.toContain(copilotCapability);

    const workspace = fixture.store.getState().workspaces.find((item: any) => item.id === "parent")!;
    const gemini = fixture.sessionManager.getSessionLaunch({
      workspace,
      panel: workspace.panels[2],
      sessionId: createSessionId("parent", "gemini"),
    });
    expect(gemini.file).toMatch(/gemini(.cmd)?$/u);
    const settingsPath = gemini.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    expect(settingsPath).toMatch(/gemini-mcp/u);
    const geminiCapability = gemini.env.STRIDETERM_INTERNAL_MCP_CAPABILITY;
    expect(geminiCapability).toBeTruthy();
    const written = await fs.readFile(settingsPath, "utf8");
    expect(JSON.parse(written).mcpServers.strideterm.env.STRIDETERM_INTERNAL_MCP_CAPABILITY).toBe(
      "${STRIDETERM_INTERNAL_MCP_CAPABILITY}",
    );
    expect(written).not.toContain(geminiCapability);
    expect(gemini.args.join(" ")).not.toContain(geminiCapability);
  });

  test("prepare reports what is missing and creates nothing", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const before = fixture.store.getState().workspaces.length;

    const { status, result } = await call("prepare", {});
    expect(status).toBe(200);
    expect(result.status).toBe("requires_input");
    expect(result.missingInputs).toEqual(
      expect.arrayContaining([
        "assignment",
        "worker.providerId",
        "worker.model",
        "judge.providerId",
        "judge.model",
        "checkout.mode",
      ]),
    );
    expect(result.defaults.worker).toEqual({ providerId: "claude", model: "sonnet" });
    expect(result.choices.providers.map((p: { id: string }) => p.id)).toContain("codex");
    expect(fixture.store.getState().workspaces).toHaveLength(before);
    await expect(fs.stat(path.join(repo, ".strideterm"))).rejects.toThrow();
  });

  test("defaults come from the user's taskDefaults settings", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo)],
      settings: {
        taskDefaults: {
          workerProvider: { providerId: "codex", model: "gpt-5.1" },
          judgeProvider: { providerId: "gemini", model: "" },
        },
      },
    });
    const { launch } = launchAgent(fixture);
    const { result } = await brokerClient(launch)("prepare", {});
    expect(result.defaults).toEqual({
      worker: { providerId: "codex", model: "gpt-5.1" },
      judge: { providerId: "gemini", model: "" },
      maxRounds: 10,
      isolated: false,
    });
  });

  test("a role's effort is validated against its provider and reaches the launched command", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo)],
      settings: {
        taskDefaults: {
          workerProvider: { providerId: "claude", model: "sonnet" },
          judgeProvider: { providerId: "codex", model: "gpt-6.1-sol", effort: "xhigh" },
        },
      },
    });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const empty = await call("prepare", {});
    expect(empty.result.defaults.judge).toEqual({ providerId: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
    const codex = empty.result.choices.providers.find((p: { id: string }) => p.id === "codex");
    expect(codex.effortLevels).toContain("xhigh");
    expect(empty.result.choices.providers.find((p: { id: string }) => p.id === "gemini").effortLevels).toEqual([]);

    const refused = await call(
      "prepare",
      readyInput({ judge: { providerId: "claude", model: "opus", effort: "minimal" } }),
    );
    expect(refused.result.status).toBe("requires_input");
    expect(refused.result.errors).toEqual([
      expect.objectContaining({ code: "invalid_request", field: "judge.effort" }),
    ]);

    const { prepared, started } = await prepareAndStart(
      call,
      readyInput({ judge: { providerId: "claude", model: "opus", effort: "xhigh" } }),
    );
    expect(prepared.summary.judge.command).toContain("--model opus --effort xhigh");
    expect(prepared.summary.worker.command).not.toContain("--effort");
    await waitForOperation(call, started.result.operationId);
    const task = taskWorkspaces(fixture)[0] as any;
    expect(task.panels.find((panel: any) => panel.id === task.task.judgePanelId).command).toContain("--effort xhigh");
    expect(task.task.judgeProviderConfig.effort).toBe("xhigh");
  });

  test("a start must carry the hash of the approved summary", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const prepared = await call(
      "prepare",
      readyInput({ worker: { providerId: "claude", model: "my-custom-model-1" } }),
    );
    expect(prepared.result.status).toBe("ready");
    expect(prepared.result.summary.assignment).toBe("Add a greeting to README.md");
    expect(prepared.result.summary.worker.model).toBe("my-custom-model-1");
    expect(prepared.result.summary.worker.command).toContain("--model my-custom-model-1");

    const wrong = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: "0".repeat(64),
      idempotencyKey: "key-wrong-hash",
    });
    expect(wrong.status).toBe(409);
    expect(wrong.error?.code).toBe("needs_reprepare");
    expect(taskWorkspaces(fixture)).toHaveLength(0);
  });

  test("starts the pair asynchronously: standard child workspace, exact brief, idempotent retry", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const finished: unknown[] = [];
    fixture.runtime.on("operation:finished", (event: unknown) => finished.push(event));

    const { prepared, started } = await prepareAndStart(call, readyInput());
    expect(started.status).toBe(200);
    expect(started.result.status).toBe("accepted");
    const operationId = started.result.operationId as string;

    const settled = await waitForOperation(call, operationId);
    expect(settled.status).toBe("succeeded");
    expect(settled.step).toBe("ready");

    const tasks = taskWorkspaces(fixture);
    expect(tasks).toHaveLength(1);
    const task = tasks[0] as any;
    expect(task.task.parentWorkspaceId).toBe("parent");
    expect(task.profileId).toBe("default");
    expect(task.cwd).toBe(repo);
    expect(task.internalMcpEnabled).toBe(false);
    expect(task.panels.map((p: any) => p.title)).toEqual([
      "Dashboard",
      expect.stringContaining("Worker"),
      expect.stringContaining("Judge"),
    ]);
    expect(settled.workspaceId).toBe(task.id);
    const taskMd = await fs.readFile(path.join(repo, ".strideterm", "tasks", task.task.taskId, "TASK.md"), "utf8");
    expect(taskMd).toContain("Add a greeting to README.md");
    expect(fixture.store.getState().activeWorkspaceId).not.toBe(task.id);

    const again = await call("start", {
      preparationId: prepared.preparationId,
      approvedInputHash: prepared.inputHash,
      idempotencyKey: "key-0001-abcd",
    });
    expect(again.result.operationId).toBe(operationId);
    expect(again.result.replayed).toBe(true);
    const afterExpiry = await call("start", {
      preparationId: "prep-expired",
      approvedInputHash: prepared.inputHash,
      idempotencyKey: "key-0001-abcd",
    });
    expect(afterExpiry.result.operationId).toBe(operationId);
    const conflict = await call("start", {
      preparationId: prepared.preparationId,
      approvedInputHash: "1".repeat(64),
      idempotencyKey: "key-0001-abcd",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.error?.code).toBe("idempotency_conflict");
    expect(taskWorkspaces(fixture)).toHaveLength(1);

    await waitForFinishedEvents(finished, 1);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      operationId,
      kind: "task.provision",
      profileId: "default",
      workspaceId: task.id,
    });
    expect(operationFinishedSchema.safeParse(finished[0]).success).toBe(true);
    expect(fixture.runtime.getPayload().operations.lastResults.map((r: any) => r.operationId)).toContain(operationId);
  });

  test("spawns the Worker and Judge itself and types the prompt only once the Worker's agent went quiet", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo)],
      taskAgentReadiness: { quietMs: 150, timeoutMs: 5_000 },
    });
    const events: string[] = [];
    const ensureSession = fixture.sessionManager.ensureSession.bind(fixture.sessionManager);
    fixture.sessionManager.ensureSession = async (state: any, sessionId: any) => {
      const session = await ensureSession(state, sessionId);
      events.push(`spawn ${String(sessionId).split(":")[1]}`);
      // The agent draws its welcome screen a moment after the PTY is up.
      setTimeout(() => {
        events.push(`output ${String(sessionId).split(":")[1]}`);
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "Claude Code\r\n> " });
      }, 50);
      return session;
    };
    for (const method of ["writeToSession", "submitToSession"] as const) {
      const original = fixture.sessionManager[method].bind(fixture.sessionManager);
      fixture.sessionManager[method] = (sessionId: any, data: any) => {
        events.push(`write ${String(sessionId).split(":")[1]}`);
        return original(sessionId, data);
      };
    }
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const { started } = await prepareAndStart(call, readyInput());
    const settled = await waitForOperation(call, started.result.operationId);
    expect(settled.status).toBe("succeeded");

    const task = (taskWorkspaces(fixture)[0] as any).task;
    const worker = task.workerPanelId;
    const judge = task.judgePanelId;
    expect(fixture.sessionManager.sessions.has(createSessionId(settled.workspaceId, worker))).toBe(true);
    expect(fixture.sessionManager.sessions.has(createSessionId(settled.workspaceId, judge))).toBe(true);
    const firstWorkerWrite = events.indexOf(`write ${worker}`);
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`spawn ${worker}`));
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`spawn ${judge}`));
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`output ${worker}`));
    expect(task.promptSent).toBe(true);

    const detail = await call("task_get", { workspaceId: settled.workspaceId });
    expect(detail.result.runId).toMatch(new RegExp(`^${task.taskId}:\\d+$`));
    expect(detail.result.startedAt).toBe(new Date(task.startedAt).toISOString());
    expect((await call("operation_get", { operationId: started.result.operationId })).result.runId).toBe(
      detail.result.runId,
    );
  });

  test("a Telegram start of an inactive task spawns both agents and prompts only after the Worker went quiet", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo)],
      taskAgentReadiness: { quietMs: 150, timeoutMs: 5_000 },
    });
    const events: string[] = [];
    const ensureSession = fixture.sessionManager.ensureSession.bind(fixture.sessionManager);
    fixture.sessionManager.ensureSession = async (state: any, sessionId: any) => {
      const session = await ensureSession(state, sessionId);
      events.push(`spawn ${String(sessionId).split(":")[1]}`);
      setTimeout(() => {
        events.push(`output ${String(sessionId).split(":")[1]}`);
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "Claude Code\r\n> " });
      }, 50);
      return session;
    };
    for (const method of ["writeToSession", "submitToSession"] as const) {
      const original = fixture.sessionManager[method].bind(fixture.sessionManager);
      fixture.sessionManager[method] = (sessionId: any, data: any) => {
        events.push(`write ${String(sessionId).split(":")[1]}`);
        return original(sessionId, data);
      };
    }
    const created = await fixture.runtime.createTaskWorkspace({
      cwd: repo,
      parentWorkspaceId: "parent",
      description: "Telegram task",
      activate: false,
    });
    const workspaceId: string = created.workspaceId;
    const task = (): any => fixture.store.getState().workspaces.find((w: any) => w.id === workspaceId)?.task;

    fixture.runtime._telegramManagerForTest().emit("command", { type: "start-existing-task", workspaceId });
    for (let attempt = 0; attempt < 120 && !task()?.promptSent; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const { workerPanelId, judgePanelId } = task();
    expect(task().promptSent).toBe(true);
    expect(fixture.sessionManager.sessions.has(createSessionId(workspaceId, workerPanelId))).toBe(true);
    expect(fixture.sessionManager.sessions.has(createSessionId(workspaceId, judgePanelId))).toBe(true);
    const firstWorkerWrite = events.indexOf(`write ${workerPanelId}`);
    expect(firstWorkerWrite).toBeGreaterThan(-1);
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`spawn ${workerPanelId}`));
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`spawn ${judgePanelId}`));
    expect(firstWorkerWrite).toBeGreaterThan(events.indexOf(`output ${workerPanelId}`));
  });

  test("hands the task exact snapshots of host-supplied sources and never touches the originals", async () => {
    const repo = await createRepo();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-outside-"));
    tempPaths.push(outside);
    const plan = path.join(outside, "asdf.md");
    const body = "# Plan\n\nDo the thing.\nUnicode: žluťoučký kůň\n";
    await fs.writeFile(plan, body);
    const sha256 = (await import("node:crypto")).createHash("sha256").update(body).digest("hex");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const assignment = `Implementuj podle zadání v ${plan}`;
    const { prepared, started } = await prepareAndStart(
      call,
      readyInput({ assignment, sources: [{ path: plan, content: body, sha256 }] }),
    );
    expect(prepared.summary.sources[0]).toMatchObject({ path: plan, sha256, access: "host-provided" });
    expect(prepared.summary.sourceDelivery).toMatch(/snapshot/i);
    const settled = await waitForOperation(call, started.result.operationId);
    expect(settled.status).toBe("succeeded");

    const task = taskWorkspaces(fixture)[0] as any;
    const dir = path.join(repo, ".strideterm", "tasks", task.task.taskId);
    const snapshot = path.join(dir, "sources", "01-asdf.md");
    expect(await fs.readFile(snapshot, "utf8")).toBe(body);
    const taskMd = await fs.readFile(path.join(dir, "TASK.md"), "utf8");
    expect(taskMd).toContain("Implementuj podle zadání v .strideterm/tasks/");
    expect(taskMd).toContain(`/sources/01-asdf.md`);
    expect(taskMd).toContain(`snapshot of \`${plan}\``);
    expect(taskMd).toContain(sha256);
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "sources", "SOURCES.json"), "utf8"));
    expect(manifest.sources[0]).toMatchObject({ originPath: plan, sha256, access: "host-provided" });
    // the original is untouched and its directory was not copied
    expect(await fs.readFile(plan, "utf8")).toBe(body);
    expect(await fs.readdir(path.join(dir, "sources"))).toEqual(["01-asdf.md", "SOURCES.json"]);
  });

  test("source problems block ready and name the field", async () => {
    const repo = await createRepo();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-outside-"));
    tempPaths.push(outside);
    const secret = path.join(outside, "secret.md");
    await fs.writeFile(secret, "outside the roots");
    await fs.writeFile(path.join(repo, "inside.md"), "inside the roots");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const outsideResult = await call("prepare", readyInput({ sources: [{ path: secret }] }));
    expect(outsideResult.result.status).toBe("requires_input");
    expect(outsideResult.result.errors[0]).toMatchObject({ code: "file_not_accessible", field: "sources[0].content" });
    expect(outsideResult.result.missingInputs).toContain("sources[0].content");

    // a path inside the workspace is readable by the runtime within its own grant
    const inside = await call("prepare", readyInput({ sources: [{ path: "inside.md" }] }));
    expect(inside.result.status).toBe("ready");
    expect(inside.result.summary.sources[0]).toMatchObject({ access: "runtime-read", bytes: 16 });

    const badHash = await call(
      "prepare",
      readyInput({ sources: [{ path: secret, content: "text", sha256: "a".repeat(64) }] }),
    );
    expect(badHash.result.status).toBe("requires_input");
    expect(badHash.result.errors[0]).toMatchObject({ code: "invalid_request", field: "sources[0].sha256" });

    const binary = await call("prepare", readyInput({ sources: [{ path: secret, content: "a\u0000b" }] }));
    expect(binary.result.errors[0]).toMatchObject({ code: "invalid_request", field: "sources[0].content" });
  });

  test("a source that changes between prepare and start is refused as needs_reprepare", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "spec.md"), "version one");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const prepared = await call("prepare", readyInput({ sources: [{ path: "spec.md" }] }));
    expect(prepared.result.status).toBe("ready");
    await fs.writeFile(path.join(repo, "spec.md"), "version two");

    const started = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: prepared.result.inputHash,
      idempotencyKey: "key-source-changed",
    });
    expect(started.status).toBe(409);
    expect(started.error?.code).toBe("needs_reprepare");
    expect(taskWorkspaces(fixture)).toHaveLength(0);
  });

  test("a new worktree starts from the prepared commit on a new branch and leaves dirty changes behind", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "dirty.txt"), "uncommitted");
    const head = await git(repo, "rev-parse", "HEAD");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const input = readyInput({ checkout: { mode: "worktree", branch: "feature/mcp-task" } });
    const { prepared, started } = await prepareAndStart(call, input);
    expect(prepared.summary.checkout).toMatchObject({
      mode: "worktree",
      repository: repo,
      newBranch: "feature/mcp-task",
      baseCommit: head,
      sourceHasUncommittedChanges: true,
    });
    const settled = await waitForOperation(call, started.result.operationId);
    expect(settled.status).toBe("succeeded");
    expect(settled.artifacts.worktree).toMatchObject({ branch: "feature/mcp-task", baseCommit: head });

    const treePath = path.join(repo, ".strideterm", "tree", "feature-mcp-task");
    const task = taskWorkspaces(fixture)[0] as any;
    expect(task.cwd).toBe(treePath);
    expect(task.task.worktreeBranch).toBe("feature/mcp-task");
    expect(task.task.worktreeBase).toBe(repo);
    expect(await git(treePath, "rev-parse", "HEAD")).toBe(head);
    expect(await git(treePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/mcp-task");
    await expect(fs.stat(path.join(treePath, "dirty.txt"))).rejects.toThrow();
    // still a standard child of the source workspace, in the same profile
    expect(task.task.parentWorkspaceId).toBe("parent");
    expect(task.profileId).toBe("default");
  });

  test("a head that moved since prepare changes the hash, so the worktree is never built on a different base", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const prepared = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "moved-head" } }));
    expect(prepared.result.status).toBe("ready");
    await fs.writeFile(path.join(repo, "second.txt"), "2");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "second");

    const started = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: prepared.result.inputHash,
      idempotencyKey: "key-head-moved",
    });
    expect(started.status).toBe(409);
    expect(started.error?.code).toBe("needs_reprepare");
    await expect(fs.stat(path.join(repo, ".strideterm", "tree", "moved-head"))).rejects.toThrow();
  });

  test("branch and folder collisions are conflicts, never a silent attach to what exists", async () => {
    const repo = await createRepo();
    await git(repo, "branch", "taken");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const branchTaken = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "taken" } }));
    expect(branchTaken.result.status).toBe("requires_input");
    expect(branchTaken.result.errors[0]).toMatchObject({ code: "checkout_conflict", field: "checkout.branch" });

    // "a/b" and "a-b" fold to one folder
    const first = await prepareAndStart(
      call,
      readyInput({ checkout: { mode: "worktree", branch: "a/b" } }),
      "key-folder-a",
    );
    expect((await waitForOperation(call, first.started.result.operationId)).status).toBe("succeeded");
    const second = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "a-b" } }));
    expect(second.result.errors[0]).toMatchObject({ code: "checkout_conflict" });
    expect(second.result.errors[0].message).toMatch(/already exists/);
    const invalid = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "bad..name" } }));
    expect(invalid.result.errors[0]).toMatchObject({ code: "invalid_request", field: "checkout.branch" });
  });

  test("a second task over a directory another active task works in is refused before any side effect", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const first = await prepareAndStart(call, readyInput(), "key-first-task");
    expect((await waitForOperation(call, first.started.result.operationId)).status).toBe("succeeded");
    const task = taskWorkspaces(fixture)[0] as any;
    await fixture.store.mutate((draft: any) => {
      draft.workspaces.find((w: any) => w.id === task.id).task.state = "running";
    });

    const second = await call("prepare", readyInput({ assignment: "Another" }));
    expect(second.result.errors[0]).toMatchObject({ code: "checkout_conflict" });
    expect(taskWorkspaces(fixture)).toHaveLength(1);
  });

  test("a multi-repository workspace asks which repository a worktree comes from", async () => {
    const repoA = await createRepo("internal-mcp-a-");
    const repoB = await createRepo("internal-mcp-b-");
    const stranger = await createRepo("internal-mcp-stranger-");
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-parent-"));
    tempPaths.push(parent);
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(parent, { gitRoots: [repoA, repoB] })],
    });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const open = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "multi" } }));
    expect(open.result.missingInputs).toContain("repository");
    expect(open.result.choices.checkout.repositories.map((r: any) => r.path)).toEqual([fwd(repoA), fwd(repoB)]);

    const refused = await call(
      "prepare",
      readyInput({ checkout: { mode: "worktree", branch: "multi", repository: stranger } }),
    );
    expect(refused.result.errors[0]).toMatchObject({ code: "scope_denied", field: "checkout.repository" });

    const { prepared, started } = await prepareAndStart(
      call,
      readyInput({ checkout: { mode: "worktree", branch: "multi", repository: repoB } }),
    );
    expect(fwd(prepared.summary.checkout.repository)).toBe(fwd(repoB));
    expect((await waitForOperation(call, started.result.operationId)).status).toBe("succeeded");
    expect(fwd((taskWorkspaces(fixture)[0] as any).cwd)).toBe(fwd(path.join(repoB, ".strideterm", "tree", "multi")));
  });

  test("'here' keeps the working directory, its roots and its uncommitted changes, even outside a repository", async () => {
    const repoA = await createRepo("internal-mcp-a-");
    const repoB = await createRepo("internal-mcp-b-");
    await fs.writeFile(path.join(repoA, "wip.txt"), "work in progress");
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-here-"));
    tempPaths.push(parent);
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(parent, { gitRoots: [repoA, repoB] })],
    });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const { prepared, started } = await prepareAndStart(call, readyInput());
    expect(prepared.summary.checkout).toMatchObject({
      mode: "here",
      cwd: parent,
      gitRoots: [fwd(repoA), fwd(repoB)],
      hasUncommittedChanges: true,
    });
    expect(prepared.summary.checkout.repositories).toEqual([
      expect.objectContaining({ path: fwd(repoA), uncommittedChanges: true }),
      expect.objectContaining({ path: fwd(repoB), uncommittedChanges: false }),
    ]);
    expect((await waitForOperation(call, started.result.operationId)).status).toBe("succeeded");
    const task = taskWorkspaces(fixture)[0] as any;
    expect(task.cwd).toBe(parent);
    expect(task.gitRoots).toEqual([fwd(repoA), fwd(repoB)]);
    expect(await fs.readFile(path.join(repoA, "wip.txt"), "utf8")).toBe("work in progress");
  });

  test("the same directory in two profiles stays separate: lists, reads and operations", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      profiles: [
        { id: "default", name: "Default", workspaceIds: [] },
        { id: "other", name: "Other", workspaceIds: [] },
      ],
      workspaces: [
        parentWorkspace(repo),
        parentWorkspace(repo, { id: "parent-b", name: "Parent B", profileId: "other" }),
      ],
    });
    const a = brokerClient(launchAgent(fixture, "parent").launch);
    const b = brokerClient(launchAgent(fixture, "parent-b").launch);

    const started = await prepareAndStart(a, readyInput(), "key-profile-a");
    expect((await waitForOperation(a, started.started.result.operationId)).status).toBe("succeeded");
    const taskA = taskWorkspaces(fixture)[0] as any;
    expect(taskA.profileId).toBe("default");

    expect((await a("task_list", {})).result.tasks).toHaveLength(1);
    expect((await b("task_list", {})).result.tasks).toHaveLength(0);
    const foreignGet = await b("task_get", { workspaceId: taskA.id });
    expect(foreignGet.status).toBe(404);
    expect(foreignGet.error?.code).toBe("task_not_found");
    const foreignOp = await b("operation_get", { operationId: started.started.result.operationId });
    expect(foreignOp.status).toBe(404);
    expect(foreignOp.error?.code).toBe("operation_not_found");

    // profile B can run its own task at the same path; the guard is per profile
    const startedB = await prepareAndStart(b, readyInput(), "key-profile-b");
    expect((await waitForOperation(b, startedB.started.result.operationId)).status).toBe("succeeded");
    const taskB = taskWorkspaces(fixture).find((w: any) => w.profileId === "other") as any;
    expect(taskB.task.parentWorkspaceId).toBe("parent-b");
    // the same idempotency key means nothing across workspaces
    expect(startedB.started.result.operationId).not.toBe(started.started.result.operationId);
  });

  test("the profile and workspace come from the grant; a body cannot name another", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      profiles: [
        { id: "default", name: "Default", workspaceIds: [] },
        { id: "other", name: "Other", workspaceIds: [] },
      ],
      workspaces: [parentWorkspace(repo), parentWorkspace(repo, { id: "parent-b", profileId: "other" })],
    });
    const call = brokerClient(launchAgent(fixture, "parent").launch);
    const wrongWorkspace = await call("prepare", readyInput({ workspaceId: "parent-b" }));
    expect(wrongWorkspace.status).toBe(403);
    expect(wrongWorkspace.error?.code).toBe("scope_denied");
    const unknownField = await call("prepare", readyInput({ profileId: "other" }));
    expect(unknownField.status).toBe(400);
    expect(unknownField.error?.code).toBe("invalid_request");
    const unknownOperation = await fetch(launchAgent(fixture, "parent").launch.env.STRIDETERM_INTERNAL_MCP_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + "x".repeat(43), "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "task_list", input: {} }),
    });
    expect(unknownOperation.status).toBe(401);
  });

  test("closing the planning terminal or revoking the grant stops later calls but not an accepted start", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch, sessionId } = launchAgent(fixture);
    const call = brokerClient(launch);
    const { started } = await prepareAndStart(call, readyInput({ checkout: { mode: "worktree", branch: "survives" } }));
    expect(started.result.status).toBe("accepted");

    // the planning terminal goes away right after the start
    fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 0, intentional: false });
    fixture.sessionManager.sessions.delete(sessionId);
    const refused = await call("task_list", {});
    expect([401, 403]).toContain(refused.status);

    // and the opt-in is switched off for good measure
    const workspace = fixture.store.getState().workspaces.find((w: any) => w.id === "parent");
    await fixture.runtime.saveWorkspace({ ...workspace, internalMcpEnabled: false });

    for (let attempt = 0; attempt < 200 && taskWorkspaces(fixture).length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const operation = fixture.runtime.getPayload().operations;
    for (
      let attempt = 0;
      attempt < 200 && operation.running.length + fixture.runtime.getPayload().operations.running.length > 0;
      attempt += 1
    ) {
      if (fixture.runtime.getPayload().operations.running.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(taskWorkspaces(fixture)).toHaveLength(1);
    expect(fixture.runtime.getPayload().operations.lastResults[0]).toMatchObject({ kind: "task.provision" });
    expect("result" in fixture.runtime.getPayload().operations.lastResults[0]).toBe(true);
  });

  test("a failure after acceptance is the operation's result, with the artifacts it left", async () => {
    const repo = await createRepo();
    let failWorktreeAdd = false;
    const flaky = vi.fn(async (cmd: string, args: string[], opts?: unknown) => {
      if (failWorktreeAdd && cmd === "git" && args[0] === "worktree" && args[1] === "add") {
        throw { stderr: "fatal: simulated disk failure", error: new Error("simulated") };
      }
      return execFileText(cmd, args, opts as any);
    });
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)], execFileTextImpl: flaky });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const finished: any[] = [];
    fixture.runtime.on("operation:finished", (event: unknown) => finished.push(event));

    const prepared = await call("prepare", readyInput({ checkout: { mode: "worktree", branch: "will-fail" } }));
    expect(prepared.result.status).toBe("ready");
    failWorktreeAdd = true;
    const started = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: prepared.result.inputHash,
      idempotencyKey: "key-will-fail",
    });
    expect(started.status).toBe(200);
    const settled = await waitForOperation(call, started.result.operationId);
    expect(settled.status).toBe("failed");
    expect(settled.error.message).toContain("simulated disk failure");
    expect(taskWorkspaces(fixture)).toHaveLength(0);
    await waitForFinishedEvents(finished, 1);
    expect(finished).toHaveLength(1);
    expect(finished[0].error.message).toContain("simulated disk failure");
    // a retry of the same request answers with the recorded failure, not a second attempt
    const retry = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: prepared.result.inputHash,
      idempotencyKey: "key-will-fail",
    });
    expect(retry.result.operationId).toBe(started.result.operationId);
    expect(retry.result.replayed).toBe(true);
    // and the record can be dropped explicitly, which frees the key
    expect(await fixture.runtime.discardOperation(started.result.operationId)).toBe(true);
    expect((await call("operation_get", { operationId: started.result.operationId })).status).toBe(404);
  });

  test("task_list and task_get answer with bounded, profile-scoped runner state", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const first = await prepareAndStart(call, readyInput({ assignment: "First task" }), "key-list-0001");
    const done = await waitForOperation(call, first.started.result.operationId);
    const taskWorkspace = taskWorkspaces(fixture)[0] as any;
    await fixture.store.mutate((draft: any) => {
      const ws = draft.workspaces.find((w: any) => w.id === taskWorkspace.id);
      ws.task.state = "paused";
    });
    const second = await prepareAndStart(
      call,
      readyInput({ assignment: "Second task", checkout: { mode: "worktree", branch: "second-task" } }),
      "key-list-0002",
    );
    await waitForOperation(call, second.started.result.operationId);

    const page1 = await call("task_list", { limit: 1 });
    expect(page1.result.tasks).toHaveLength(1);
    expect(page1.result.nextCursor).toBeTruthy();
    const page2 = await call("task_list", { limit: 1, cursor: page1.result.nextCursor });
    expect(page2.result.tasks).toHaveLength(1);
    expect(page2.result.nextCursor).toBeNull();
    expect(new Set([page1.result.tasks[0].workspaceId, page2.result.tasks[0].workspaceId]).size).toBe(2);
    expect(JSON.stringify(page1.result)).not.toContain("First task");

    const detail = await call("task_get", { workspaceId: done.workspaceId });
    expect(detail.status).toBe(200);
    expect(detail.result).toMatchObject({
      workspaceId: done.workspaceId,
      taskId: taskWorkspace.task.taskId,
      state: "paused",
      worker: { providerId: "claude", model: "sonnet" },
      judge: { providerId: "claude", model: "opus" },
      maxRounds: 10,
    });
    expect(detail.result.runId).toBeTruthy();
    expect(detail.result.runId).not.toBe(first.started.result.operationId);
    expect(detail.result).not.toHaveProperty("description");
    expect(detail.result.log.untrusted).toBe(true);

    const idle = await call("task_list", { activeOnly: true });
    expect(
      idle.result.tasks.every((t: any) =>
        ["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"].includes(t.state),
      ),
    ).toBe(true);
  });
});
