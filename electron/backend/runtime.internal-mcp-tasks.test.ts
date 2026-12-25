import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSessionId } from "./default-state.js";
import { ClaudeProvider } from "./providers/claude-provider.js";
import { registerRuntimeCleanup, tempPaths, makeTaskWorkspace } from "../../test/helpers/runtime-harness.js";
import {
  createRepo,
  createMcpFixture,
  parentWorkspace,
  launchAgent,
  brokerClient,
  prepareAndStart,
  readyInput,
  waitForOperation,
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
  beforeEach(() => {
    vi.spyOn(ClaudeProvider.prototype, "checkAvailability").mockResolvedValue({ available: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("task_get pages the structured log by cursor and bounds the entries", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const { started } = await prepareAndStart(call, readyInput());
    const done = await waitForOperation(call, started.result.operationId);
    const task = taskWorkspaces(fixture)[0] as any;
    const logPath = path.join(repo, ".strideterm", "tasks", task.task.taskId, "TASK_LOG.jsonl");
    const lines = Array.from({ length: 7 }, (_, i) =>
      JSON.stringify({ ts: `2026-01-01T00:00:0${i}Z`, event: `e${i}`, round: 1, detail: "x".repeat(900) }),
    );
    await fs.writeFile(logPath, lines.join("\n") + "\n");

    const tail = await call("task_get", { workspaceId: done.workspaceId, logLimit: 3 });
    expect(tail.result.log.entries.map((e: any) => e.event)).toEqual(["e0", "e1", "e2"]);
    expect(tail.result.log.entries[0].detail).toHaveLength(500);
    const next = await call("task_get", {
      workspaceId: done.workspaceId,
      logLimit: 3,
      logCursor: tail.result.log.nextCursor,
    });
    expect(next.result.log.entries.map((e: any) => e.event)).toEqual(["e3", "e4", "e5"]);
    const last = await call("task_get", {
      workspaceId: done.workspaceId,
      logLimit: 3,
      logCursor: next.result.log.nextCursor,
    });
    expect(last.result.log.entries.map((e: any) => e.event)).toEqual(["e6"]);

    await fs.appendFile(
      logPath,
      JSON.stringify({ ts: "2026-01-01T00:01:00Z", event: "e7", round: 1 }) + String.fromCharCode(10),
    );
    const appended = await call("task_get", {
      workspaceId: done.workspaceId,
      logCursor: last.result.log.nextCursor,
    });
    expect(appended.result.log.entries.map((e: any) => e.event)).toEqual(["e7"]);
  });

  test("task_get log paging is byte-exact when the 64 KiB window ends on a newline", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const { started } = await prepareAndStart(call, readyInput());
    const done = await waitForOperation(call, started.result.operationId);
    const task = taskWorkspaces(fixture)[0] as any;
    const logPath = path.join(repo, ".strideterm", "tasks", task.task.taskId, "TASK_LOG.jsonl");
    const lineOf = (i: number) => {
      const base = { ts: "2026-01-01T00:00:00Z", event: `e${i}`, round: 1, detail: "" };
      const pad = 2047 - Buffer.byteLength(JSON.stringify(base));
      return JSON.stringify({ ...base, detail: "x".repeat(pad) });
    };
    const lines = Array.from({ length: 33 }, (_, i) => lineOf(i));
    expect(lines.every((line) => Buffer.byteLength(line) === 2047)).toBe(true);
    await fs.writeFile(logPath, lines.join("\n") + "\n");

    const first = await call("task_get", { workspaceId: done.workspaceId, logCursor: "0", logLimit: 50 });
    expect(first.result.log.entries).toHaveLength(32);
    expect(first.result.log.nextCursor).toBe("65536");
    const second = await call("task_get", {
      workspaceId: done.workspaceId,
      logCursor: first.result.log.nextCursor,
      logLimit: 50,
    });
    expect(second.result.log.entries.map((e: any) => e.event)).toEqual(["e32"]);
  });

  test("task_get log paging stays on entry boundaries when the tail window starts inside a multi-byte character", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const { started } = await prepareAndStart(call, readyInput());
    const done = await waitForOperation(call, started.result.operationId);
    const task = taskWorkspaces(fixture)[0] as any;
    const logPath = path.join(repo, ".strideterm", "tasks", task.task.taskId, "TASK_LOG.jsonl");
    for (const shift of [0, 1, 2]) {
      const lines = Array.from({ length: 200 }, (_, i) =>
        JSON.stringify({
          ts: "2026-01-01T00:00:00Z",
          event: `e${i}`,
          round: 1,
          detail: "€".repeat(300) + "x".repeat(shift),
        }),
      );
      await fs.writeFile(logPath, lines.join("\n") + "\n");
      const first = await call("task_get", { workspaceId: done.workspaceId, logLimit: 3 });
      const firstEvents = first.result.log.entries.map((e: any) => e.event);
      expect(firstEvents).not.toContain("unparsable-line");
      const second = await call("task_get", {
        workspaceId: done.workspaceId,
        logLimit: 3,
        logCursor: first.result.log.nextCursor,
      });
      const secondEvents = second.result.log.entries.map((e: any) => e.event);
      expect(secondEvents).not.toContain("unparsable-line");
      const firstIndex = Number(firstEvents[0].slice(1));
      expect(firstEvents).toEqual([firstIndex, firstIndex + 1, firstIndex + 2].map((i) => `e${i}`));
      expect(secondEvents).toEqual([firstIndex + 3, firstIndex + 4, firstIndex + 5].map((i) => `e${i}`));
    }
  });

  test("a runtime-read source that is not valid UTF-8 is refused instead of snapshotted as U+FFFD", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "broken.md"), Buffer.from([0x41, 0xf0, 0x9f, 0x98, 0x42, 0x0a]));
    await fs.writeFile(path.join(repo, "fine.md"), "České znaky ✓\n");
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);

    const broken = await call("prepare", readyInput({ sources: [{ path: "broken.md" }] }));
    expect(broken.result.status).toBe("requires_input");
    expect(broken.result.errors[0]).toMatchObject({ code: "file_not_accessible", field: "sources[0].content" });
    const fine = await call("prepare", readyInput({ sources: [{ path: "fine.md" }] }));
    expect(fine.result.status).toBe("ready");
    expect(fine.result.summary.sources[0].bytes).toBe(Buffer.byteLength("České znaky ✓\n"));
  });

  test("a change of the roots a 'here' task would carry between prepare and start is needs_reprepare", async () => {
    const repoA = await createRepo("internal-mcp-a-");
    const repoB = await createRepo("internal-mcp-b-");
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-here-"));
    tempPaths.push(parent);
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(parent, { gitRoots: [repoA, repoB] })],
    });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const prepared = await call("prepare", readyInput());
    expect(prepared.result.status).toBe("ready");
    await fixture.store.mutate((draft: any) => {
      draft.workspaces.find((w: any) => w.id === "parent").gitRoots = [repoA];
    });

    const started = await call("start", {
      preparationId: prepared.result.preparationId,
      approvedInputHash: prepared.result.inputHash,
      idempotencyKey: "key-roots-changed",
    });
    expect(started.status).toBe(409);
    expect(started.error?.code).toBe("needs_reprepare");
    expect(taskWorkspaces(fixture)).toHaveLength(0);
  });

  test("a failure after the workspace was persisted still records its workspaceId on the operation", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const mutate = fixture.store.mutate.bind(fixture.store);
    vi.spyOn(fixture.store, "mutate").mockImplementation(async (mutator: any) => {
      if (taskWorkspaces(fixture).length > 0) throw new Error("disk went away");
      return mutate(mutator);
    });
    const { started } = await prepareAndStart(
      call,
      readyInput({ checkout: { mode: "worktree", branch: "feature/late-failure" } }),
    );
    const failed = await waitForOperation(call, started.result.operationId);
    expect(failed.status).toBe("failed");
    expect(failed.error.code).toBe("internal_error");
    expect(failed.workspaceId).toBe(taskWorkspaces(fixture)[0].id);
  });

  test("a brief that would exceed the task form's limit once sources are added is refused at prepare", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const longPath = `${"d".repeat(120)}/`.repeat(8) + "spec.md";
    const sources = Array.from({ length: 10 }, (_, i) => ({ path: `${i}/${longPath}`, content: `source ${i}` }));
    const prepared = await call("prepare", readyInput({ assignment: "x".repeat(15_000), sources }));
    expect(prepared.result.status).toBe("requires_input");
    expect(prepared.result.errors[0]).toMatchObject({ code: "invalid_request", field: "assignment" });
    expect(taskWorkspaces(fixture)).toHaveLength(0);
  });

  test("a panel on a dialog shows up as awaitingUserInTerminal and leaves when the dialog does", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const { launch } = launchAgent(fixture);
    const call = brokerClient(launch);
    const { started } = await prepareAndStart(call, readyInput());
    const done = await waitForOperation(call, started.result.operationId);
    const task = taskWorkspaces(fixture)[0] as any;
    const workerSession = `${task.id}:${task.task.workerPanelId}`;
    expect((await call("task_get", { workspaceId: done.workspaceId })).result.awaitingUserInTerminal).toEqual([]);

    fixture.runtime.notifyAgentHook(workerSession, "permission_prompt", "Notification");
    expect((await call("task_get", { workspaceId: done.workspaceId })).result.awaitingUserInTerminal).toEqual([
      "worker",
    ]);
    expect(
      (await call("operation_get", { operationId: started.result.operationId })).result.awaitingUserInTerminal,
    ).toEqual(["worker"]);
    expect((await call("task_list", {})).result.tasks[0].awaitingUserInTerminal).toEqual(["worker"]);

    fixture.runtime.notifyAgentHook(workerSession, "idle_prompt", "Stop");
    expect((await call("task_get", { workspaceId: done.workspaceId })).result.awaitingUserInTerminal).toEqual([]);
  });

  test("only the desktop turns the workspace option on; a remote viewer keeps what is stored", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { jiraMcpEnabled: true }),
        parentWorkspace(repo, { id: "plain", name: "Plain", internalMcpEnabled: false, jiraMcpEnabled: false }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("plain").internalMcpEnabled).toBe(false);
    expect(byId("plain").jiraMcpEnabled).toBe(false);

    await fixture.runtime.saveWorkspace(
      { ...byId("plain"), internalMcpEnabled: true, jiraMcpEnabled: true },
      "remote:sess-1",
    );
    expect(byId("plain").internalMcpEnabled).toBe(false);
    expect(byId("plain").jiraMcpEnabled).toBe(false);
    await fixture.runtime.saveWorkspace(
      { ...byId("parent"), internalMcpEnabled: false, jiraMcpEnabled: false },
      "remote:sess-1",
    );
    expect(byId("parent").internalMcpEnabled).toBe(true);
    expect(byId("parent").jiraMcpEnabled).toBe(true);
    await fixture.runtime.saveWorkspace(
      {
        id: "fresh",
        name: "Fresh",
        kind: "terminal",
        cwd: repo,
        profileId: "default",
        internalMcpEnabled: true,
        jiraMcpEnabled: true,
        panels: [{ id: "p", title: "Shell", command: "" }],
      },
      "remote:sess-1",
    );
    expect(byId("fresh").internalMcpEnabled).toBe(false);
    expect(byId("fresh").jiraMcpEnabled).toBe(false);

    // the desktop (no remote viewer id) can switch it on and off
    await fixture.runtime.saveWorkspace({ ...byId("plain"), internalMcpEnabled: true });
    expect(byId("plain").internalMcpEnabled).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), jiraMcpEnabled: true });
    expect(byId("plain").jiraMcpEnabled).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), internalMcpEnabled: false });
    expect(byId("plain").internalMcpEnabled).toBe(false);

    // the workspace-wide SSH tools opt-in is desktop-only the same way
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sshMcpEnabled: true }, "remote:sess-1");
    expect(byId("plain").sshMcpEnabled).toBe(false);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sshMcpEnabled: true });
    expect(byId("plain").sshMcpEnabled).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sshMcpEnabled: false }, "remote:sess-1");
    expect(byId("plain").sshMcpEnabled).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), jiraMcpEnabled: false });
    expect(byId("plain").jiraMcpEnabled).toBe(false);
  });

  test.each(["githubMcpEnabled", "gitlabMcpEnabled"] as const)("%s is desktop-only to turn on", async (flag) => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { [flag]: true }),
        parentWorkspace(repo, { id: "plain", name: "Plain", [flag]: false }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("plain")[flag]).toBe(false);

    // a remote viewer cannot switch it on, for a stored workspace or a new one
    await fixture.runtime.saveWorkspace({ ...byId("plain"), [flag]: true }, "remote:sess-1");
    expect(byId("plain")[flag]).toBe(false);
    await fixture.runtime.saveWorkspace(
      {
        id: "fresh",
        name: "Fresh",
        kind: "terminal",
        cwd: repo,
        profileId: "default",
        [flag]: true,
        panels: [{ id: "p", title: "Shell", command: "" }],
      },
      "remote:sess-1",
    );
    expect(byId("fresh")[flag]).toBe(false);

    // an edit that does not mention the field keeps what is stored: only an explicit false narrows
    const { [flag]: _omitted, ...withoutField } = byId("parent");
    await fixture.runtime.saveWorkspace({ ...withoutField, name: "Renamed" }, "remote:sess-1");
    expect(byId("parent")[flag]).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("parent"), [flag]: false }, "remote:sess-1");
    expect(byId("parent")[flag]).toBe(false);

    // the desktop switches it on and off
    await fixture.runtime.saveWorkspace({ ...byId("plain"), [flag]: true });
    expect(byId("plain")[flag]).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), [flag]: false });
    expect(byId("plain")[flag]).toBe(false);
  });

  test("only the desktop turns isolation on and widens its allowlist; a remote viewer keeps what is stored", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { sandboxEnabled: true, sandboxAllowedDomains: ["api.example.com"] }),
        parentWorkspace(repo, { id: "plain", name: "Plain" }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("plain").sandboxEnabled).toBe(false);

    // a remote viewer can neither arm isolation nor change what it may reach ...
    await fixture.runtime.saveWorkspace(
      { ...byId("plain"), sandboxEnabled: true, sandboxAllowedDomains: ["evil.example.com"] },
      "remote:sess-1",
    );
    expect(byId("plain").sandboxEnabled).toBe(false);
    expect(byId("plain").sandboxAllowedDomains).toEqual([]);
    // ... nor switch it off or empty the list
    await fixture.runtime.saveWorkspace(
      { ...byId("parent"), sandboxEnabled: false, sandboxAllowedDomains: [] },
      "remote:sess-1",
    );
    expect(byId("parent").sandboxEnabled).toBe(true);
    expect(byId("parent").sandboxAllowedDomains).toEqual(["api.example.com"]);
    // a workspace a remote viewer creates starts without it
    await fixture.runtime.saveWorkspace(
      {
        id: "fresh",
        name: "Fresh",
        kind: "terminal",
        cwd: repo,
        profileId: "default",
        sandboxEnabled: true,
        sandboxAllowedDomains: ["evil.example.com"],
        panels: [{ id: "p", title: "Shell", command: "" }],
      },
      "remote:sess-1",
    );
    expect(byId("fresh").sandboxEnabled).toBe(false);
    expect(byId("fresh").sandboxAllowedDomains).toEqual([]);

    // the desktop can turn it on and off, but saving a copy of the workspace never writes the lists: they change
    // only through the destination rule handlers, so a stale dialog copy cannot undo the last answer
    await fixture.runtime.saveWorkspace({
      ...byId("plain"),
      sandboxEnabled: true,
      sandboxAllowedDomains: ["ok.example.com"],
      sandboxBlockedDomains: ["no.example.com"],
    });
    expect(byId("plain").sandboxEnabled).toBe(true);
    expect(byId("plain").sandboxAllowedDomains).toEqual([]);
    expect(byId("plain").sandboxBlockedDomains).toEqual([]);
    await fixture.runtime.saveWorkspace(
      { ...byId("parent"), sandboxAllowedDomains: [], sandboxBlockedDomains: ["evil.example.com"] },
      "remote:sess-1",
    );
    await fixture.runtime.saveWorkspace({ ...byId("parent"), sandboxAllowedDomains: [], sandboxBlockedDomains: [] });
    expect(byId("parent").sandboxAllowedDomains).toEqual(["api.example.com"]);
    expect(byId("parent").sandboxBlockedDomains).toEqual([]);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxEnabled: false });
    expect(byId("plain").sandboxEnabled).toBe(false);
  });

  test("reading the Keychain is turned on only at the desktop; a remote viewer can only turn it off", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { sandboxEnabled: true, sandboxKeychainRead: true }),
        parentWorkspace(repo, { id: "plain", name: "Plain", sandboxEnabled: true }),
        parentWorkspace(repo, { id: "task-a", name: "Task A", kind: "task", task: { parentWorkspaceId: "parent" } }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("plain").sandboxKeychainRead).toBe(false);

    // a remote viewer cannot switch it on, for a stored workspace or a new one
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxKeychainRead: true }, "remote:sess-1");
    expect(byId("plain").sandboxKeychainRead).toBe(false);
    await fixture.runtime.saveWorkspace(
      {
        id: "fresh",
        name: "Fresh",
        kind: "terminal",
        cwd: repo,
        profileId: "default",
        sandboxEnabled: true,
        sandboxKeychainRead: true,
        panels: [{ id: "p", title: "Shell", command: "" }],
      },
      "remote:sess-1",
    );
    expect(byId("fresh").sandboxKeychainRead).toBe(false);

    // an older client that omits the field keeps what is stored: only an explicit false narrows
    const { sandboxKeychainRead: _omitted, ...withoutField } = byId("parent");
    await fixture.runtime.saveWorkspace({ ...withoutField, name: "Renamed" }, "remote:sess-1");
    expect(byId("parent").sandboxKeychainRead).toBe(true);

    // the desktop switches it on; a task under the workspace inherits it
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxKeychainRead: true });
    expect(byId("plain").sandboxKeychainRead).toBe(true);
    await fixture.runtime.saveWorkspace(byId("parent"));
    expect(byId("task-a").sandboxKeychainRead).toBe(true);

    await fixture.runtime.saveWorkspace({ ...byId("parent"), sandboxKeychainRead: false }, "remote:sess-1");
    expect(byId("parent").sandboxKeychainRead).toBe(false);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxKeychainRead: false });
    expect(byId("plain").sandboxKeychainRead).toBe(false);
  });

  test("host commands are listed only at the desktop, validated on save, and a remote viewer keeps what is stored", async () => {
    const repo = await createRepo();
    const command = { name: "admin", program: "/usr/local/bin/admin", fixedArgs: [], blockedArgs: ["secret"] };
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { id: "plain", name: "Plain", sandboxEnabled: true })],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("plain").sandboxHostCommands).toEqual([]);

    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [command] });
    expect(byId("plain").sandboxHostCommands).toEqual([command]);

    // a remote viewer can neither add nor change nor drop them, whatever its copy carries
    await fixture.runtime.saveWorkspace(
      { ...byId("plain"), sandboxHostCommands: [{ ...command, name: "evil", blockedArgs: [] }] },
      "remote:sess-1",
    );
    expect(byId("plain").sandboxHostCommands).toEqual([command]);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [] }, "remote:sess-1");
    expect(byId("plain").sandboxHostCommands).toEqual([command]);
    const { sandboxHostCommands: _omitted, ...withoutField } = byId("plain");
    await fixture.runtime.saveWorkspace({ ...withoutField, name: "Renamed" }, "remote:sess-1");
    expect(byId("plain").sandboxHostCommands).toEqual([command]);
    // a workspace a remote viewer creates starts without any
    await fixture.runtime.saveWorkspace(
      {
        id: "fresh",
        name: "Fresh",
        kind: "terminal",
        cwd: repo,
        profileId: "default",
        sandboxEnabled: true,
        sandboxHostCommands: [command],
        panels: [{ id: "p", title: "Shell", command: "" }],
      },
      "remote:sess-1",
    );
    expect(byId("fresh").sandboxHostCommands).toEqual([]);

    // the desktop gets a sentence for an entry that cannot be saved, and nothing is stored
    await expect(
      fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [{ ...command, name: "bash" }] }),
    ).rejects.toThrow(/cannot be a host command name/u);
    await expect(
      fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [{ ...command, program: "node" }] }),
    ).rejects.toThrow(/script/u);
    await expect(
      fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [command, command] }),
    ).rejects.toThrow(/twice/u);
    expect(byId("plain").sandboxHostCommands).toEqual([command]);
  });

  test("tasks and automations carry their workspace's host commands, and a widening never outlives its parent's", async () => {
    const repo = await createRepo();
    const one = { name: "admin", program: "admin", fixedArgs: [], blockedArgs: [] };
    const two = { name: "other", program: "/opt/other", fixedArgs: ["-q"], blockedArgs: ["x y"] };
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { sandboxEnabled: true, sandboxKeychainRead: true, sandboxHostCommands: [one, two] }),
        parentWorkspace(repo, {
          id: "task-a",
          name: "Task A",
          kind: "task",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one, two],
          task: { parentWorkspaceId: "parent" },
        }),
        parentWorkspace(repo, {
          id: "task-b",
          name: "Companion",
          kind: "task",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one, two],
          task: { parentWorkspaceId: "task-a" },
        }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;

    // fewer commands at the parent: every descendant follows, and a save of a task cannot give it others
    await fixture.runtime.saveWorkspace({ ...byId("parent"), sandboxHostCommands: [two] });
    expect(byId("task-a").sandboxHostCommands).toEqual([two]);
    expect(byId("task-b").sandboxHostCommands).toEqual([two]);
    await fixture.runtime.saveWorkspace({ ...byId("task-a"), sandboxHostCommands: [one, two] });
    expect(byId("task-a").sandboxHostCommands).toEqual([two]);
    // the copies are independent of the parent's
    expect(byId("task-a").sandboxHostCommands).not.toBe(byId("parent").sandboxHostCommands);

    // isolation switched off in the same save that withdraws the Keychain and the commands: the children stay
    // isolated (it only narrows) but lose both
    await fixture.runtime.saveWorkspace({
      ...byId("parent"),
      sandboxEnabled: false,
      sandboxKeychainRead: false,
      sandboxHostCommands: [],
    });
    for (const id of ["task-a", "task-b"]) {
      expect(byId(id).sandboxEnabled).toBe(true);
      expect(byId(id).sandboxKeychainRead).toBe(false);
      expect(byId(id).sandboxHostCommands).toEqual([]);
    }
  });

  test("a save of the workspace merges its destination rules into a child's own instead of replacing them", async () => {
    const repo = await createRepo();
    const full = Array.from({ length: 100 }, (_, index) => `f${index}.example.com`);
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          sandboxEnabled: true,
          sandboxAllowedDomains: ["p-allow.example.com", "shared.example.com"],
          sandboxBlockedDomains: ["p-deny.example.com"],
        }),
        parentWorkspace(repo, {
          id: "task-a",
          name: "Task A",
          kind: "task",
          sandboxEnabled: true,
          sandboxAllowedDomains: [],
          sandboxBlockedDomains: ["own-deny.example.com", "shared.example.com"],
          task: { parentWorkspaceId: "parent" },
        }),
        parentWorkspace(repo, {
          id: "task-full",
          name: "Task Full",
          kind: "task",
          sandboxEnabled: true,
          sandboxAllowedDomains: full,
          task: { parentWorkspaceId: "parent" },
        }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;

    await fixture.runtime.saveWorkspace({ ...byId("parent"), name: "Renamed" });
    // the child's own "always deny" survives, its own rule wins over the parent's, and the parent's new ones arrive
    expect(byId("task-a").sandboxBlockedDomains).toEqual([
      "own-deny.example.com",
      "shared.example.com",
      "p-deny.example.com",
    ]);
    expect(byId("task-a").sandboxAllowedDomains).toEqual(["p-allow.example.com"]);
    // the cap of 100 is respected: the extras are skipped
    expect(byId("task-full").sandboxAllowedDomains).toEqual(full);
  });

  test("host commands of an isolated workspace are validated on save; with isolation off a bad entry is dropped, not refused", async () => {
    const repo = await createRepo();
    const script = path.join(repo, "tool.js");
    await fs.writeFile(script, "// tool\n");
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { id: "plain", name: "Plain", sandboxEnabled: true })],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    const entry = (over: Record<string, unknown>) => ({
      name: "tool",
      program: "node",
      fixedArgs: [script],
      blockedArgs: [],
      ...over,
    });

    // interpreters need an absolute path to an existing file; launchers are refused outright
    await expect(
      fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [entry({ fixedArgs: ["tool.js"] })] }),
    ).rejects.toThrow(/absolute path/u);
    await expect(
      fixture.runtime.saveWorkspace({
        ...byId("plain"),
        sandboxHostCommands: [entry({ fixedArgs: [path.join(repo, "missing.js")] })],
      }),
    ).rejects.toThrow(/does not exist/u);
    await expect(
      fixture.runtime.saveWorkspace({
        ...byId("plain"),
        sandboxHostCommands: [entry({ name: "run", program: "env", fixedArgs: ["A=1"] })],
      }),
    ).rejects.toThrow(/starts other programs/u);
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxHostCommands: [entry({})] });
    expect(byId("plain").sandboxHostCommands).toEqual([entry({})]);

    // an invalid row (a blank one included) does not block a save when isolation is off: it is dropped
    await fixture.runtime.saveWorkspace({
      ...byId("plain"),
      sandboxEnabled: false,
      sandboxHostCommands: [
        entry({}),
        { name: "", program: "", fixedArgs: [], blockedArgs: [] },
        entry({ name: "bash" }),
      ],
    });
    expect(byId("plain").sandboxEnabled).toBe(false);
    expect(byId("plain").sandboxHostCommands).toEqual([entry({})]);
  });

  test("review and new-branch workspaces lose a revoked widening, transitively, and only within the profile", async () => {
    const repo = await createRepo();
    const one = { name: "admin", program: "admin", fixedArgs: [], blockedArgs: [] };
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { sandboxEnabled: true, sandboxKeychainRead: true, sandboxHostCommands: [one] }),
        parentWorkspace(repo, {
          id: "review",
          name: "Review",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one],
          review: { parentWorkspaceId: "parent" },
        }),
        parentWorkspace(repo, {
          id: "branch",
          name: "Branch",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one],
          quickfix: { parentWorkspaceId: "parent" },
        }),
        parentWorkspace(repo, {
          id: "review-task",
          name: "Review task",
          kind: "task",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one],
          task: { parentWorkspaceId: "review" },
        }),
        parentWorkspace(repo, {
          id: "foreign-review",
          name: "Foreign",
          profileId: "other",
          sandboxEnabled: true,
          sandboxKeychainRead: true,
          sandboxHostCommands: [one],
          review: { parentWorkspaceId: "parent" },
        }),
      ],
      profiles: [
        { id: "default", name: "Default" },
        { id: "other", name: "Other" },
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;

    await fixture.runtime.saveWorkspace({ ...byId("parent"), sandboxKeychainRead: false, sandboxHostCommands: [] });
    for (const id of ["review", "branch", "review-task"]) {
      expect(byId(id).sandboxKeychainRead, id).toBe(false);
      expect(byId(id).sandboxHostCommands, id).toEqual([]);
    }
    // another profile's workspace is not this one's child, whatever its record says
    expect(byId("foreign-review").sandboxKeychainRead).toBe(true);
    expect(byId("foreign-review").sandboxHostCommands).toEqual([one]);
  });

  test("a task that already exists follows its parent's isolation when the desktop changes it", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          id: "plain",
          name: "Plain",
          sandboxAllowedDomains: ["ok.example.com"],
          sandboxBlockedDomains: ["no.example.com"],
        }),
        parentWorkspace(repo, { id: "task-a", name: "Task A", kind: "task", task: { parentWorkspaceId: "plain" } }),
        parentWorkspace(repo, { id: "task-b", name: "Companion", kind: "task", task: { parentWorkspaceId: "task-a" } }),
        parentWorkspace(repo, {
          id: "other-task",
          name: "Other",
          kind: "task",
          task: { parentWorkspaceId: "elsewhere" },
        }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("task-a").task?.parentWorkspaceId).toBe("plain");

    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxEnabled: true });
    for (const id of ["task-a", "task-b"]) {
      expect(byId(id).sandboxEnabled).toBe(true);
      expect(byId(id).sandboxAllowedDomains).toEqual(["ok.example.com"]);
      expect(byId(id).sandboxBlockedDomains).toEqual(["no.example.com"]);
    }
    expect(byId("other-task").sandboxEnabled).toBe(false);

    // isolation only narrows: a workspace that stops being isolated does not lift it from its tasks
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxEnabled: false, sandboxAllowedDomains: [] });
    expect(byId("plain").sandboxEnabled).toBe(false);
    expect(byId("task-a").sandboxEnabled).toBe(true);
    expect(byId("task-b").sandboxEnabled).toBe(true);
  });

  test("a tab's isolated-shell choice is desktop-only: a remote viewer keeps what is stored", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          id: "iso",
          name: "Isolated",
          sandboxEnabled: true,
          panels: [
            { id: "shell", title: "Shell", command: "" },
            { id: "other", title: "Other", command: "" },
          ],
        }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    const shellOf = (workspace: any, id: string) => workspace.panels.find((panel: any) => panel.id === id);
    const withShell = (shell: boolean, other: boolean) => ({
      ...byId("iso"),
      panels: byId("iso").panels.map((panel: any) => ({
        ...panel,
        sandboxShell: panel.id === "shell" ? shell : other,
      })),
    });

    await fixture.runtime.saveWorkspace(withShell(true, false));
    expect(shellOf(byId("iso"), "shell").sandboxShell).toBe(true);
    await fixture.runtime.saveWorkspace(withShell(false, true), "remote:sess-1");
    expect(shellOf(byId("iso"), "shell").sandboxShell).toBe(true);
    expect(shellOf(byId("iso"), "other")).not.toHaveProperty("sandboxShell");
    await fixture.runtime.saveWorkspace(withShell(false, false));
    expect(shellOf(byId("iso"), "shell")).not.toHaveProperty("sandboxShell");
  });

  test("a browser tab's isolated session only narrows from a remote viewer", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          id: "web",
          name: "Web",
          panels: [
            { id: "iso", title: "Iso", command: "https://example.com" },
            { id: "shared", title: "Shared", command: "https://example.com" },
          ],
        }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    const panelOf = (id: string) => byId("web").panels.find((panel: any) => panel.id === id)!;
    const withIsolation = (iso: boolean, shared: boolean) => ({
      ...byId("web"),
      panels: byId("web").panels.map((panel: any) => ({
        ...panel,
        isolatedBrowserSession: panel.id === "iso" ? iso : shared,
      })),
    });

    await fixture.runtime.saveWorkspace(withIsolation(true, false));
    expect(panelOf("iso").isolatedBrowserSession).toBe(true);
    // A remote viewer cannot lift the isolation, but may add it.
    await fixture.runtime.saveWorkspace(withIsolation(false, true), "remote:sess-1");
    expect(panelOf("iso").isolatedBrowserSession).toBe(true);
    expect(panelOf("shared").isolatedBrowserSession).toBe(true);
    // The desktop may lift it.
    await fixture.runtime.saveWorkspace(withIsolation(false, false));
    expect(panelOf("iso")).not.toHaveProperty("isolatedBrowserSession");
    expect(panelOf("shared")).not.toHaveProperty("isolatedBrowserSession");
  });

  test("saveWorkspace keeps the stored GitHub issue links and development source against a client copy", async () => {
    const repo = await createRepo();
    const origin = "https://github.com";
    const issue = (number: number) => ({
      ref: { origin, connectionId: "gh-1", issueId: String(1000 + number), repository: "acme/web", number },
      status: "open",
      summary: `Issue ${number}`,
    });
    const pullRequestSource = { connectionId: "gh-1", origin, repository: "acme/web", number: 7 };
    const draftSource = { connectionId: "gh-1", origin, projectId: "project-1", itemId: "item-1" };
    const quickfix = {
      connectionId: "gh-1",
      projectName: "",
      repositoryId: "",
      repositoryName: "acme/web",
      remoteUrl: "https://github.com/acme/web.git",
      baseBranch: "main",
      parentWorkspaceId: "",
      branchName: "fix/one",
    };
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, {
          id: "dev",
          name: "Dev",
          githubWorkItems: [issue(1)],
          quickfix: {
            ...quickfix,
            hasGitHubIssueContext: true,
            githubPullRequestSource: pullRequestSource,
            githubProjectDraftSource: draftSource,
          },
        }),
        parentWorkspace(repo, { id: "plain", name: "Plain", quickfix }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id) as any;
    const forged = {
      connectionId: "gh-1",
      origin,
      repository: "acme/other",
      number: 9,
    };

    for (const windowId of [undefined, "remote:sess-1"]) {
      // Dropping the links and the source does not remove them.
      await fixture.runtime.saveWorkspace(
        {
          ...byId("dev"),
          githubWorkItems: [],
          quickfix: {
            ...byId("dev").quickfix,
            hasGitHubIssueContext: false,
            githubPullRequestSource: undefined,
            githubProjectDraftSource: undefined,
          },
        },
        windowId,
      );
      // Fabricating them does not replace them.
      await fixture.runtime.saveWorkspace(
        {
          ...byId("dev"),
          githubWorkItems: [issue(2)],
          quickfix: { ...byId("dev").quickfix, githubPullRequestSource: forged },
        },
        windowId,
      );
      expect(byId("dev").githubWorkItems).toEqual([issue(1)]);
      expect(byId("dev").quickfix).toMatchObject({
        hasGitHubIssueContext: true,
        githubPullRequestSource: pullRequestSource,
        githubProjectDraftSource: draftSource,
      });

      // A workspace without them cannot gain them.
      await fixture.runtime.saveWorkspace(
        {
          ...byId("plain"),
          githubWorkItems: [issue(3)],
          quickfix: {
            ...byId("plain").quickfix,
            hasGitHubIssueContext: true,
            githubPullRequestSource: forged,
            githubProjectDraftSource: draftSource,
          },
        },
        windowId,
      );
      expect(byId("plain").githubWorkItems).toBeUndefined();
      expect(byId("plain").quickfix.hasGitHubIssueContext).toBeUndefined();
      expect(byId("plain").quickfix.githubPullRequestSource).toBeUndefined();
      expect(byId("plain").quickfix.githubProjectDraftSource).toBeUndefined();
    }

    // A client-created workspace starts without them.
    await fixture.runtime.saveWorkspace({
      ...parentWorkspace(repo, { id: "new", name: "New" }),
      githubWorkItems: [issue(4)],
      quickfix: {
        ...quickfix,
        hasGitHubIssueContext: true,
        githubPullRequestSource: forged,
        githubProjectDraftSource: draftSource,
      },
    });
    expect(byId("new").githubWorkItems).toBeUndefined();
    expect(byId("new").quickfix.hasGitHubIssueContext).toBeUndefined();
    expect(byId("new").quickfix.githubPullRequestSource).toBeUndefined();
    expect(byId("new").quickfix.githubProjectDraftSource).toBeUndefined();
  });

  test("a task created isolated under a workspace that is not stays isolated through later saves", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { id: "plain", name: "Plain" }),
        parentWorkspace(repo, {
          id: "task-a",
          name: "Task A",
          kind: "task",
          sandboxEnabled: true,
          task: { parentWorkspaceId: "plain" },
        }),
        parentWorkspace(repo, { id: "task-b", name: "Task B", kind: "task", task: { parentWorkspaceId: "plain" } }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    expect(byId("task-a").sandboxEnabled).toBe(true);

    await fixture.runtime.saveWorkspace({ ...byId("plain"), name: "Plain renamed" });
    expect(byId("task-a").sandboxEnabled).toBe(true);
    expect(byId("task-b").sandboxEnabled).toBe(false);
    // neither a stale copy of the task from the desktop nor a remote viewer can lift it
    await fixture.runtime.saveWorkspace({ ...byId("task-a"), sandboxEnabled: false });
    expect(byId("task-a").sandboxEnabled).toBe(true);
    await fixture.runtime.saveWorkspace({ ...byId("task-a"), sandboxEnabled: false }, "remote:sess-1");
    expect(byId("task-a").sandboxEnabled).toBe(true);
    // an isolated parent forces its tasks on
    await fixture.runtime.saveWorkspace({ ...byId("plain"), sandboxEnabled: true });
    expect(byId("task-b").sandboxEnabled).toBe(true);
  });

  test("createTaskWorkspace takes isolation from the parent and from the request, and no caller can drop the parent's", async () => {
    const repo = await createRepo();
    await fs.mkdir(path.join(repo, "sub"), { recursive: true });
    const fixture = await createMcpFixture({
      workspaces: [
        parentWorkspace(repo, { id: "plain", name: "Plain" }),
        parentWorkspace(repo, { id: "iso", name: "Isolated", sandboxEnabled: true, cwd: path.join(repo, "sub") }),
      ],
    });
    const byId = (id: string) => fixture.store.getState().workspaces.find((w: any) => w.id === id)!;
    const create = async (parentWorkspaceId: string, cwd: string, isolated: unknown, windowId?: string) => {
      const created = await fixture.runtime.createTaskWorkspace(
        { cwd, parentWorkspaceId, description: "t", activate: false, ...(isolated === undefined ? {} : { isolated }) },
        windowId,
      );
      return byId(created.workspaceId).sandboxEnabled;
    };

    expect(await create("plain", repo, undefined)).toBe(false);
    expect(await create("plain", repo, true)).toBe(true);
    expect(await create("iso", path.join(repo, "sub"), false)).toBe(true);
    // a remote caller can turn it on, never off
    expect(await create("plain", repo, true, "remote:sess-1")).toBe(true);
    expect(await create("iso", path.join(repo, "sub"), false, "remote:sess-1")).toBe(true);
  });

  test("Jira-only workspace grants expose safe connection discovery and revoke when Jira opt-in is removed", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { internalMcpEnabled: false, jiraMcpEnabled: true })],
      settings: {
        integrations: {
          jira: {
            connections: [
              {
                id: "jira-enabled",
                profileId: "default",
                label: "Company Jira",
                enabled: true,
                deployment: "data-center",
                webUrl: "https://jira.example.invalid",
                apiBaseUrl: "https://gateway.example.invalid/prefix",
                auth: { kind: "dc-apim", secretRef: "do-not-return-this" },
                clientCertificatePath: "C:\\private\\client.pfx",
                accountPurpose: "technical",
              },
              {
                id: "jira-disabled",
                profileId: "default",
                label: "Disabled",
                enabled: false,
                deployment: "cloud",
                webUrl: "https://disabled.atlassian.net",
                apiBaseUrl: "",
                auth: { kind: "cloud-api-token", secretRef: "another-private-ref", email: "me@example.com" },
                accountPurpose: "personal",
              },
              {
                id: "other-profile",
                profileId: "other",
                label: "Other profile",
                enabled: true,
                deployment: "cloud",
                webUrl: "https://other.atlassian.net",
                apiBaseUrl: "",
                auth: { kind: "cloud-api-token", secretRef: "another-private-ref", email: "me@example.com" },
                accountPurpose: "personal",
              },
            ],
          },
        },
      },
    });
    const { launch } = launchAgent(fixture);
    expect(launch.env).toMatchObject({
      STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "1",
    });
    const call = brokerClient(launch);
    expect((await call("task_list", {})).status).toBe(403);
    const connections = await call("jira_list_connections", {});
    expect(connections.status).toBe(200);
    expect(connections.result).toEqual([
      {
        id: "jira-enabled",
        label: "Company Jira",
        deployment: "data-center",
        enabled: true,
        accountPurpose: "technical",
      },
    ]);
    expect(JSON.stringify(connections)).not.toMatch(/do-not-return|another-private|client\.pfx|apiBaseUrl/i);
    const workspace = fixture.store.getState().workspaces[0];
    await fixture.runtime.saveWorkspace({ ...workspace, jiraMcpEnabled: false });
    expect((await call("jira_list_connections", {})).status).toBe(401);
  });

  describe("after a restart", () => {
    async function seededDataDir(records: Array<Record<string, unknown>>): Promise<string> {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "internal-mcp-data-"));
      await fs.mkdir(path.join(dataDir, "operations"), { recursive: true });
      for (const record of records) {
        await fs.writeFile(
          path.join(dataDir, "operations", `${record.operationId}.json`),
          JSON.stringify(record, null, 2),
        );
      }
      return dataDir;
    }

    const record = (overrides: Record<string, unknown>) => ({
      operationId: "op-seeded",
      kind: "task.provision",
      profileId: "default",
      originWorkspaceId: "parent",
      idempotencyKey: "key-seeded-0001",
      inputHash: "f".repeat(64),
      status: "running",
      step: "creating-workspace",
      intent: { reservedWorkspaceId: "workspace-reserved", reservedTaskId: "task-reserved" },
      artifacts: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    });

    test("an intent that created nothing is reported interrupted, and a retry returns it instead of starting again", async () => {
      const repo = await createRepo();
      const dataDir = await seededDataDir([
        record({ step: "preparing-worktree", artifacts: { worktree: { path: "/x/tree/a", branch: "a" } } }),
      ]);
      const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)], dataDir });
      const call = brokerClient(launchAgent(fixture).launch);

      const view = (await call("operation_get", { operationId: "op-seeded" })).result;
      expect(view.status).toBe("interrupted");
      expect(view.error.code).toBe("interrupted");
      expect(view.error.message).toContain("/x/tree/a");
      expect(view.error.message).toContain("nothing was deleted");
      expect(fixture.runtime.getPayload().operations.lastResults[0]).toMatchObject({ operationId: "op-seeded" });

      const retry = await call("start", {
        preparationId: "prep-gone",
        approvedInputHash: "f".repeat(64),
        idempotencyKey: "key-seeded-0001",
      });
      expect(retry.result).toMatchObject({ operationId: "op-seeded", replayed: true });
      expect(taskWorkspaces(fixture)).toHaveLength(0);
    });

    test("an idle workspace whose start never happened is shown as ready to start from the UI; no second task appears", async () => {
      const repo = await createRepo();
      const existing = makeTaskWorkspace({
        id: "workspace-reserved",
        taskId: "task-reserved",
        cwd: repo,
        state: "idle",
        task: { promptSent: false, parentWorkspaceId: "parent" },
      });
      const dataDir = await seededDataDir([record({ step: "starting" })]);
      const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo), existing], dataDir });
      const call = brokerClient(launchAgent(fixture).launch);

      const view = (await call("operation_get", { operationId: "op-seeded" })).result;
      expect(view.status).toBe("interrupted");
      expect(view.workspaceId).toBe("workspace-reserved");
      expect(view.error.message).toMatch(/exists and is idle/);
      expect(taskWorkspaces(fixture)).toHaveLength(1);
    });

    test("a start that took effect is reconciled from the runner's state, never sent twice", async () => {
      const repo = await createRepo();
      const existing = makeTaskWorkspace({
        id: "workspace-reserved",
        taskId: "task-reserved",
        cwd: repo,
        state: "running",
        task: { promptSent: true, parentWorkspaceId: "parent" },
      });
      const dataDir = await seededDataDir([record({ step: "starting" })]);
      const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo), existing], dataDir });
      const call = brokerClient(launchAgent(fixture).launch);

      const view = (await call("operation_get", { operationId: "op-seeded" })).result;
      expect(view.status).toBe("succeeded");
      expect(view.result).toMatchObject({ workspaceId: "workspace-reserved", reconciled: true });
      const writesBefore = fixture.sessionManager.writeCalls.length;
      const retry = await call("start", {
        preparationId: "prep-gone",
        approvedInputHash: "f".repeat(64),
        idempotencyKey: "key-seeded-0001",
      });
      expect(retry.result.operationId).toBe("op-seeded");
      expect(fixture.sessionManager.writeCalls.length).toBe(writesBefore);
      expect(taskWorkspaces(fixture)).toHaveLength(1);
    });

    test("a finished record survives a restart and goes only with the workspace it created", async () => {
      const repo = await createRepo();
      const existing = makeTaskWorkspace({ id: "workspace-made", taskId: "task-made", cwd: repo, state: "completed" });
      const dataDir = await seededDataDir([
        record({
          operationId: "op-done",
          status: "succeeded",
          step: "ready",
          workspaceId: "workspace-made",
          result: { workspaceId: "workspace-made" },
          finishedAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
        }),
      ]);
      const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo), existing], dataDir });
      const call = brokerClient(launchAgent(fixture).launch);

      // older than 24 h: no longer offered as news, but still the idempotency record
      expect(fixture.runtime.getPayload().operations.lastResults).toEqual([]);
      expect((await call("operation_get", { operationId: "op-done" })).result.status).toBe("succeeded");
      const retry = await call("start", {
        preparationId: "prep-gone",
        approvedInputHash: "f".repeat(64),
        idempotencyKey: "key-seeded-0001",
      });
      expect(retry.result.operationId).toBe("op-done");

      await fixture.runtime.deleteWorkspace("workspace-made");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await call("operation_get", { operationId: "op-done" })).status).toBe(404);
    });
  });

  test("two runtimes racing for one branch: git lets exactly one win and the other reports a conflict", async () => {
    const repo = await createRepo();
    const one = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const two = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const callOne = brokerClient(launchAgent(one).launch);
    const callTwo = brokerClient(launchAgent(two).launch);
    const input = readyInput({ checkout: { mode: "worktree", branch: "contested" } });
    const preparedOne = (await callOne("prepare", input)).result;
    const preparedTwo = (await callTwo("prepare", input)).result;
    expect(preparedOne.status).toBe("ready");
    expect(preparedTwo.status).toBe("ready");

    const [startedOne, startedTwo] = await Promise.all([
      callOne("start", {
        preparationId: preparedOne.preparationId,
        approvedInputHash: preparedOne.inputHash,
        idempotencyKey: "key-race-one",
      }),
      callTwo("start", {
        preparationId: preparedTwo.preparationId,
        approvedInputHash: preparedTwo.inputHash,
        idempotencyKey: "key-race-two",
      }),
    ]);
    const results = await Promise.all(
      [
        [callOne, startedOne],
        [callTwo, startedTwo],
      ].map(async ([call, started]: any) =>
        started.status === 200
          ? waitForOperation(call, started.result.operationId)
          : { status: "refused", error: started.error },
      ),
    );
    const succeeded = results.filter((r: any) => r.status === "succeeded");
    const lost = results.filter((r: any) => r.status !== "succeeded");
    expect(succeeded).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as any).error.code).toBe("checkout_conflict");
    expect(await git(repo, "worktree", "list", "--porcelain")).toContain("contested");
    expect((await git(repo, "branch", "--list", "contested")).length).toBeGreaterThan(0);
  });

  test("a grant is not valid on another runtime instance", async () => {
    const repo = await createRepo();
    const one = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const two = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const grantOne = launchAgent(one).launch;
    const twoLaunch = launchAgent(two).launch;
    const crossed = await fetch(twoLaunch.env.STRIDETERM_INTERNAL_MCP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grantOne.env.STRIDETERM_INTERNAL_MCP_CAPABILITY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ operation: "task_list", input: {} }),
    });
    expect(crossed.status).toBe(401);
  });

  test("a task workspace never gets a grant, whatever its saved flag says", async () => {
    const repo = await createRepo();
    const task = makeTaskWorkspace({ id: "task-ws", cwd: repo, state: "idle" });
    task.internalMcpEnabled = true;
    task.panels[1].command = "claude";
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo), task] });
    const stored = fixture.store.getState().workspaces.find((w: any) => w.id === "task-ws")!;
    expect(stored.internalMcpEnabled).toBe(false);
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: { ...stored, internalMcpEnabled: true },
        panel: stored.panels[1],
        sessionId: createSessionId("task-ws", "panel-worker"),
      }),
    ).toBeNull();
  });

  test("parallel retries with one key create one pair and return one operation", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const prepared = (await call("prepare", readyInput())).result;
    const start = () =>
      call("start", {
        preparationId: prepared.preparationId,
        approvedInputHash: prepared.inputHash,
        idempotencyKey: "key-parallel-0001",
      });
    const answers = await Promise.all([start(), start()]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(new Set(answers.map((answer) => answer.result.operationId)).size).toBe(1);
    expect(answers.filter((answer) => answer.result.replayed === false)).toHaveLength(1);
    expect(answers[0].result.awaitingUserInTerminal).toEqual([]);
    await waitForOperation(call, answers[0].result.operationId);
    expect(taskWorkspaces(fixture)).toHaveLength(1);
    // the idle task was started exactly once: one prompt injection, not three
    const sends = fixture.sessionManager.writeCalls.filter((entry: any) =>
      String(entry.sessionId).endsWith(`:${(taskWorkspaces(fixture)[0] as any).task.workerPanelId}`),
    );
    expect(sends.length).toBeLessThanOrEqual(2);
  });

  test("a preparation can be started once; a second key needs a new preparation", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const prepared = (await call("prepare", readyInput())).result;
    const first = await call("start", {
      preparationId: prepared.preparationId,
      approvedInputHash: prepared.inputHash,
      idempotencyKey: "key-once-000001",
    });
    expect(first.status).toBe(200);
    const second = await call("start", {
      preparationId: prepared.preparationId,
      approvedInputHash: prepared.inputHash,
      idempotencyKey: "key-once-000002",
    });
    expect(second.status).toBe(409);
    expect(second.error?.code).toBe("needs_reprepare");
    await waitForOperation(call, first.result.operationId);
    expect(taskWorkspaces(fixture)).toHaveLength(1);
  });

  test("a start with a preparation that is not ready or does not exist is refused", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const incomplete = (await call("prepare", {})).result;
    const notReady = await call("start", {
      preparationId: incomplete.preparationId,
      approvedInputHash: incomplete.inputHash,
      idempotencyKey: "key-notready-01",
    });
    expect(notReady.status).toBe(409);
    expect(notReady.error?.code).toBe("preparation_not_ready");
    const unknown = await call("start", {
      preparationId: "prep-unknown",
      approvedInputHash: "a".repeat(64),
      idempotencyKey: "key-unknown-001",
    });
    expect(unknown.status).toBe(404);
    expect(unknown.error?.code).toBe("preparation_not_found");
    expect(taskWorkspaces(fixture)).toHaveLength(0);
  });

  test("a workspace without a local working directory is unsupported", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({
      workspaces: [parentWorkspace(repo, { cwd: path.join(repo, "does", "not", "exist") })],
    });
    const call = brokerClient(launchAgent(fixture).launch);
    const refused = await call("prepare", readyInput());
    expect(refused.status).toBe(422);
    expect(refused.error?.code).toBe("unsupported_workspace");
  });

  test("a provider whose CLI is missing blocks ready and names the role", async () => {
    const repo = await createRepo();
    vi.spyOn(ClaudeProvider.prototype, "checkAvailability").mockResolvedValue({
      available: false,
      error: "claude not found on PATH",
    });
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const prepared = (await call("prepare", readyInput())).result;
    expect(prepared.status).toBe("requires_input");
    expect(prepared.errors.map((e: any) => e.field)).toEqual(["worker.providerId", "judge.providerId"]);
    expect(prepared.errors[0]).toMatchObject({ code: "provider_unavailable", message: "claude not found on PATH" });
    expect(prepared.choices.providers.find((p: any) => p.id === "claude").available).toBe(false);
  });

  test("two parallel starts with different keys cannot both start one preparation", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const prepared = (await call("prepare", readyInput())).result;
    const start = (idempotencyKey: string) =>
      call("start", {
        preparationId: prepared.preparationId,
        approvedInputHash: prepared.inputHash,
        idempotencyKey,
      });
    const answers = await Promise.all([start("key-twin-000001"), start("key-twin-000002")]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const accepted = answers.find((answer) => answer.status === 200)!;
    await waitForOperation(call, accepted.result.operationId);
    expect(taskWorkspaces(fixture)).toHaveLength(1);
  });

  test("a failed start frees the preparation for another attempt", async () => {
    const repo = await createRepo();
    const fixture = await createMcpFixture({ workspaces: [parentWorkspace(repo)] });
    const call = brokerClient(launchAgent(fixture).launch);
    const prepared = (await call("prepare", readyInput({ sources: [{ path: "spec.md" }] }))).result;
    expect(prepared.status).toBe("requires_input");
    const ready = (await call("prepare", readyInput())).result;
    const wrong = await call("start", {
      preparationId: ready.preparationId,
      approvedInputHash: "9".repeat(64),
      idempotencyKey: "key-retry-000001",
    });
    expect(wrong.status).toBe(409);
    const right = await call("start", {
      preparationId: ready.preparationId,
      approvedInputHash: ready.inputHash,
      idempotencyKey: "key-retry-000002",
    });
    expect(right.status).toBe(200);
    await waitForOperation(call, right.result.operationId);
  });
});
