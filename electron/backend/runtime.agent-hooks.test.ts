import { afterEach, describe, expect, test, vi } from "vitest";
import { AgentTaskRunner } from "./agent-task-runner.js";
import { captureLogCalls, logCallCapture } from "../../test/helpers/runtime-mocks.js";
import { developmentOccupiesSlot } from "./issue-development-batch.js";
import {
  registerRuntimeCleanup,
  createFixture,
  questionFixtureState,
  fixtures,
  armQuestionSession,
  pendingPermissionOf,
} from "../../test/helpers/runtime-harness.js";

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

describe("runtime integration", () => {
  describe("agent lifecycle hooks", () => {
    const sessionId = "backend:shell";
    const turn = { session_id: "provider", turn_id: "second" };
    async function setupHooks() {
      vi.useFakeTimers();
      const fixture = await createFixture({ initialState: questionFixtureState() });
      fixtures.push(fixture);
      await armQuestionSession(fixture);
      const { runtime } = fixture;
      const telegram = vi.spyOn(runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
      const mobile = vi.fn();
      runtime._externalNotificationEventsForTest().on("event", mobile);
      const send = (hook: string, payload: Record<string, unknown> = {}, subtype = "") =>
        runtime.notifyAgentHook(sessionId, subtype, hook, { ...turn, ...payload });
      const notify = (subtype: string, payload = {}) => send("Notification", payload, subtype);
      const osc = (text: string) =>
        fixture.sessionManager.emit("terminal:data", { sessionId, data: `\x1b]9;${text}\x07` });
      send("UserPromptSubmit");
      return {
        fixture,
        send,
        notify,
        osc,
        mobile,
        telegram,
        current: () => runtime.getPayload().attention.byWorkspace.backend?.alerts[0],
        signal: () => runtime._sessionSignalsForTest().get(sessionId),
      };
    }
    afterEach(() => vi.useRealTimers());

    test("terminal replies preserve pending permission and completed hook results after the grace period", async () => {
      const { fixture, send, current, signal } = await setupHooks();
      const tool = { tool_name: "Bash", strideterm_tool_fingerprint: "request" };
      send("CodexPermissionRequest", tool);
      for (const kind of ["question", "completed"]) {
        const id = current()?.alertId;
        expect(current()?.kind).toBe(kind);
        await vi.advanceTimersByTimeAsync(3100);
        const before = signal()?.lastUserInteractionAt;
        for (const reply of ["\x1b[?1;0;256S", "\x1b[?2;0;367;675S", "\x1b[?997;1n", "\x1b_Gi=40;OK\x1b\\"]) {
          fixture.runtime.writeToSession(sessionId, reply);
          expect(current()?.alertId).toBe(id);
          expect(signal()?.lastUserInteractionAt).toBe(before);
        }
        if (kind === "question") {
          expect(signal()?.permissionPrompt).toBeTruthy();
          send("PostToolUse", tool);
          send("Stop");
        }
      }
      fixture.runtime.writeToSession(sessionId, "x");
      expect(current()).toBeUndefined();
    });

    describe("agent topic in the window title", () => {
      const windowTitle = (text: string) => `\x1b]0;${text}\x07`;
      const emitTo = (fixture: Awaited<ReturnType<typeof createFixture>>, text: string) =>
        fixture.sessionManager.emit("terminal:data", { sessionId, data: windowTitle(text) });
      const tabTitle = (fixture: Awaited<ReturnType<typeof createFixture>>) =>
        fixture.runtime.getPayload().attention.sessions[sessionId]?.tabTitle;
      const shown = { primary: "Oprava loginu", suffix: "Claude Code" };
      async function agentFixture(patch: Record<string, unknown> = {}) {
        const initialState = questionFixtureState({ agent: true });
        Object.assign(initialState.projects[1], patch);
        const fixture = await createFixture({ initialState });
        fixtures.push(fixture);
        return fixture;
      }

      test("follows the title, broadcasting only visible changes, and never stores it", async () => {
        const fixture = await agentFixture();
        const states = vi.fn();
        const settle = () => new Promise((resolve) => setImmediate(resolve));
        await settle();
        fixture.runtime.on("state:updated", states);
        emitTo(fixture, "◐ Oprava loginu");
        await settle();
        expect(tabTitle(fixture)).toEqual(shown);
        expect(fixture.runtime.getPayload().attention.sessions[sessionId]?.topicAgent).toBe("claude");
        const broadcasts = states.mock.calls.length;
        expect(broadcasts).toBeGreaterThan(0);
        for (const frame of ["◑", "◐", "✳"]) {
          emitTo(fixture, `${frame} Oprava loginu`);
          await settle();
        }
        expect(states.mock.calls.length).toBe(broadcasts);
        emitTo(fixture, "◐ Nový úkol");
        expect(tabTitle(fixture)?.primary).toBe("Nový úkol");
        emitTo(fixture, "✳ Claude Code");
        expect(tabTitle(fixture)).toBeUndefined();
        expect(fixture.runtime.getPayload().attention.sessions[sessionId]?.topicAgent).toBeUndefined();
        expect(fixture.runtime.getPayload().appState.workspaces[1].panels[0].title).toBe("Claude Code");
      });

      test("names the tab in alerts, Telegram and the phone event but not in the log", async () => {
        const logged = captureLogCalls();
        try {
          const { fixture, send, current, telegram, mobile } = await setupHooks();
          emitTo(fixture, "◐ Oprava loginu");
          send("Stop");
          // The fixture's tab is a "Shell" running Claude, so the agent is named instead.
          const expected = "Oprava loginu (Claude Code)";
          expect(current()?.title).toBe(expected);
          expect(telegram).toHaveBeenLastCalledWith(expect.objectContaining({ panelTitle: expected, title: expected }));
          const event = mobile.mock.lastCall?.[0];
          expect(event.tab).toBe(expected);
          expect(event.title).toContain(expected);
          // The capture saw the alert line, with the stored name.
          expect(logged.find((call) => call.message === "ALERT raised")?.meta?.title).toBe("Shell");
          expect(JSON.stringify(logged)).not.toContain("Oprava loginu");
        } finally {
          logCallCapture.current = null;
        }
      });

      test("outlives the agent's hooks and the user's typing: an idle agent does not repeat its title", async () => {
        const { fixture, send, notify } = await setupHooks();
        emitTo(fixture, "✳ Oprava loginu");
        const steps: Array<[string, () => unknown]> = [
          ["SessionStart", () => send("SessionStart")],
          ["UserPromptSubmit", () => send("UserPromptSubmit")],
          ["PostToolUse", () => send("PostToolUse", { tool_name: "Bash" })],
          ["permission_prompt", () => notify("permission_prompt")],
          ["typing", () => fixture.runtime.writeToSession(sessionId, "x")],
          ["Stop", () => send("Stop")],
          ["idle_prompt", () => notify("idle_prompt")],
        ];
        for (const [name, step] of steps) {
          step();
          await vi.advanceTimersByTimeAsync(3100);
          expect(tabTitle(fixture), name).toEqual(shown);
        }
      });

      test("never reads a Codex approval marker as the topic", async () => {
        const fixture = await agentFixture({
          panels: [{ id: "shell", title: "Codex", command: "codex", shell: true, startup: "default" }],
        });
        emitTo(fixture, "[ ! ] Action Required | empty");
        expect(tabTitle(fixture)).toBeUndefined();
        emitTo(fixture, "[ . ] Action Required | Zápis souboru | empty");
        expect(tabTitle(fixture)).toEqual({ primary: "Zápis souboru", suffix: "Codex" });
      });

      test("the setting only gates the output", async () => {
        const { fixture, send, current, telegram } = await setupHooks();
        await fixture.runtime.updateSettings({ notifications: { agentTopic: false } });
        emitTo(fixture, "◐ Oprava loginu");
        expect(tabTitle(fixture)).toBeUndefined();
        send("Stop");
        expect(current()?.title).toBe("Shell");
        expect(telegram).toHaveBeenLastCalledWith(expect.objectContaining({ panelTitle: "Shell" }));
        await fixture.runtime.updateSettings({ notifications: { agentTopic: true } });
        expect(tabTitle(fixture)).toEqual(shown);
      });

      test("leaves the task runner's tabs alone", async () => {
        for (const role of ["workerPanelId", "judgePanelId"]) {
          const fixture = await agentFixture({ kind: "task", task: { [role]: "shell", state: "paused" } });
          emitTo(fixture, "◐ Oprava loginu");
          expect(tabTitle(fixture)).toBeUndefined();
          // The topic was read; only the output is withheld.
          expect(fixture.runtime._sessionSignalsForTest().get(sessionId)?.agentTopic?.text).toBe("Oprava loginu");
        }
      });

      test("returning to the host shell drops the topic of an agent that did not clear its title", async () => {
        const fixture = await agentFixture();
        emitTo(fixture, "◐ Oprava loginu");
        expect(tabTitle(fixture)).toEqual(shown);
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "\x1b]133;D;0\x07PS C:\\backend> " });
        expect(tabTitle(fixture)).toBeUndefined();
      });

      test("a new process or an exit drops the topic", async () => {
        const fixture = await agentFixture();
        emitTo(fixture, "◐ Oprava loginu");
        fixture.sessionManager.emit("terminal:spawned", { sessionId });
        expect(tabTitle(fixture)).toBeUndefined();
        emitTo(fixture, "◐ Oprava loginu");
        expect(tabTitle(fixture)).toEqual(shown);
        fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 0, intentional: false });
        expect(tabTitle(fixture)).toBeUndefined();
      });
    });

    describe("OSC 7501", () => {
      const status = (data: string) => "\x1b]7501;" + data + "\x1b\\";
      test("a live Codex sequence without hooks is visual only, including the startup trust dialog", async () => {
        const fixture = await createFixture({ initialState: questionFixtureState() });
        fixtures.push(fixture);
        const { runtime, sessionManager } = fixture;
        const telegram = vi.spyOn(runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
        const mobile = vi.fn();
        runtime._externalNotificationEventsForTest().on("event", mobile);
        const idle = vi.spyOn(AgentTaskRunner.prototype, "onAgentIdle");
        const incoming = vi.fn();
        runtime.on("terminal:data", incoming);
        const sig = () => runtime.getPayload().attention.sessions[sessionId];
        const transcript: string[] = [];
        try {
          for (const [packet, expected] of [
            ["state=blocked:app=codex:kind=permission:id=startup/trust", "permission"],
            ["state=clear:id=startup/trust", undefined],
            ["state=idle:app=codex", "idle"],
            ["state=working:app=codex", "working"],
            ["state=done:app=codex", "done"],
            ["state=idle:app=codex", "idle"],
            ["state=error:app=codex", "error"],
            ["state=clear", undefined],
          ] as const) {
            for (const data of status(packet)) {
              sessionManager.emit("terminal:data", { sessionId, data });
              transcript.push(data);
            }
            expect(sig()?.programStatus).toBe(expected);
          }
          expect(runtime.getTerminalReplay(sessionId).data).toBe(transcript.join(""));
          expect(incoming.mock.calls.map(([payload]) => payload.data).join("")).toBe(transcript.join(""));
          expect(runtime._sessionSignalsForTest().get(sessionId)).toMatchObject({
            busy: false,
            hasUserInput: false,
            hookCapable: false,
            outputBursts: 0,
            turnActive: false,
            activity: "idle",
            lastOutputAt: 0,
          });
          expect(runtime.getPayload().attention.byWorkspace.backend).toBeUndefined();
          expect(telegram).not.toHaveBeenCalled();
          expect(mobile).not.toHaveBeenCalled();
          expect(idle).not.toHaveBeenCalled();
        } finally {
          idle.mockRestore();
        }
      });

      test.each([true, false])("Codex + hook + OSC 9 deliver once, with status first %s", async (first) => {
        const { fixture, send, osc, signal, current, mobile, telegram } = await setupHooks();
        const emit = (data: string) => fixture.sessionManager.emit("terminal:data", { sessionId, data: status(data) });
        const tool = { tool_name: "Bash", strideterm_tool_fingerprint: "specific" };
        const block = () => emit("state=blocked:kind=permission:app=codex:id=request");
        if (first) block();
        send("CodexPermissionRequest", tool);
        if (!first) block();
        const id = current()?.alertId;
        expect(id).toBeTruthy();
        osc("Approval requested: run tool");
        for (const data of [
          "state=clear:id=request",
          "state=working",
          "state=done",
          "state=idle",
          "state=error",
          "state=clear",
        ]) {
          emit(data);
          expect(current()?.alertId).toBe(id);
          expect(signal()?.turnActive).toBe(true);
          expect(signal()?.activity).toBe("running");
        }
        expect(telegram).toHaveBeenCalledTimes(1);
        expect(mobile).toHaveBeenCalledTimes(1);
        block();
        send("PostToolUse", tool);
        expect(current()).toBeUndefined();
        expect(signal()?.programStatus).toBeUndefined();
        emit("state=working");
        send("Stop");
        expect(current()?.kind).toBe("completed");
        const completion = current()?.alertId;
        emit("state=working");
        emit("state=error");
        expect(current()?.alertId).toBe(completion);
        expect(signal()?.programStatus).toBeUndefined();
        expect(telegram).toHaveBeenCalledTimes(2);
        expect(mobile).toHaveBeenCalledTimes(2);
      });

      test.each([true, false])(
        "BEL-terminated program reports never cause shell alerts (enabled %s)",
        async (enabled) => {
          vi.useFakeTimers();
          const fixture = await createFixture({
            initialState: {
              ...questionFixtureState(),
              settings: { notifications: { agentsOnly: false, programStatus: enabled, agentHook: false } },
            },
          });
          fixtures.push(fixture);
          await armQuestionSession(fixture);
          const { runtime, sessionManager } = fixture;
          const before = runtime._sessionSignalsForTest().get(sessionId)?.lastOutputAt;
          const telegram = vi.spyOn(runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
          const mobile = vi.fn();
          runtime._externalNotificationEventsForTest().on("event", mobile);
          for (const data of ["\x1b]7501;state=blocked:kind=auth", "\x07"]) {
            sessionManager.emit("terminal:data", { sessionId, data });
          }
          const snapshot = runtime.getPayload().attention;
          expect(snapshot.sessions[sessionId]?.programStatus).toBe(enabled ? "auth" : undefined);
          expect(runtime._sessionSignalsForTest().get(sessionId)?.lastOutputAt).toBe(before);
          expect(snapshot.byWorkspace.backend).toBeUndefined();
          expect(mobile).not.toHaveBeenCalled();
          expect(telegram).not.toHaveBeenCalled();
        },
      );

      test("changing the setting drops both current and partial reports without affecting hook ownership", async () => {
        const { fixture, signal, notify, current, telegram, mobile } = await setupHooks();
        const emit = (data: string) => fixture.sessionManager.emit("terminal:data", { sessionId, data });
        const setting = (programStatus: boolean) =>
          fixture.runtime.updateSettings({ notifications: { programStatus } });
        emit(status("state=blocked:kind=auth"));
        expect(signal()?.programStatus).toBe("auth");
        emit("\x1b]7501;state=blocked:kind=");
        await setting(false);
        expect(signal()?.programStatus).toBeUndefined();
        emit(status("state=working"));
        expect(signal()?.programStatus).toBeUndefined();
        notify("permission_prompt");
        const id = current()?.alertId;
        expect(id).toBeTruthy();
        await setting(true);
        emit("permission\x1b\\");
        expect(signal()?.programStatus).toBeUndefined();
        emit(status("state=blocked:kind=question"));
        expect(signal()?.programStatus).toBe("question");
        expect(current()?.alertId).toBe(id);
        expect(telegram).toHaveBeenCalledTimes(1);
        expect(mobile).toHaveBeenCalledTimes(1);
      });

      test("a redraw, subagent, shell integration marker or late OSC update cannot complete a hook turn", async () => {
        const { fixture, signal, current, send, mobile, telegram } = await setupHooks();
        const emit = (data: string) => fixture.sessionManager.emit("terminal:data", { sessionId, data });
        send("SubagentStart", { agent_id: "child" });
        emit(status("state=working") + "\x1b]133;D;0\x07" + status("state=done"));
        expect(signal()?.turnActive).toBe(true);
        expect(signal()?.activity).toBe("running");
        send("Stop");
        emit(status("state=idle"));
        expect(signal()?.activity).toBe("running");
        expect(signal()?.programStatus).toBeUndefined();
        send("SubagentStop", { agent_id: "child" });
        expect(signal()?.activity).toBe("done");
        expect(current()?.kind).toBe("completed");
        expect(mobile).toHaveBeenCalledTimes(1);
        expect(telegram).toHaveBeenCalledTimes(1);
      });

      test("returning to the host shell retires a program that did not send clear", async () => {
        const fixture = await createFixture({ initialState: questionFixtureState() });
        fixtures.push(fixture);
        const emit = (data: string) => fixture.sessionManager.emit("terminal:data", { sessionId, data });
        const signal = () => fixture.runtime.getPayload().attention.sessions[sessionId];
        emit(status("state=working"));
        expect(signal()).toMatchObject({ programStatus: "working", agentLike: false });
        emit("\x1b]133;D;0\x07PS C:\\backend> ");
        expect(signal().programStatus).toBeUndefined();
        expect(signal().activity).toBe("done");
      });

      test("settings, snapshots and reconnects carry no arbitrary OSC labels and no stale dialog", async () => {
        const { fixture, send, signal } = await setupHooks();
        const emit = (data: string) => fixture.sessionManager.emit("terminal:data", { sessionId, data });
        const block = status("state=blocked:app=PRIVATE:kind=question:id=PRIVATE:msg=UFJJVkFURQ==");
        emit(block);
        const snapshot = fixture.runtime.getPayload().attention;
        expect(snapshot.sessions[sessionId].programStatus).toBe("question");
        expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
        send("SessionStart", { session_id: "new" });
        expect(signal()?.programStatus).toBeUndefined();
        emit(block);
        fixture.sessionManager.emit("terminal:spawned", { sessionId });
        expect(signal()?.programStatus).toBeUndefined();
        emit(block);
        fixture.sessionManager.emit("terminal:exit", { sessionId, intentional: true, exitCode: 0 });
        expect(signal()).toBeUndefined();
        fixture.sessionManager.emit("terminal:spawned", { sessionId });
        emit(status("state=working"));
        expect(signal()?.programStatus).toBe("working");
        fixture.sessionManager.emit("terminal:removed", { sessionId });
        expect(signal()).toBeUndefined();
      });
    });

    test.each(["Interrupt", "SessionEnd", "StopFailure"])(
      "%s closes only the current turn and never reports success",
      async (hook) => {
        const { send, notify, current, signal, telegram } = await setupHooks();
        notify("permission_prompt");
        const id = current()?.alertId;
        send(hook, { session_id: "old" });
        send(hook, { turn_id: "first" });
        expect(current()?.alertId).toBe(id);
        send(hook, { error: "authentication_failed", message: "SECRET", error_details: "SECRET" });
        send("Stop");
        expect(signal()?.turnActive).toBe(false);
        if (hook === "StopFailure") {
          expect(current()).toMatchObject({ kind: "error", message: expect.stringContaining("Sign in") });
          expect(JSON.stringify(telegram.mock.calls)).not.toContain("SECRET");
        } else {
          expect(current()).toBeUndefined();
          expect(signal()?.activity).toBe("idle");
        }
      },
    );

    test("an agent started from the shell is not running until its first turn", async () => {
      const fixture = await createFixture({ initialState: questionFixtureState() });
      fixtures.push(fixture);
      const activity = () => fixture.runtime.getPayload().attention.sessions[sessionId]?.activity;
      const send = (hook: string, payload = {}) =>
        fixture.runtime.notifyAgentHook(sessionId, "", hook, { ...turn, ...payload });
      const createdAt = new Date(Date.now() - 1000).toISOString();
      const occupiesSlot = () =>
        developmentOccupiesSlot(
          {
            getState: () => ({ workspaces: [{ id: "backend", profileId: "default" }] }),
            sessions: new Map([[sessionId, { status: "running" }]]),
            signals: fixture.runtime._sessionSignalsForTest(),
          } as unknown as Parameters<typeof developmentOccupiesSlot>[0],
          {
            createdAt,
            finishedAt: createdAt,
            status: "succeeded",
            result: { launched: true, sessionId },
            workspaceId: "backend",
            profileId: "default",
          } as unknown as Parameters<typeof developmentOccupiesSlot>[1],
        );
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "\x1b]133;D;0\x07" });
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "\x1b]133;C\x07" });
      expect(activity()).toBe("running");
      send("SessionStart", { source: "startup" });
      expect(activity()).toBe("idle");
      expect(occupiesSlot()).toBe(true);
      send("UserPromptSubmit");
      send("SessionStart", { source: "compact" });
      expect(activity()).toBe("running");
      send("SubagentStart", { agent_id: "child" });
      send("Stop");
      send("SessionStart", { source: "compact" });
      expect(activity()).toBe("running");
    });

    test("SessionStart resets stale questions only when provider session changes", async () => {
      const { send, notify, current, signal } = await setupHooks();
      notify("permission_prompt");
      const oldId = current()?.alertId;
      send("SessionStart", { session_id: "child", agent_id: "child" });
      expect(signal()?.hookSessionId).toBe("provider");
      send("SessionStart", { session_id: "provider", source: "compact" });
      expect(current()?.alertId).toBe(oldId);

      send("SessionStart", { session_id: "replacement", source: "startup" });
      expect(current()).toBeUndefined();
      expect(signal()?.hookSessionId).toBe("replacement");
      expect(signal()?.activity).toBe("idle");
      expect(signal()?.completionHookCapable).toBe(false);
      expect(signal()?.permissionPrompt).toBeUndefined();

      // Delayed hooks from the replaced CLI session cannot restore its question.
      send("Notification", { session_id: "provider", prompt_id: "second" }, "permission_prompt");
      expect(current()).toBeUndefined();
    });

    test("Claude outcomes never settle a Codex approval", async () => {
      const { send, current } = await setupHooks();
      const identity = {
        session_id: "provider",
        prompt_id: "second",
        tool_name: "Bash",
        strideterm_tool_fingerprint: "safe-digest",
      };
      send("CodexPermissionRequest", identity);
      expect(current()?.kind).toBe("question");
      send("PermissionDenied", identity);
      send("PostToolBatch", { ...identity, strideterm_batch_fingerprints: ["safe-digest"] });
      expect(current()?.kind).toBe("question");
    });

    test.each(["PostToolBatch", "PermissionDenied"])("%s requires a matching Claude request", async (hook) => {
      const { send, notify, current, fixture } = await setupHooks();
      const identity = { session_id: "provider", prompt_id: "second", tool_name: "Bash" };
      const request = () => {
        fixture.runtime._handlePermissionRequestForTest({
          sessionId,
          payload: { ...identity, tool_input: { command: "npm test" } },
        });
        return pendingPermissionOf(fixture)?.fingerprint;
      };
      const digest = request();
      expect(digest).toBeTruthy();
      const result = {
        ...identity,
        strideterm_tool_fingerprint: digest,
        strideterm_batch_fingerprints: ["other", digest],
      };
      send(hook, result);
      expect(pendingPermissionOf(fixture)).toBeFalsy();
      request();
      notify("permission_prompt", identity);
      expect(current()?.message).toContain("npm test");
      for (const other of [
        { agent_id: "child" },
        { session_id: "old" },
        { prompt_id: "first" },
        { prompt_id: undefined },
        { strideterm_tool_fingerprint: "other", strideterm_batch_fingerprints: ["other"] },
      ]) {
        send(hook, { ...result, ...other });
        expect(current()?.kind).toBe("question");
      }
      send(hook, result);
      expect(current()).toBeUndefined();
      notify("permission_prompt", identity);
      send(hook, result);
      expect(current()?.kind).toBe("question");
      send("Interrupt", { reason: "permission_denied" });
      expect(current()).toBeUndefined();
    });

    test("Codex model retries only update diagnostic counters", async () => {
      const { send, notify, current, signal, fixture, mobile, telegram } = await setupHooks();
      notify("permission_prompt");
      const id = current()?.alertId;
      const counters = () => fixture.runtime.getNotificationMetrics().codexRequests;
      const before = counters();
      for (const status of ["failed", "cancelled", "completed"]) {
        send("PreModelRequest");
        send("PostModelRequest", { status });
      }
      send("PostModelRequest", { status: "unknown" });
      expect(counters()).toEqual({
        started: before.started + 3,
        failed: before.failed + 1,
        cancelled: before.cancelled + 1,
        completed: before.completed + 1,
      });
      expect(current()?.alertId).toBe(id);
      expect(signal()?.turnActive).toBe(true);
      expect(telegram).toHaveBeenCalledTimes(1);
      expect(mobile).toHaveBeenCalledTimes(1);
    });

    test.each(["TaskCreated", "TaskCompleted", "TeammateIdle"])(
      "%s is quiet activity and respects open questions",
      async (hook) => {
        const { send, notify, current, signal, mobile, telegram } = await setupHooks();
        send(hook, { task_subject: "PRIVATE" });
        expect(current()).toMatchObject({ kind: "info", detail: "hook:" + hook });
        expect(current()?.message).not.toContain("PRIVATE");
        expect(telegram).not.toHaveBeenCalled();
        expect(mobile).not.toHaveBeenCalled();
        expect(signal()?.turnActive).toBe(true);
        notify("permission_prompt");
        send(hook);
        expect(current()?.kind).toBe("question");
      },
    );

    test.each([true, false])(
      "Codex permission merges terminal fallback (OSC first %s) and matches the result",
      async (first) => {
        const { send, osc, current, telegram, mobile } = await setupHooks();
        const tool = { tool_name: "Bash", strideterm_tool_fingerprint: "first" };
        const approval = () => osc("Approval requested: run a tool");
        if (first) approval();
        send("CodexPermissionRequest", tool);
        if (!first) approval();
        expect(telegram).toHaveBeenCalledTimes(1);
        expect(mobile).toHaveBeenCalledTimes(1);
        const id = current()?.alertId;
        send("CodexPermissionRequest", { ...tool, strideterm_tool_fingerprint: "second" });
        expect(current()?.alertId).not.toBe(id);
        send("PostToolUse", tool);
        send("PostToolUse", { tool_name: "Bash" });
        expect(current()?.detail).toBe("hook:CodexPermissionRequest");
        send("PostToolUse", { ...tool, strideterm_tool_fingerprint: "second" });
        expect(current()).toBeUndefined();
        send("CodexPermissionRequest", tool);
        osc("Question requested");
        send("PostToolUse", tool);
        expect(current()?.detail).toBe("terminal:codex:question");
      },
    );

    test.each(["ElicitationResult", "elicitation_response", "elicitation_complete"])(
      "%s only settles matching MCP prompts",
      async (event) => {
        const { send, notify, current, telegram } = await setupHooks();
        const result = (id: string) =>
          send(
            event === "ElicitationResult" ? event : "Notification",
            { elicitation_id: id, content: "PRIVATE", action: "decline" },
            event === "ElicitationResult" ? "" : event,
          );
        notify("elicitation_url_dialog", { elicitation_id: "old" });
        const previous = current()?.alertId;
        notify("elicitation_url_dialog", { elicitation_id: "new" });
        expect(current()?.alertId).not.toBe(previous);
        result("old");
        expect(current()?.kind).toBe("question");
        result("new");
        expect(current()).toBeUndefined();
        notify("permission_prompt");
        result("new");
        expect(current()?.detail).toBe("hook:Notification:permission_prompt");
        expect(JSON.stringify(telegram.mock.calls)).not.toContain("PRIVATE");
      },
    );

    test("quota resume is quiet and agent_completed never replaces a pending decision", async () => {
      const { notify, current, signal, telegram, mobile } = await setupHooks();
      notify("quota_auto_resume_stale");
      expect(current()).toMatchObject({ kind: "question", message: expect.stringContaining("Press Enter") });
      notify("quota_auto_resume_fired");
      expect(current()?.kind).toBe("info");
      expect(signal()?.activity).toBe("running");
      expect(telegram).toHaveBeenCalledTimes(1);
      expect(mobile).toHaveBeenCalledTimes(1);
      notify("permission_prompt");
      notify("agent_completed");
      expect(current()?.kind).toBe("question");
      expect(telegram).toHaveBeenCalledTimes(2);
    });

    test("SubagentStart tracks unique agents, even with separate Codex turn IDs", async () => {
      const { send, signal } = await setupHooks();
      for (const agent_id of ["first", "first", "second"]) send("SubagentStart", { agent_id, turn_id: agent_id });
      expect(signal()?.activeSubagents).toBe(2);
      send("Stop");
      for (const agent_id of ["first", "first", "unknown"]) send("SubagentStop", { agent_id });
      expect(signal()?.activity).toBe("running");
      expect(signal()?.activeSubagents).toBe(1);
      send("SubagentStop", { agent_id: "second" });
      expect(signal()?.activity).toBe("done");
    });

    test("a new prompt keeps the background subagents that still run", async () => {
      const { send, signal } = await setupHooks();
      for (const agent_id of ["first", "second"]) send("SubagentStart", { agent_id });
      send("Stop");
      // Claude also sends UserPromptSubmit when a background subagent reports back.
      send("SubagentStop", { agent_id: "first" });
      send("UserPromptSubmit");
      send("Stop", { background_tasks: [{ id: "second", type: "subagent", status: "running" }] });
      expect(signal()?.activity).toBe("running");
      send("SubagentStop", { agent_id: "second" });
      expect(signal()?.activity).toBe("done");
    });

    test("a subagent whose stop never arrived ends with the first turn that has no agent in flight", async () => {
      const { send, signal } = await setupHooks();
      send("SubagentStart", { agent_id: "lost" });
      send("Stop");
      send("UserPromptSubmit");
      send("Stop", { background_tasks: [{ id: "tail", type: "shell", status: "running" }] });
      expect(signal()?.activeSubagents).toBe(0);
      expect(signal()?.activity).toBe("done");
    });
  });
});
