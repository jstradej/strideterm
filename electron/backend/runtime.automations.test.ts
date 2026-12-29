import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { AutomationJournal } from "./automations/automation-journal.js";
import { execFileText } from "./process-utils.js";
import { OPERATION_FINISHED_CHANNEL, type OperationFinished } from "../shared/operation-events.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { type LogCall, logCallCapture } from "../../test/helpers/runtime-mocks.js";
import { registerRuntimeCleanup, tempPaths, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";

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

describe("automation runtime wiring", () => {
  test("reconciles a completed automation worktree after interruption", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-recovery-"));
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-repo-"));
    tempPaths.push(cwd);
    const worktree = path.join(cwd, ".strideterm", "tree", "auto-job");
    await fs.mkdir(worktree, { recursive: true });
    await fs.mkdir(path.join(dataDir, "operations"), { recursive: true });
    const now = new Date().toISOString();
    await fs.writeFile(
      path.join(dataDir, "operations", "op-recovery.json"),
      JSON.stringify({
        operationId: "op-recovery",
        kind: "automation.provision",
        profileId: "default",
        originWorkspaceId: "root",
        idempotencyKey: "recover-request",
        inputHash: "hash",
        status: "running",
        step: "creating-workspace",
        intent: { parentWorkspaceId: "root", workspaceId: "auto", repository: cwd, branch: "auto/job" },
        artifacts: { worktree },
        createdAt: now,
        updatedAt: now,
      }),
    );
    const automation = {
      parentWorkspaceId: "root",
      enabled: false,
      enabledAt: null,
      trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: now },
      executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
      prompt: "work",
      location: "automation",
      policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      createdBy: { kind: "desktop" },
      createdAt: now,
      updatedAt: now,
      disabledReason: "user",
    };
    const fixture = await createFixture({
      dataDir,
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
          {
            id: "auto",
            name: "Job",
            kind: "automation",
            cwd: worktree,
            profileId: "default",
            automation,
            panels: [{ id: "dash", title: "Dashboard", command: "__automation-dashboard__" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
      expect.objectContaining({
        operationId: "op-recovery",
        workspaceId: "auto",
        result: expect.objectContaining({ workspaceId: "auto", reconciled: true }),
      }),
    );
  });
  test("provisions a real worktree once and replays the idempotent operation", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-automation-tree-"));
    const git = (...args: string[]) => execFileText("git", args, { cwd });
    await git("init", "-q");
    await fs.writeFile(path.join(cwd, "tracked.txt"), "initial");
    await git("add", "tracked.txt");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "initial",
    );
    let afterWorktree: (() => Promise<void>) | undefined;
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
      execFileTextImpl: async (file: string, args: string[], options: Parameters<typeof execFileText>[2]) => {
        if (file !== "git") return { stdout: "", stderr: "" };
        const result = await execFileText(file, args, options);
        if (args[0] === "worktree" && args[1] === "add") await afterWorktree?.();
        return result;
      },
    });
    fixtures.push(fixture);
    try {
      const events: OperationFinished[] = [];
      fixture.runtime.on(OPERATION_FINISHED_CHANNEL, (event: OperationFinished) => events.push(event));
      const input = {
        parentWorkspaceId: "root",
        name: "Worktree job",
        checkout: { mode: "worktree" as const, branch: "auto/job" },
        idempotencyKey: "automation-request-1",
        definition: {
          enabled: false,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: "2026-01-01T00:00:00Z" },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      };
      const plainDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-not-git-"));
      try {
        await fixture.store.mutate((draft: { workspaces: WorkspaceState[] }) => {
          draft.workspaces.find((item) => item.id === "root")!.cwd = plainDirectory;
        });
        await expect(fixture.runtime.createAutomation(input)).rejects.toThrow(
          /not a Git working tree.*Use parent workspace/u,
        );
        expect(fixture.runtime.getPayload().operations.running).toHaveLength(0);
        expect(fixture.runtime.getPayload().operations.lastResults).toHaveLength(0);
        expect(fixture.store.getState().workspaces).toHaveLength(1);
        await expect(fs.stat(path.join(plainDirectory, ".strideterm"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await fixture.store.mutate((draft: { workspaces: WorkspaceState[] }) => {
          draft.workspaces.find((item) => item.id === "root")!.cwd = cwd;
        });
        await fs.rm(plainDirectory, { recursive: true, force: true });
      }
      await expect(
        fixture.runtime.createAutomation({
          ...input,
          checkout: { mode: "worktree", branch: "auto/foreign", repository: path.dirname(cwd) },
        }),
      ).rejects.toThrow(/not part of this workspace/i);
      const first = await fixture.runtime.createAutomation(input);
      if (!("operationId" in first)) throw new Error("Expected operation");
      await vi.waitFor(() => expect(events.some((event) => event.operationId === first.operationId)).toBe(true), {
        timeout: 5000,
      });
      const completed = events.find((event) => event.operationId === first.operationId)!;
      if (!("result" in completed)) throw new Error(completed.error.message);
      const workspace = fixture.store
        .getState()
        .workspaces.find((item: WorkspaceState) => item.id === completed.workspaceId)!;
      expect(workspace).toMatchObject({
        kind: "automation",
        cwd: path.join(cwd, ".strideterm", "tree", "auto-job"),
        automation: { parentWorkspaceId: "root" },
      });
      expect((await execFileText("git", ["branch", "--show-current"], { cwd: workspace.cwd })).stdout.trim()).toBe(
        "auto/job",
      );
      await fixture.runtime.syncWorktrees();
      expect(
        fixture.store.getState().workspaces.filter((item: WorkspaceState) => item.cwd === workspace.cwd),
      ).toHaveLength(1);
      expect(await fixture.runtime.createAutomation(input)).toMatchObject({
        operationId: first.operationId,
        replayed: true,
      });
      await expect(fixture.runtime.createAutomation({ ...input, name: "Different job" })).rejects.toThrow(
        /idempotency key/i,
      );
      afterWorktree = async () => {
        await fixture.store.mutate((draft: { workspaces: WorkspaceState[] }) => {
          draft.workspaces.find((item) => item.id === "root")!.cwd = path.join(cwd, "moved");
        });
      };
      const racing = await fixture.runtime.createAutomation({
        ...input,
        idempotencyKey: "automation-request-2",
        checkout: { mode: "worktree", branch: "auto/race" },
      });
      if (!("operationId" in racing)) throw new Error("Expected operation");
      await vi.waitFor(() => expect(events.some((event) => event.operationId === racing.operationId)).toBe(true), {
        timeout: 5000,
      });
      const failed = events.find((event) => event.operationId === racing.operationId)!;
      expect(failed).toMatchObject({
        error: {
          classification: "partial",
          message: expect.stringContaining(path.join(cwd, ".strideterm", "tree", "auto-race")),
        },
      });
      expect(
        fixture.store.getState().workspaces.filter((item: WorkspaceState) => item.kind === "automation"),
      ).toHaveLength(1);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 12000);
  test("creates and protects a definition, and preserves a global pause", async () => {
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "automation-parent",
            name: "Project",
            kind: "manual",
            cwd: process.cwd(),
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
            jiraMcpEnabled: true,
          },
        ],
      },
    });
    fixtures.push(fixture);
    const definition = {
      enabled: false,
      trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: "2026-01-01T00:00:00Z" },
      executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
      prompt: "original prompt",
      location: "automation",
      policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
    };
    const { workspaceId } = await fixture.runtime.createAutomation({
      parentWorkspaceId: "automation-parent",
      name: "Job",
      definition,
    });
    const saved = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)!;
    expect(saved).toMatchObject({
      kind: "automation",
      jiraMcpEnabled: true,
      automation: { prompt: "original prompt", enabled: false },
    });
    const forged = structuredClone(saved);
    forged.kind = "manual";
    forged.automation!.prompt = "forged";
    forged.panels[0].command = "evil";
    forged.panels[0].notes = "check the nightly run";
    forged.panels.push({ id: "planted", title: "Planted", command: "evil" });
    await fixture.runtime.saveWorkspace(forged);
    const after = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)!;
    expect(after).toMatchObject({ kind: "automation", automation: { prompt: "original prompt" } });
    expect(after.panels[0].command).toBe("__automation-dashboard__");
    expect(after.panels[0].notes).toBe("check the nightly run");
    expect(after.panels.map((panel) => panel.id)).toEqual(saved.panels.map((panel) => panel.id));
    await fixture.runtime.setAutomationsPaused({ paused: true });
    expect(fixture.runtime.getPayload().appState.settings.automations.paused).toBe(true);
  });
});

describe("automation scheduled agent", () => {
  async function createAgentProject() {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-agent-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    return fixture;
  }

  test("a previous agent's SessionEnd cannot fail the run taking over its panel", async () => {
    const { runtime, sessionManager, store } = await createAgentProject();
    const { workspaceId } = await runtime.createAutomation({
      parentWorkspaceId: "root",
      name: "Job",
      definition: {
        enabled: true,
        trigger: { type: "schedule", kind: "interval", everyMinutes: 180, anchor: new Date().toISOString() },
        executor: { type: "agent", agent: { providerId: "claude", model: "opus", skipPermissions: false } },
        prompt: "work",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      },
    });
    if (!workspaceId) throw new Error("Expected an automation workspace");
    const latest = async () => (await runtime.listAutomationRuns({ workspaceId })).runs[0];
    await runtime.runAutomationNow({ workspaceId, idempotencyKey: "initial-run" });
    await vi.waitFor(async () => expect(await latest()).toMatchObject({ state: "running" }));
    const sessionId = (await latest())!.sessionId!;
    runtime.notifyAgentHook(sessionId, "", "SessionEnd", { session_id: "initial" });
    await vi.waitFor(async () =>
      expect(await latest()).toMatchObject({ state: "failed", reason: "agent-session-ended" }),
    );

    // Open the agent after a real failure, then retry without acknowledging the alert.
    await sessionManager.ensureSession(store.getState(), sessionId);
    runtime.notifyAgentHook(sessionId, "", "SessionStart", { session_id: "preview" });

    const restart = sessionManager.restartSession.bind(sessionManager);
    vi.spyOn(sessionManager, "restartSession").mockImplementationOnce(async (getState, id) => {
      // The old CLI sends its last hook before the PTY exits. Both processes use the same panel id.
      runtime.notifyAgentHook(id, "", "SessionEnd", { session_id: "preview" });
      const replacement = await restart(getState, id);
      sessionManager.emit("terminal:spawned", { sessionId: id });
      runtime.notifyAgentHook(id, "", "SessionStart", { session_id: "replacement" });
      runtime.notifyAgentHook(id, "agent_needs_input", "Notification", { session_id: "replacement" });
      return replacement;
    });
    const { runId } = await runtime.runAutomationNow({ workspaceId, idempotencyKey: "replace-preview" });
    await vi.waitFor(async () => expect(await latest()).toMatchObject({ runId, state: "awaiting-user" }));
    runtime.notifyAgentHook(sessionId, "", "Stop", { session_id: "replacement" });
    await vi.waitFor(async () => expect(await latest()).toMatchObject({ runId, state: "succeeded" }));
  });

  test("disables a one-time schedule when its slot overlaps a manual run", async () => {
    const fixture = await createAgentProject();
    const slot = new Date(Date.now() + 1000).toISOString();
    const { workspaceId } = await fixture.runtime.createAutomation({
      parentWorkspaceId: "root",
      name: "Job",
      definition: {
        enabled: true,
        trigger: { type: "schedule", kind: "once", at: slot },
        executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
        prompt: "work",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "run-once", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      },
    });
    if (!workspaceId) throw new Error("Expected an automation workspace");
    const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "manual-overlap" });
    const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
    await vi.waitFor(
      async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs).toMatchObject([
          { runId, state: "running", trigger: { type: "manual" } },
          { state: "skipped", reason: "overlap", trigger: { type: "schedule", slot } },
        ]);
        expect(
          fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)?.automation,
        ).toMatchObject({ enabled: false, disabledReason: "once-fired" });
      },
      { timeout: 5000 },
    );
  });

  test("finishes one-time recovery when the journal contains a starting run without its slot marker", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-once-restart-"));
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-once-journal-"));
    tempPaths.push(cwd, dataDir);
    const workspaceId = "once";
    const slot = new Date(Date.now() - 60_000).toISOString();
    const createdAt = new Date(Date.parse(slot) - 60_000).toISOString();
    const journal = new AutomationJournal(path.join(dataDir, "automations"), () => {});
    await journal.update(workspaceId, (state) => {
      state.nextRunAt = slot;
      state.runs.push({
        runId: "before-restart",
        trigger: { type: "schedule", slot },
        state: "starting",
        startedAt: slot,
      });
    });
    const fixture = await createFixture({
      dataDir,
      initialState: {
        workspaces: [
          { id: "root", name: "Project", kind: "manual", cwd, profileId: "default", panels: [] },
          {
            id: workspaceId,
            name: "Job",
            kind: "automation",
            cwd,
            profileId: "default",
            panels: [{ id: "dash", title: "Dashboard", command: "__automation-dashboard__" }],
            automation: {
              parentWorkspaceId: "root",
              enabled: true,
              trigger: { type: "schedule", kind: "once", at: slot },
              executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
              prompt: "work",
              location: "automation",
              policy: { maxRunMinutes: 60, catchUp: "run-once", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
              createdBy: { kind: "desktop" },
              createdAt,
              updatedAt: createdAt,
              enabledAt: createdAt,
            },
          },
        ],
      },
    });
    fixtures.push(fixture);
    expect(await journal.read(workspaceId)).toMatchObject({
      runs: [{ runId: "before-restart", state: "interrupted" }],
    });
    expect(
      fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)?.automation,
    ).toMatchObject({ enabled: false, disabledReason: "once-fired" });
  });

  test("failure disable advances the definition version after a clock rollback", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-failure-version-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      // Definition versions may be ahead of the wall clock after the clock moves backwards.
      await fixture.store.mutate((draft: AppState) => {
        draft.workspaces.find((item) => item.id === workspaceId)!.automation!.updatedAt = new Date(
          Date.now() + 60_000,
        ).toISOString();
      });
      const version = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)!
        .automation!.updatedAt;
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      for (let failure = 0; failure < 5; failure++) {
        const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: `failure-${failure}` });
        let sessionId = "";
        await vi.waitFor(async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          const run = journal.runs.find((item: { runId: string }) => item.runId === runId);
          expect(run?.state).toBe("running");
          sessionId = run.sessionId;
        });
        fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 1, intentional: false });
        await vi.waitFor(async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          expect(journal.runs.find((item: { runId: string }) => item.runId === runId)?.state).toBe("failed");
        });
      }
      await vi.waitFor(() => {
        const definition = fixture.store
          .getState()
          .workspaces.find((item: WorkspaceState) => item.id === workspaceId)!.automation!;
        expect(definition.disabledReason).toBe("failures");
      });
      await expect(
        fixture.runtime.setAutomationEnabled({ workspaceId, enabled: true, expectedUpdatedAt: version }),
      ).rejects.toThrow(/changed elsewhere/);
      const disabled = fixture.store
        .getState()
        .workspaces.find((item: WorkspaceState) => item.id === workspaceId)!.automation!;
      expect(disabled.enabled).toBe(false);
      expect(Date.parse(disabled.updatedAt)).toBeGreaterThan(Date.parse(version));
      await fixture.runtime.setAutomationEnabled({ workspaceId, enabled: true, expectedUpdatedAt: disabled.updatedAt });
      expect(JSON.parse(await fs.readFile(journalPath, "utf8")).consecutiveFailures).toBe(0);
      const retry = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "after-reenable" });
      let retrySession = "";
      await vi.waitFor(async () => {
        const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
          (item: { runId: string }) => item.runId === retry.runId,
        );
        expect(run?.state).toBe("running");
        retrySession = run.sessionId;
      });
      fixture.sessionManager.emit("terminal:exit", { sessionId: retrySession, exitCode: 1, intentional: false });
      await vi.waitFor(async () =>
        expect(JSON.parse(await fs.readFile(journalPath, "utf8")).consecutiveFailures).toBe(1),
      );
      const reenabled = fixture.store
        .getState()
        .workspaces.find((item: WorkspaceState) => item.id === workspaceId)!.automation!;
      expect(reenabled.enabled).toBe(true);
      await fixture.runtime.updateAutomation({
        workspaceId,
        expectedUpdatedAt: reenabled.updatedAt,
        definition: {
          enabled: true,
          trigger: reenabled.trigger,
          executor: reenabled.executor,
          prompt: "Fixed prompt",
          location: reenabled.location,
          policy: reenabled.policy,
        },
      });
      expect(JSON.parse(await fs.readFile(journalPath, "utf8")).consecutiveFailures).toBe(0);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("sends a failed run through the mobile error notification channel", async () => {
    const logCalls: LogCall[] = [];
    logCallCapture.current = logCalls;
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-failure-"));
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const externalEvents = vi.fn();
    fixture.runtime._externalNotificationEventsForTest().on("event", externalEvents);
    const telegram = vi.spyOn(fixture.runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "manual-run-1" });
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      let sessionId = "";
      await vi.waitFor(
        async () => {
          const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
            (item: { runId: string }) => item.runId === runId,
          );
          expect(run?.state).toBe("running");
          sessionId = run.sessionId;
        },
        { timeout: 5000 },
      );
      fixture.sessionManager.emit("terminal:data", {
        sessionId,
        data: "\u001b[31mError: authentication missing\u001b[0m\r\n",
      });
      fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 1, intentional: false });
      await vi.waitFor(
        () =>
          expect(externalEvents).toHaveBeenCalledWith(
            expect.objectContaining({
              kind: "error",
              profileId: "default",
              workspaceId,
              dedupeKey: `automation:${runId}`,
            }),
          ),
        { timeout: 5000 },
      );
      expect(telegram).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "automation",
          workspaceId,
          workspaceProfileId: "default",
          alertId: `automation:${runId}`,
        }),
      );
      expect(await fixture.runtime.getAutomationRunResult({ workspaceId, runId })).toMatchObject({
        result: null,
        output: expect.stringContaining("Error: authentication missing"),
        exitCode: 1,
      });
      const history = await fixture.runtime.listAutomationRuns({ workspaceId });
      expect(history.runs[0]).toMatchObject({ runId, exitCode: 1 });
      expect(history.runs[0]).not.toHaveProperty("output");
      const transitions = logCalls.filter(
        (call) => call.message === "automation run transition" && call.meta?.runId === runId,
      );
      expect(transitions.map((call) => call.meta?.state)).toEqual(["starting", "running", "failed"]);
      expect(transitions.at(-1)?.meta).toMatchObject({
        workspaceId,
        runId,
        trigger: "manual",
        state: "failed",
        reason: "terminal-exit",
        exitCode: 1,
      });
      expect(JSON.stringify(transitions)).not.toContain("authentication missing");
      const second = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "manual-run-2" });
      await vi.waitFor(async () => {
        const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
          (item: { runId: string }) => item.runId === second.runId,
        );
        expect(run?.state).toBe("running");
        sessionId = run.sessionId;
      });
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "Different output for the next run\r\n" });
      expect((await fixture.runtime.getAutomationRunResult({ workspaceId, runId })).output).not.toContain(
        "Different output",
      );
      await fs.writeFile(
        path.join(cwd, ".strideterm", "automations", workspaceId, "runs", second.runId, "RESULT.md"),
        "Second run complete",
      );
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "\u001b]133;D\u0007" });
      await vi.waitFor(async () => {
        const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
          (item: { runId: string }) => item.runId === second.runId,
        );
        expect(run?.state).toBe("succeeded");
      });
      await expect(fixture.runtime.deleteAutomationRuns({ workspaceId, runIds: [second.runId] })).resolves.toEqual({
        deleted: 1,
      });
      const afterDelete = await fixture.runtime.listAutomationRuns({ workspaceId });
      expect(afterDelete.runs).toHaveLength(1);
      expect(afterDelete.runs[0]).toMatchObject({ runId, canOpenAgent: false });
      await expect(
        fs.readFile(
          path.join(cwd, ".strideterm", "automations", workspaceId, "runs", second.runId, "RESULT.md"),
          "utf8",
        ),
      ).resolves.toBe("Second run complete");
      const third = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "manual-run-3" });
      await vi.waitFor(async () =>
        expect((await fixture.runtime.listAutomationRuns({ workspaceId })).runs[0]).toMatchObject({
          runId: third.runId,
          state: "running",
        }),
      );
      await expect(
        fixture.runtime.deleteAutomationRuns({ workspaceId, runIds: [runId, third.runId] }),
      ).resolves.toEqual({ deleted: 1 });
      expect((await fixture.runtime.listAutomationRuns({ workspaceId })).runs).toEqual([
        expect.objectContaining({ runId: third.runId, state: "running" }),
      ]);
      await fixture.runtime.stopAutomationRun({ workspaceId, runId: third.runId });
    } finally {
      logCallCapture.current = null;
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 12000);
  test.each([false, true])(
    "automation silence with prior hooks=%s waits for a result and recovers a lost Stop hook",
    async (priorHooks) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-silence-"));
      const fixture = await createFixture({
        initialState: {
          workspaces: [
            {
              id: "root",
              name: "Project",
              kind: "manual",
              cwd,
              profileId: "default",
              panels: [{ id: "shell", title: "Shell", command: "" }],
            },
          ],
          settings: {
            notifications: { agentHook: false, agentQuietMs: 100, agentQuietFastMs: 100, alertCooldownMs: 1 },
          },
        },
      });
      fixtures.push(fixture);
      try {
        const { workspaceId } = await fixture.runtime.createAutomation({
          parentWorkspaceId: "root",
          name: "Job",
          definition: {
            enabled: true,
            trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
            executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
            prompt: "work",
            location: "automation",
            policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
          },
        });
        if (!workspaceId) throw new Error("Expected an automation workspace");
        const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "silence-run-1" });
        const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
        let sessionId = "";
        await vi.waitFor(async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          const run = journal.runs.find((item: { runId: string }) => item.runId === runId);
          expect(run?.state).toBe("running");
          sessionId = run.sessionId;
        });
        if (priorHooks) {
          fixture.runtime.notifyAgentHook(sessionId, "idle_prompt", "Notification");
          await vi.waitFor(() =>
            expect(fixture.runtime._sessionSignalsForTest().get(sessionId)?.completionHookCapable).toBe(true),
          );
        }
        fixture.sessionManager.emit("terminal:data", {
          sessionId,
          data: "Do you trust this folder?\r\nEnter to confirm",
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(
          JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
            (item: { runId: string }) => item.runId === runId,
          )?.state,
        ).toBe("running");
        await fs.writeFile(
          path.join(cwd, ".strideterm", "automations", workspaceId, "runs", runId, "RESULT.md"),
          "Work finished",
        );
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "Work finished\r\n> " });
        await vi.waitFor(
          async () => {
            const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
            expect(journal.runs.find((item: { runId: string }) => item.runId === runId)?.state).toBe("succeeded");
          },
          { timeout: 5000 },
        );
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
    10000,
  );
  test("a scheduled run in an unviewed profile completes without changing focus", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-unviewed-"));
    const ensureWindowForProfile = vi.fn(async () => null);
    const fixture = await createFixture({
      dependencies: { ensureWindowForProfile },
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "other", name: "Other", workspaceIds: [] },
        ],
        activeWorkspaceId: "front",
        workspaces: [
          {
            id: "front",
            name: "Front",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
          {
            id: "root",
            name: "Background",
            kind: "manual",
            cwd,
            profileId: "other",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const before = fixture.runtime.getPayload().appState.activeWorkspaceId;
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "once", at: new Date(Date.now() + 1200).toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      let sessionId = "";
      await vi.waitFor(
        async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          expect(journal.runs[0]?.state).toBe("running");
          sessionId = journal.runs[0].sessionId;
        },
        { timeout: 5000 },
      );
      expect(fixture.runtime.getPayload().appState.activeWorkspaceId).toBe(before);
      expect(fixture.runtime._sessionSignalsForTest().get(sessionId)?.hasUserInput).toBe(true);
      expect(
        fixture.runtime.getPayload().appState.windowSlots.filter((slot) => slot.profileId === "other"),
      ).toHaveLength(0);
      fixture.runtime.notifyAgentHook(sessionId, "agent_needs_input", "Notification");
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs[0].state).toBe("awaiting-user");
      });
      await vi.waitFor(() =>
        expect(fixture.runtime.getPayload().attention.byWorkspace[workspaceId]?.alerts).toContainEqual(
          expect.objectContaining({ kind: "question" }),
        ),
      );
      fixture.runtime.notifyAgentHook(sessionId, "", "Stop");
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs[0].state).toBe("succeeded");
      });
      await vi.waitFor(() =>
        expect(fixture.runtime.getPayload().automations.recentRuns).toContainEqual(
          expect.objectContaining({ workspaceId, profileId: "other", state: "succeeded" }),
        ),
      );
      expect(fixture.runtime.getPayload().appState.activeWorkspaceId).toBe(before);
      expect(ensureWindowForProfile).not.toHaveBeenCalled();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 10000);
  test("concurrent runtime edits with the same version accept exactly one caller", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-edits-"));
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const definition = {
        enabled: false,
        trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
        executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
        prompt: "work",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      };
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition,
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const version = fixture.store.getState().workspaces.find((ws: WorkspaceState) => ws.id === workspaceId)!
        .automation!.updatedAt;
      const results = await Promise.allSettled([
        fixture.runtime.updateAutomation({
          workspaceId,
          expectedUpdatedAt: version,
          definition: { ...definition, prompt: "desktop" },
        }),
        fixture.runtime.updateAutomation(
          { workspaceId, expectedUpdatedAt: version, definition: { ...definition, prompt: "remote" } },
          "remote:sess-1",
        ),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(["desktop", "remote"]).toContain(
        fixture.store.getState().workspaces.find((ws: WorkspaceState) => ws.id === workspaceId)!.automation!.prompt,
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("re-enabling an event automation drains every retained rate-limited subject", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-enable-"));
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
        settings: {
          integrations: {
            github: { connections: [{ id: "gh", label: "GitHub", profileId: "default", enabled: true }] },
          },
        },
      },
    });
    fixtures.push(fixture);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Event job",
        definition: {
          enabled: false,
          trigger: { type: "event", source: "github", kinds: ["pr-new"], connectionId: "gh" },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 1, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const directory = path.join(fixture.userDataPath, "automations");
      const journalPath = path.join(directory, `${workspaceId}.json`);
      await fs.mkdir(directory, { recursive: true });
      const now = new Date().toISOString();
      await fs.writeFile(
        journalPath,
        JSON.stringify({
          v: 1,
          nextRunAt: null,
          lastFiredSlot: null,
          consecutiveFailures: 0,
          runs: [
            { runId: "previous", trigger: { type: "manual" }, state: "succeeded", startedAt: now, finishedAt: now },
          ],
          pendingEvents: [
            { subject: "first", events: [{ id: "first-event" }] },
            { subject: "second", events: [{ id: "second-event" }] },
          ],
          seenEventIds: [],
        }),
      );
      const definition = fixture.store
        .getState()
        .workspaces.find((ws: WorkspaceState) => ws.id === workspaceId)!.automation!;
      await fixture.runtime.setAutomationEnabled({
        workspaceId,
        expectedUpdatedAt: definition.updatedAt,
        enabled: true,
      });
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.pendingEvents).toEqual([]);
        expect(journal.runs.filter((run: { reason?: string }) => run.reason === "rate-limited")).toHaveLength(2);
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("system resume rechecks missed automation schedules", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-resume-"));
    let resume: (() => void) | undefined;
    const fixture = await createFixture({
      dependencies: {
        onSystemResume: (listener: () => void) => {
          resume = listener;
          return () => {};
        },
      },
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 1440, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId || !resume) throw new Error("Expected an automation and resume listener");
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      let journal: Record<string, unknown> = {};
      await vi.waitFor(async () => {
        journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.nextRunAt).toBeTruthy();
      });
      const missed = new Date(Date.now() - 60_000).toISOString();
      await fs.writeFile(journalPath, JSON.stringify({ ...journal, nextRunAt: missed }));
      resume();
      await vi.waitFor(async () => {
        const refreshed = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(refreshed.lastFiredSlot).toBe(missed);
        expect(refreshed.runs.at(-1)).toMatchObject({ state: "skipped", reason: "missed" });
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("deleting a workspace removes its materialised review project skills", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-skills-del-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const skillsDir = path.join(fixture.userDataPath, "review-skills", "root");
    await fs.mkdir(path.join(skillsDir, ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(skillsDir, ".claude-plugin", "plugin.json"), "{}");
    await fixture.runtime.deleteWorkspace("root");
    await vi.waitFor(async () => {
      await expect(fs.stat(skillsDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
  test("deleting the last scheduled automation's parent clears its idle timer", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-parent-timer-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "once", at: new Date(Date.now() + 300_000).toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await vi.waitFor(() => {
        const index = setTimeoutSpy.mock.calls.findIndex(
          ([, delay]) => Number(delay) > 240_000 && Number(delay) <= 300_000,
        );
        expect(index).toBeGreaterThanOrEqual(0);
        timer = setTimeoutSpy.mock.results[index].value;
      });
      await fixture.runtime.deleteWorkspace("root");
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
  test.each(["parent", "automation"] as const)(
    "pruning a missing %s disables the automation and stops its run",
    async (missing) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-prune-parent-"));
      const automationCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-prune-worktree-"));
      tempPaths.push(cwd, automationCwd);
      const fixture = await createFixture({
        initialState: {
          workspaces: [
            {
              id: "root",
              name: "Project",
              kind: "manual",
              cwd,
              profileId: "default",
              panels: [{ id: "shell", title: "Shell", command: "" }],
            },
          ],
        },
      });
      fixtures.push(fixture);
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      await fixture.store.mutate((draft: AppState) => {
        draft.workspaces.find((workspace) => workspace.id === workspaceId)!.cwd = automationCwd;
      });
      const version = fixture.store
        .getState()
        .workspaces.find((workspace: WorkspaceState) => workspace.id === workspaceId)!.automation!.updatedAt;
      const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "prune-active-run" });
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      let sessionId = "";
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        const run = journal.runs.find((item: { runId: string }) => item.runId === runId);
        expect(run?.state).toBe("running");
        sessionId = run.sessionId;
      });
      await fs.rm(missing === "parent" ? cwd : automationCwd, { recursive: true, force: true });
      await fixture.runtime.pruneOrphanedWorkspaces();
      const definition = fixture.store
        .getState()
        .workspaces.find((workspace: WorkspaceState) => workspace.id === workspaceId)!.automation!;
      expect(definition).toMatchObject({
        enabled: false,
        disabledReason: missing === "parent" ? "parent-removed" : "cwd-missing",
      });
      expect(Date.parse(definition.updatedAt)).toBeGreaterThan(Date.parse(version));
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
      expect(journal.runs.find((run: { runId: string }) => run.runId === runId)?.state).toBe("stopped");
      expect(fixture.sessionManager.sessions.has(sessionId)).toBe(false);
    },
  );
  test("deleting a parent disables its automation and stops its active run", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-parent-"));
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "parent-delete-run" });
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs.find((run: { runId: string }) => run.runId === runId)?.state).toBe("running");
      });
      await fixture.runtime.deleteWorkspace("root");
      const automation = fixture.store
        .getState()
        .workspaces.find((ws: WorkspaceState) => ws.id === workspaceId)?.automation;
      expect(automation).toMatchObject({ enabled: false, disabledReason: "parent-removed" });
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
      expect(journal.runs.find((run: { runId: string }) => run.runId === runId)?.state).toBe("stopped");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("deleting an unviewed profile disables its automation and stops its active run", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-profile-"));
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "other", name: "Other", workspaceIds: [] },
        ],
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "other",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const { runId } = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "parent-delete-run" });
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs.find((run: { runId: string }) => run.runId === runId)?.state).toBe("running");
      });
      await fixture.runtime.deleteProfile("other");
      const automation = fixture.store
        .getState()
        .workspaces.find((ws: WorkspaceState) => ws.id === workspaceId)?.automation;
      expect(automation).toMatchObject({ enabled: false, disabledReason: "profile-removed" });
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
      expect(journal.runs.find((run: { runId: string }) => run.runId === runId)?.state).toBe("stopped");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  test("starts a fresh agent, records its result and disables a one-time schedule", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-work-"));
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const externalEvents = vi.fn();
    fixture.runtime._externalNotificationEventsForTest().on("event", externalEvents);
    try {
      const definition = {
        enabled: true,
        trigger: { type: "schedule", kind: "once", at: new Date(Date.now() + 1500).toISOString() },
        executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
        prompt: "literal prompt",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      };
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition,
      });
      if (!workspaceId) throw new Error("Expected an automation workspace");
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      let run: { runId: string; state: string; sessionId?: string } | undefined;
      await vi.waitFor(
        async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          run = journal.runs[0];
          expect(run?.state).toBe("running");
        },
        { timeout: 8000, interval: 50 },
      );
      const runDir = path.join(cwd, ".strideterm", "automations", workspaceId, "runs", run!.runId);
      expect(await fs.readFile(path.join(runDir, "PROMPT.md"), "utf8")).toContain("literal prompt");
      const automationWorkspace = fixture.store
        .getState()
        .workspaces.find((item: WorkspaceState) => item.id === workspaceId)!;
      const agentPanel = automationWorkspace.panels.find(
        (panel: { command: string }) => panel.command !== "__automation-dashboard__",
      )!;
      const laterLaunch = fixture.sessionManager.getSessionLaunch({
        workspace: automationWorkspace,
        panel: agentPanel,
        sessionId: run!.sessionId,
      });
      expect(JSON.stringify(laterLaunch) || "").not.toContain(`/runs/${run!.runId}/PROMPT.md`);
      await fs.writeFile(path.join(runDir, "RESULT.md"), "completed summary");
      fixture.runtime.notifyAgentHook(run!.sessionId, "permission_prompt", "Notification");
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs[0].state).toBe("awaiting-user");
      });
      fixture.runtime.notifyAgentHook(run!.sessionId, "", "PostToolUse");
      expect(fixture.runtime.getPayload().attention.byWorkspace[workspaceId]?.alerts).toBeUndefined();
      await vi.waitFor(async () => {
        const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
        expect(journal.runs[0].state).toBe("running");
      });
      // A definitive Stop ends the turn after the permission response.
      fixture.runtime.notifyAgentHook(run!.sessionId, "", "Stop");
      await vi.waitFor(
        async () => {
          const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
          expect(journal.runs[0]).toMatchObject({ state: "succeeded", resultExcerpt: "completed summary" });
          expect(
            fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)?.automation,
          ).toMatchObject({ enabled: false, disabledReason: "once-fired" });
        },
        { timeout: 5000 },
      );
      expect(externalEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "completed",
          profileId: "default",
          workspaceId,
          detail: "completed summary",
          dedupeKey: `automation:${run!.runId}`,
        }),
      );
      expect(externalEvents).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: "Automation disabled", kind: "error" }),
      );
      await fixture.runtime.deleteWorkspace(workspaceId);
      await expect(fs.stat(journalPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(runDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 12000);
});

describe("automation task executor", () => {
  test("clamps Jira access if the parent revokes it while a task is being created", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-grant-race-"));
    const fixture = await createFixture({
      dependencies: { taskAgentReadiness: { quietMs: 1, timeoutMs: 20 } },
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            jiraMcpEnabled: true,
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const role = { providerId: "claude", model: "", skipPermissions: false };
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition: {
          enabled: true,
          trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
          executor: { type: "task", worker: role, judge: role, maxRounds: 2 },
          prompt: "work",
          location: "automation",
          policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
        },
      });
      if (!workspaceId) throw new Error("Expected automation workspace");
      const original = fixture.runtime.createTaskWorkspace.bind(fixture.runtime);
      vi.spyOn(fixture.runtime, "createTaskWorkspace").mockImplementationOnce(async (config, viewer, internal) =>
        original(config, viewer, {
          ...internal!,
          afterFilesWritten: async () => {
            const parent = structuredClone(
              fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === "root")!,
            );
            parent.jiraMcpEnabled = false;
            parent.sandboxEnabled = true;
            await fixture.runtime.saveWorkspace(parent);
          },
        }),
      );
      await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "grant-race-1" });
      await vi.waitFor(
        () => {
          const task = fixture.store
            .getState()
            .workspaces.find(
              (item: WorkspaceState) => item.kind === "task" && item.task?.parentWorkspaceId === workspaceId,
            );
          expect(task).toMatchObject({ jiraMcpEnabled: false, sandboxEnabled: true });
        },
        { timeout: 5000 },
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 12000);
  test("reuses an isolated task workspace with fresh prompts and sessions", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-isolated-task-"));
    const fixture = await createFixture({
      dependencies: { taskAgentReadiness: { quietMs: 1, timeoutMs: 20 } },
      initialState: {
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            sandboxEnabled: true,
            jiraMcpEnabled: true,
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const role = { providerId: "claude", model: "", skipPermissions: false };
      const definition = {
        enabled: true,
        trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: new Date().toISOString() },
        executor: { type: "task", worker: role, judge: role, maxRounds: 2 },
        prompt: "work",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      };
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition,
      });
      if (!workspaceId) throw new Error("Expected automation workspace");
      const journalPath = path.join(fixture.userDataPath, "automations", `${workspaceId}.json`);
      const originalCreateTask = fixture.runtime.createTaskWorkspace.bind(fixture.runtime);
      let announceTask!: (id: string) => void;
      let releaseCreation!: () => void;
      const taskCreated = new Promise<string>((resolve) => {
        announceTask = resolve;
      });
      const creationReleased = new Promise<void>((resolve) => {
        releaseCreation = resolve;
      });
      vi.spyOn(fixture.runtime, "createTaskWorkspace").mockImplementationOnce(async (...args) => {
        const result = await originalCreateTask(...args);
        announceTask(result.workspaceId);
        await creationReleased;
        return result;
      });
      const first = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "isolated-run-1" });
      const reservedTaskId = await taskCreated;
      const starting = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
        (item: { runId: string }) => item.runId === first.runId,
      );
      expect(starting).toMatchObject({ state: "starting", taskWorkspaceId: reservedTaskId });
      releaseCreation();
      let taskId = "";
      await vi.waitFor(
        async () => {
          const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
            (item: { runId: string }) => item.runId === first.runId,
          );
          expect(run?.state).toBe("running");
          taskId = run.taskWorkspaceId;
          expect(
            fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)?.task?.state,
          ).toBe("running");
        },
        { timeout: 5000 },
      );
      await fixture.runtime.stopAutomationRun({ workspaceId, runId: first.runId });
      await vi.waitFor(
        () =>
          expect(
            fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)?.task?.state,
          ).toBe("paused"),
        { timeout: 5000 },
      );
      await fixture.store.mutate((draft: { workspaces: WorkspaceState[] }) => {
        const task = draft.workspaces.find((item) => item.id === taskId)!;
        task.panels.find((panel) => panel.id === task.task!.workerPanelId)!.launch = { file: "unrelated", args: [] };
      });
      const current = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)!;
      await fixture.runtime.updateAutomation({
        workspaceId,
        expectedUpdatedAt: current.automation!.updatedAt,
        definition: {
          ...definition,
          executor: {
            ...definition.executor,
            worker: { ...role, providerId: "codex", model: "model-test" },
            maxRounds: 3,
          },
        },
      });
      const restarted = vi.spyOn(fixture.sessionManager, "restartSession");
      const second = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "isolated-run-2" });
      await vi.waitFor(
        async () => {
          const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
            (item: { runId: string }) => item.runId === second.runId,
          );
          expect(run).toMatchObject({ state: "running", taskWorkspaceId: taskId });
          expect(
            fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)?.task?.state,
          ).toBe("running");
        },
        { timeout: 5000 },
      );
      const task = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)!;
      expect(restarted).toHaveBeenCalledTimes(2);
      expect(task.task).toMatchObject({
        maxRounds: 3,
        workerProviderConfig: { providerId: "codex", model: "model-test" },
      });
      expect(task.jiraMcpEnabled).toBe(true);
      expect(task.panels.find((panel) => panel.id === task.task!.workerPanelId)?.command).toContain("codex");
      expect(task.panels.find((panel) => panel.id === task.task!.workerPanelId)?.launch).toBeFalsy();
      const brief = await fs.readFile(path.join(cwd, ".strideterm", "tasks", task.task!.taskId, "TASK.md"), "utf8");
      expect(brief).toContain(second.runId);
      expect(brief).not.toContain(first.runId);
      expect(
        fixture.store
          .getState()
          .workspaces.filter(
            (item: WorkspaceState) => item.kind === "task" && item.task?.parentWorkspaceId === workspaceId,
          ),
      ).toHaveLength(1);
      const parent = structuredClone(
        fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === "root")!,
      );
      parent.jiraMcpEnabled = false;
      await fixture.runtime.saveWorkspace(parent);
      expect(
        fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)?.jiraMcpEnabled,
      ).toBe(false);
      expect(
        fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === workspaceId)?.jiraMcpEnabled,
      ).toBe(false);
      await fixture.runtime.stopAutomationRun({ workspaceId, runId: second.runId });
      await vi.waitFor(() =>
        expect(
          fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === taskId)?.task?.state,
        ).toBe("paused"),
      );
      const originalRestart = fixture.sessionManager.restartSession.bind(fixture.sessionManager);
      let releaseRestart!: () => void;
      let enteredRestart!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredRestart = resolve;
      });
      const release = new Promise<void>((resolve) => {
        releaseRestart = resolve;
      });
      restarted.mockImplementationOnce(async (getState, sessionId) => {
        enteredRestart();
        await release;
        return originalRestart(getState, sessionId);
      });
      const third = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "isolated-run-3" });
      await entered;
      await fixture.runtime.stopAutomationRun({ workspaceId, runId: third.runId });
      releaseRestart();
      await vi.waitFor(
        () => expect(fixture.sessionManager.closedSessions).toContain(`${taskId}:${task.task!.workerPanelId}`),
        { timeout: 5000 },
      );
      const lock = path.join(cwd, ".strideterm", "tasks", task.task!.taskId, "WORK_LOCK");
      await fs.rm(lock, { force: true });
      const fourth = await fixture.runtime.runAutomationNow({ workspaceId, idempotencyKey: "isolated-run-4" });
      await vi.waitFor(
        async () => {
          const run = JSON.parse(await fs.readFile(journalPath, "utf8")).runs.find(
            (item: { runId: string }) => item.runId === fourth.runId,
          );
          expect(run).toMatchObject({ state: "running", taskWorkspaceId: taskId });
          await expect(fs.stat(lock)).resolves.toBeTruthy();
        },
        { timeout: 5000 },
      );
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 15000);
  test("creates a task in the automation cwd without changing the active workspace", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-auto-task-"));
    const fixture = await createFixture({
      dependencies: { taskAgentReadiness: { quietMs: 1, timeoutMs: 50 } },
      initialState: {
        activeWorkspaceId: "root",
        workspaces: [
          {
            id: "root",
            name: "Project",
            kind: "manual",
            cwd,
            profileId: "default",
            jiraMcpEnabled: true,
            panels: [{ id: "shell", title: "Shell", command: "" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    try {
      const role = { providerId: "claude", model: "", skipPermissions: false };
      const definition = {
        enabled: true,
        trigger: { type: "schedule", kind: "once", at: new Date(Date.now() + 1500).toISOString() },
        executor: { type: "task", worker: role, judge: role, maxRounds: 2 },
        prompt: "implement the task",
        location: "automation",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
      };
      const { workspaceId } = await fixture.runtime.createAutomation({
        parentWorkspaceId: "root",
        name: "Job",
        definition,
      });
      await vi.waitFor(
        () => {
          const task = fixture.store
            .getState()
            .workspaces.find(
              (item: WorkspaceState) => item.kind === "task" && item.task?.parentWorkspaceId === workspaceId,
            );
          expect(task).toMatchObject({ cwd, jiraMcpEnabled: true, task: { state: "running", maxRounds: 2 } });
        },
        { timeout: 9000, interval: 50 },
      );
      expect(fixture.store.getState().activeWorkspaceId).toBe("root");
      await fixture.runtime.deleteWorkspace(workspaceId);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }, 12000);
});
