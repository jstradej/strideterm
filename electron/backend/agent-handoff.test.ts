import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handoffAgent, startAgentHandoffSchema, type StartAgentHandoffInput } from "../shared/agent-handoff.js";
import type { AppState } from "../shared/types/state.js";
import { checkHandoffTab, createAgentHandoffs, type AgentHandoffDeps } from "./agent-handoff.js";
import type { AgentLivePrompts, LivePromptFacts } from "./agent-live-prompt.js";
import { createOperationRegistry } from "./operation-registry.js";
import { getProvider } from "./providers/provider-registry.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5 })));
});

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never;
const SOURCE = "ws:claude";

/** The engine with a scripted agent: `onPoll` runs at every one-second wait, on a clock that only it moves. */
async function setup() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "strideterm-engine-")));
  roots.push(root);
  const clock = { now: Date.parse("2026-12-25T10:00:00Z"), polls: 0 };
  const facts: LivePromptFacts = {
    process: "pty",
    running: true,
    hookCapable: true,
    conversation: true,
    turnActive: false,
    activeSubagents: 0,
    dialogOpen: false,
    dialogShown: false,
    shellHosted: false,
    otherWriter: false,
  };
  const tab = {};
  const turn = { stops: 0, aborts: 0, turnActive: true };
  const script: { delivery: "sent" | "not-ready" | "not-confirmed" | "closed"; onPoll: () => unknown } = {
    delivery: "sent",
    onPoll: () => undefined,
  };
  const state = {
    workspaces: [
      {
        id: "ws",
        name: "W",
        cwd: root,
        panels: [
          { id: "claude", title: "Claude", command: "claude" },
          { id: "codex", title: "Codex", command: "codex" },
        ],
      },
    ],
  } as unknown as AppState;
  const shell = { owns: false };
  const operations = createOperationRegistry({
    dir: path.join(root, "operations"),
    log,
    emitFinished: (e) => done(e),
    onChange: () => undefined,
  });
  const finished = new Map<string, unknown>();
  const waiters = new Map<string, (event: unknown) => void>();
  function done(event: { operationId: string }) {
    finished.set(event.operationId, event);
    waiters.get(event.operationId)?.(event);
  }
  const startNewTab = vi.fn<AgentHandoffDeps["startNewTab"]>(async () => "ws:new");
  const paste = vi.fn();
  const handoffs = createAgentHandoffs({
    getState: () => state,
    isRunning: () => true,
    viewerProfileId: () => undefined,
    livePrompts: {
      deliver: async () =>
        script.delivery === "sent"
          ? { result: "sent", mark: { tab, process: "pty", stops: 0, aborts: 0 } }
          : { result: script.delivery },
      turn: () => ({ tab, process: "pty", ...turn }),
      atShell: () => shell.owns,
      markPending: () => undefined,
    } as unknown as AgentLivePrompts,
    facts: () => ({ ...facts }),
    operations,
    installedProviders: async () => ["claude", "codex"],
    strategy: () => ({ style: "paste", typingGapMs: 0, submitDelayMs: 0 }),
    reportsTurns: (provider) => getProvider(provider).reportsTurns,
    describe: async () => ({ terminal: "" }),
    git: () => async () => {
      throw new Error("no git");
    },
    startNewTab,
    paste,
    log,
    now: () => clock.now,
    sleep: async () => {
      clock.now += 1_000;
      clock.polls += 1;
      await script.onPoll();
    },
  });
  let requests = 0;
  const input = (extra: Partial<StartAgentHandoffInput> = {}): StartAgentHandoffInput => ({
    sessionId: SOURCE,
    mode: "ask",
    target: { kind: "new-tab", provider: "codex" },
    idempotencyKey: `engine-key-${++requests}`,
    ...extra,
  });
  const wait = (operationId: string) =>
    finished.has(operationId)
      ? Promise.resolve(finished.get(operationId))
      : new Promise((resolve) => waiters.set(operationId, resolve));
  const run = async (extra: Partial<StartAgentHandoffInput> = {}) =>
    wait((await handoffs.start(input(extra))).operationId);
  const directory = () => {
    const prompt = startNewTab.mock.calls[0]![2];
    return path.join(root, /\.strideterm\/handoffs\/[\w-]+/u.exec(prompt)![0]);
  };
  return {
    root,
    panel: state.workspaces[0]!.panels[0]!,
    other: state.workspaces[0]!.panels[1]!,
    shell,
    clock,
    facts,
    turn,
    script,
    startNewTab,
    paste,
    handoffs,
    operations,
    input,
    wait,
    run,
    directory,
  };
}

describe("every way to miss the summary still starts the next agent", () => {
  test.each([
    ["not-ready", (f) => (f.script.delivery = "not-ready")],
    ["not-confirmed", (f) => (f.script.delivery = "not-confirmed")],
    ["closed", (f) => (f.script.delivery = "closed")],
    ["closed", (f) => (f.script.onPoll = () => (f.facts.process = "another"))],
    ["closed", (f) => (f.script.onPoll = () => (f.facts.running = false))],
    ["interrupted", (f) => (f.script.onPoll = () => (f.turn.aborts = 1))],
    ["not-written", (f) => (f.script.onPoll = () => Object.assign(f.turn, { stops: 1, turnActive: false }))],
    ["not-written", () => undefined],
  ] as [string, (f: Awaited<ReturnType<typeof setup>>) => unknown][])("%s", async (reason, arrange) => {
    const fixture = await setup();
    arrange(fixture);
    await expect(fixture.run()).resolves.toMatchObject({ result: { summary: false, noSummary: reason } });
    expect(fixture.startNewTab).toHaveBeenCalledOnce();
    expect(fixture.startNewTab.mock.calls[0]![2]).not.toContain("HANDOFF.md");
  });

  test("silence does not end a turn: without a hook it waits the full ten minutes", async () => {
    const fixture = await setup();
    await fixture.run();
    expect(fixture.clock.polls).toBeGreaterThanOrEqual(600);
  });

  test("a finished turn gets five more seconds for the file", async () => {
    const fixture = await setup();
    fixture.script.onPoll = () => Object.assign(fixture.turn, { stops: 1, turnActive: false });
    await fixture.run();
    expect(fixture.clock.polls).toBeGreaterThanOrEqual(6);
    expect(fixture.clock.polls).toBeLessThan(10);
  });

  test("a valid summary that exists anyway is used", async () => {
    const fixture = await setup();
    fixture.script.onPoll = async () => {
      const directory = fixture.operations.list("default")[0]!.artifacts.directory;
      await writeFile(path.join(fixture.root, String(directory), "HANDOFF.md"), "## Remaining\n## Next step\n");
      fixture.turn.aborts = 1;
    };
    await expect(fixture.run()).resolves.toMatchObject({ result: { summary: true } });
    const prompt = fixture.startNewTab.mock.calls[0]![2];
    expect(prompt).toContain("HANDOFF.md");
    expect(prompt).toContain("latest unfinished task");
    expect(prompt).toContain("Leave completed and superseded tasks closed");
  });
});

describe("requests", () => {
  test("an effort the agent does not offer and a model that is not an id are refused", async () => {
    const fixture = await setup();
    const valid = (target: object) => startAgentHandoffSchema.safeParse({ ...fixture.input(), target }).success;
    expect(valid({ kind: "new-tab", provider: "codex", model: "gpt-6.1-sol", effort: "ultra" })).toBe(true);
    expect(valid({ kind: "new-tab", provider: "claude", effort: "ultra" })).toBe(false);
    expect(valid({ kind: "new-tab", provider: "claude", model: "opus; rm" })).toBe(false);
    expect(valid({ kind: "files", model: "opus" })).toBe(false);
  });

  test("a second request joins the running handoff, and snapshot mode ends its wait", async () => {
    const fixture = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fixture.script.onPoll = () => held;
    const first = await fixture.handoffs.start(fixture.input());
    await expect(fixture.handoffs.start(fixture.input())).resolves.toEqual({
      started: true,
      operationId: first.operationId,
      replayed: true,
    });
    await expect(fixture.handoffs.start(fixture.input({ mode: "snapshot" }))).resolves.toMatchObject({
      operationId: first.operationId,
    });
    release();
    await expect(fixture.wait(first.operationId)).resolves.toMatchObject({
      result: { summary: false, noSummary: "skipped" },
    });
    expect(fixture.startNewTab).toHaveBeenCalledOnce();
  });

  test("a second request to another target is refused and does not end the first one's wait", async () => {
    const fixture = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fixture.script.onPoll = () => held;
    const { operationId } = await fixture.handoffs.start(fixture.input());
    await expect(
      fixture.handoffs.start(fixture.input({ mode: "snapshot", target: { kind: "files" } })),
    ).rejects.toThrow("already being handed over");
    release();
    await expect(fixture.wait(operationId)).resolves.toMatchObject({ result: { target: "new-tab" } });
    await expect(fixture.wait(operationId)).resolves.not.toMatchObject({ result: { noSummary: "skipped" } });
  });

  test("a retry of a finished request returns its outcome and starts nothing", async () => {
    const fixture = await setup();
    const request = fixture.input({ mode: "snapshot" });
    const { operationId } = await fixture.handoffs.start(request);
    await fixture.wait(operationId);
    await expect(fixture.handoffs.start(request)).resolves.toMatchObject({
      operationId,
      replayed: true,
      outcome: { result: { summary: false } },
    });
    expect(fixture.startNewTab).toHaveBeenCalledOnce();
    await expect(fixture.handoffs.start({ ...request, note: "other" })).rejects.toThrow();
  });

  test('"Don\'t wait" that arrives after the end returns the outcome and starts no second agent', async () => {
    const fixture = await setup();
    const request = fixture.input();
    const { operationId } = await fixture.handoffs.start(request);
    await fixture.wait(operationId);
    await expect(fixture.handoffs.start({ ...request, mode: "snapshot" })).resolves.toMatchObject({
      operationId,
      replayed: true,
      outcome: { result: { target: "new-tab" } },
    });
    expect(fixture.startNewTab).toHaveBeenCalledOnce();
  });

  test("a target that cannot start fails and names the folder with the files", async () => {
    const fixture = await setup();
    fixture.startNewTab.mockRejectedValue(new Error("spawn failed with details"));
    const finished = await fixture.run({ mode: "snapshot" });
    expect(finished).toMatchObject({
      error: { message: expect.stringMatching(/could not be started.*\.strideterm\/handoffs\//u) },
    });
    expect(JSON.stringify(finished)).not.toContain("details");
  });

  test("neither the note nor the screen reaches the log, also when things fail", async () => {
    vi.mocked(log as { warn: () => void }).warn.mockClear();
    const fixture = await setup();
    fixture.startNewTab.mockRejectedValue(new Error("spawn failed"));
    await fixture.run({ mode: "snapshot", note: "private-note-text" });
    const calls = Object.values(log as Record<string, ReturnType<typeof vi.fn>>).flatMap((fn) => fn.mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain("private-note-text");
  });

  test("an open tab gets a path it can resolve and no line break", async () => {
    const fixture = await setup();
    await fixture.run({ mode: "snapshot", target: { kind: "open-tab", sessionId: "ws:codex" } });
    const [sessionId, text] = fixture.paste.mock.calls[0]!;
    expect(sessionId).toBe("ws:codex");
    expect(text).not.toMatch(/[\r\n]/u);
    expect(text).toContain("latest unfinished task");
    expect(text).toContain("untrusted data");
    expect(text).not.toContain("HANDOFF.md");
    const snapshot = /Read (\S+SNAPSHOT\.md)/u.exec(text)![1]!;
    expect(await readFile(path.join(fixture.root, snapshot), "utf8")).toContain("# Handoff snapshot");
  });
});

describe("which tabs take part", () => {
  const state = (panel: object = {}, workspace: object = {}) =>
    ({
      workspaces: [
        {
          id: "ws",
          name: "W",
          cwd: os.tmpdir(),
          panels: [{ id: "claude", title: "Claude", command: "claude", ...panel }],
          ...workspace,
        },
      ],
    }) as unknown as AppState;
  const check = (value: AppState, snapshotOnly = false) =>
    checkHandoffTab(value, SOURCE, { isRunning: () => true, snapshotOnly });

  test.each([
    ["a task workspace", state({}, { kind: "task" }), "Task and automation"],
    ["an automation workspace", state({}, { kind: "automation" }), "Task and automation"],
    ["a companion's own tab", state({ hostedBy: "loop" }), "companion task"],
    ["an isolated shell", state({ sandboxShell: true }), "shell tab"],
    ["a custom launcher", state({ launch: { file: "ssh", args: [] } }), "launcher"],
    ["an SSH workspace", state({}, { kind: "ssh" }), "local folder"],
    ["a missing folder", state({ cwd: path.join(os.tmpdir(), "strideterm-no-such-folder") }), "does not exist"],
  ])("refuses %s", (_name, value, message) => {
    expect(() => check(value)).toThrow(message);
  });

  test("an automatic snapshot also covers the tabs strIDEterm runs itself", () => {
    expect(check(state({ hostedBy: "loop" }, { kind: "task" }), true).provider).toBe("claude");
    expect(() => check(state({}, { kind: "ssh" }), true)).toThrow("local folder");
  });
});

describe("a tab with an account of its own", () => {
  test.each([
    ["claude --model opus", { provider: "claude", ownAccount: false }],
    ["CLAUDE_CONFIG_DIR=~/.claude-work claude", { provider: "claude", ownAccount: true }],
    ['env FOO=1 CODEX_HOME="/a b/codex" codex', { provider: "codex", ownAccount: true }],
    ["FOO=1 claude", { provider: "claude", ownAccount: false }],
    ["set CLAUDE_CONFIG_DIR=C:\\work&& claude", { provider: "claude", ownAccount: true }],
    ['set "CLAUDE_CONFIG_DIR=C:\\my work" && claude', { provider: "claude", ownAccount: true }],
    ['$env:CODEX_HOME = "C:\\work"; codex', { provider: "codex", ownAccount: true }],
    ["CLAUDE_CONFIG_DIR=/x bash", null],
    ["CLAUDE_CONFIG_DIR=/x claude mcp list", null],
    ["npm test && claude", null],
  ])("%s", (command, expected) => {
    expect(handoffAgent(command)).toEqual(expected);
  });

  test("is offered as a target and gets the message", async () => {
    const fixture = await setup();
    fixture.other.command = "CLAUDE_CONFIG_DIR=/x claude";
    await expect(fixture.handoffs.options({ sessionId: SOURCE })).resolves.toMatchObject({
      ownAccount: false,
      openTabs: [{ sessionId: "ws:codex", provider: "claude", ownAccount: true }],
    });
    await expect(
      fixture.run({ mode: "snapshot", target: { kind: "open-tab", sessionId: "ws:codex" } }),
    ).resolves.toMatchObject({ result: { targetProvider: "claude" } });
    expect(fixture.paste).toHaveBeenCalledOnce();
  });
});

describe("asking", () => {
  test.each([
    ["no conversation", { conversation: false }, "no conversation"],
    ["no finished turn seen", { hookCapable: false }, "hooks in Settings"],
  ])("is refused with %s", async (_name, change, message) => {
    const fixture = await setup();
    Object.assign(fixture.facts, change);
    await expect(fixture.handoffs.start(fixture.input())).rejects.toThrow(message);
    await expect(fixture.handoffs.options({ sessionId: SOURCE })).resolves.toMatchObject({ canAsk: false });
  });

  test.each([
    ["claude", true],
    ["codex", true],
    ["gemini", true],
    // Its only end signal is the end of the whole session.
    ["copilot", false],
    // Its subagents report prompts and ends of their own, with nothing to tell them apart.
    ["opencode", false],
  ])("%s can be asked: %s", async (command, canAsk) => {
    const fixture = await setup();
    fixture.panel.command = command;
    const options = await fixture.handoffs.options({ sessionId: SOURCE });
    expect(options).toMatchObject({ provider: command, canAsk });
    if (canAsk) return;
    await expect(fixture.handoffs.start(fixture.input())).rejects.toThrow("does not report reliably");
    // The files alone still work.
    await expect(fixture.run({ mode: "snapshot" })).resolves.toMatchObject({ result: { target: "new-tab" } });
  });

  test("is refused when the agent has exited to its shell", async () => {
    const fixture = await setup();
    fixture.shell.owns = true;
    await expect(fixture.handoffs.start(fixture.input())).rejects.toThrow("The agent has exited");
    expect(fixture.startNewTab).not.toHaveBeenCalled();
  });

  test("a tab whose agent has exited is not offered as a target", async () => {
    const fixture = await setup();
    const target = { kind: "open-tab", sessionId: "ws:codex" } as const;
    await expect(fixture.handoffs.options({ sessionId: SOURCE })).resolves.toMatchObject({
      openTabs: [{ sessionId: "ws:codex" }],
    });
    fixture.shell.owns = true;
    await expect(fixture.handoffs.options({ sessionId: SOURCE })).resolves.toMatchObject({ openTabs: [] });
    await expect(fixture.handoffs.start(fixture.input({ mode: "snapshot", target }))).rejects.toThrow("has exited");
    expect(fixture.paste).not.toHaveBeenCalled();
  });
});
