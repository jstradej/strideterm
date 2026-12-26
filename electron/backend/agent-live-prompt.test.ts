import { describe, expect, test, vi } from "vitest";
import { createAgentLivePrompts, type LivePromptFacts, type LivePromptStrategy } from "./agent-live-prompt.js";

const ID = "ws:agent";
const PASTE: LivePromptStrategy = { style: "paste", typingGapMs: 0, submitDelayMs: 200 };
const TYPE: LivePromptStrategy = { style: "type", typingGapMs: 10, submitDelayMs: 200 };
const TEXT = "Read x/REQUEST.md and follow it.";

/** Ready by default; each test breaks exactly one condition. */
function setup() {
  const clock = { now: 1_000_000 };
  const facts: LivePromptFacts = {
    process: "pty-1",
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
  const writes: string[] = [];
  const hooks: {
    onWrite?: (data: string) => void;
    onSleep?: (ms: number) => void;
    confirm: boolean;
  } = { confirm: true };
  const prompts = createAgentLivePrompts({
    facts: () => facts,
    now: () => clock.now,
    sleep: async (ms, signal) => {
      // The confirmation timeout is a real wait that the confirming hook cuts short.
      if (ms === 10_000) {
        await Promise.resolve();
        if (!signal.aborted) clock.now += ms;
        return;
      }
      clock.now += ms;
      hooks.onSleep?.(ms);
    },
    write: (_id, data) => {
      writes.push(data);
      hooks.onWrite?.(data);
      if (data === "\r" && hooks.confirm) prompts.onHook(ID, "UserPromptSubmit");
    },
  });
  const waiting: string[] = [];
  const deliver = (strategy = PASTE, signal = new AbortController().signal, text = TEXT) =>
    prompts.deliver({ sessionId: ID, text, strategy, signal, onWaiting: (step) => void waiting.push(step) });
  return { clock, facts, writes, hooks, prompts, waiting, deliver };
}

/** The tab never becomes ready: nothing is written at all. */
async function expectNothingWritten(fixture: ReturnType<typeof setup>, step = "waiting-user") {
  await expect(fixture.deliver()).resolves.toEqual({ result: "not-ready" });
  expect(fixture.writes).toEqual([]);
  expect(new Set(fixture.waiting)).toEqual(new Set([step]));
}

describe("readiness", () => {
  test("a free tab gets the text and exactly one Enter", async () => {
    const fixture = setup();
    await expect(fixture.deliver()).resolves.toMatchObject({ result: "sent" });
    expect(fixture.writes).toEqual([TEXT, "\r"]);
  });

  test.each([
    ["not running", { running: false }],
    ["not hook-capable", { hookCapable: false }],
    ["no open conversation", { conversation: false }],
    ["a dialog is open", { dialogOpen: true }],
    ["the shell has the terminal", { shellHosted: true, shellForeground: true }],
    ["another writer", { otherWriter: true }],
  ] as const)("%s: nothing is written", async (_name, change) => {
    const fixture = setup();
    Object.assign(fixture.facts, change);
    if ("running" in change) {
      await expect(fixture.deliver()).resolves.toEqual({ result: "closed" });
      expect(fixture.writes).toEqual([]);
      expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    } else await expectNothingWritten(fixture);
  });

  test("mid-turn by the signal, by the own hooks or with a subagent: nothing is written", async () => {
    for (const arrange of [
      (f: ReturnType<typeof setup>) => (f.facts.turnActive = true),
      (f: ReturnType<typeof setup>) => f.prompts.onHook(ID, "UserPromptSubmit"),
      (f: ReturnType<typeof setup>) => (f.facts.activeSubagents = 1),
    ]) {
      const fixture = setup();
      arrange(fixture);
      await expectNothingWritten(fixture, "waiting-turn");
    }
  });

  test("half-typed text keeps the tab busy until it is cleared", async () => {
    const fixture = setup();
    fixture.prompts.onUserInput(ID, "half a sent");
    fixture.clock.now += 60_000;
    await expectNothingWritten(fixture);
    fixture.prompts.onUserInput(ID, "\x03");
    fixture.clock.now += 5_000;
    await expect(fixture.deliver()).resolves.toMatchObject({ result: "sent" });
  });

  test("a slash command leaves the tab uncertain until the next prompt", () => {
    const fixture = setup();
    fixture.prompts.onUserInput(ID, "/model\r");
    fixture.clock.now += 60_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    fixture.prompts.onHook(ID, "Stop");
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    fixture.prompts.onHook(ID, "UserPromptSubmit");
    fixture.prompts.onHook(ID, "Stop");
    expect(fixture.prompts.readiness(ID)).toBe("ready");
  });

  test("a prompt the user did not send leaves their draft and an unclear screen alone", async () => {
    // Claude also sends UserPromptSubmit when a background subagent reports back.
    const reportBack = (fixture: ReturnType<typeof setup>) => {
      fixture.prompts.onHook(ID, "UserPromptSubmit");
      fixture.prompts.onHook(ID, "Stop");
      fixture.clock.now += 60_000;
    };
    const draft = setup();
    draft.prompts.onUserInput(ID, "half a sent");
    reportBack(draft);
    await expectNothingWritten(draft);

    const interrupted = setup();
    interrupted.prompts.onHook(ID, "Interrupt");
    reportBack(interrupted);
    await expectNothingWritten(interrupted);
    interrupted.prompts.onUserInput(ID, "go on\r");
    reportBack(interrupted);
    expect(interrupted.prompts.readiness(ID)).toBe("ready");

    const afterCommand = setup();
    afterCommand.prompts.onUserInput(ID, "/model\r");
    afterCommand.prompts.onUserInput(ID, "draft");
    reportBack(afterCommand);
    await expectNothingWritten(afterCommand);
  });

  test("a late confirmation of strIDEterm's own Enter frees the tab, unless the user typed meanwhile", async () => {
    for (const [typed, readiness] of [
      ["", "ready"],
      ["draft", "waiting-user"],
    ] as const) {
      const fixture = setup();
      fixture.hooks.confirm = false;
      await expect(fixture.deliver()).resolves.toEqual({ result: "not-confirmed" });
      if (typed) fixture.prompts.onUserInput(ID, typed);
      fixture.prompts.onHook(ID, "UserPromptSubmit");
      fixture.prompts.onHook(ID, "Stop");
      fixture.clock.now += 60_000;
      expect(fixture.prompts.readiness(ID)).toBe(readiness);
    }
  });

  test("without a foreground program the shell's marks say who has the terminal", () => {
    const fixture = setup();
    fixture.facts.shellHosted = true;
    // cmd.exe reports nothing: the keys and the hooks are all there is.
    expect(fixture.prompts.readiness(ID)).toBe("ready");
    fixture.prompts.onShellMark(ID, true);
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    // A hook that arrives after the agent has gone does not bring it back.
    fixture.prompts.onHook(ID, "Stop");
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    fixture.prompts.onShellMark(ID, false);
    expect(fixture.prompts.readiness(ID)).toBe("ready");
    fixture.prompts.onShellMark(ID, true);
    fixture.prompts.onHook(ID, "UserPromptSubmit");
    expect(fixture.prompts.atShell(ID)).toBe(false);
  });

  test("the foreground program outweighs the marks, and neither matters without a shell behind the agent", () => {
    const fixture = setup();
    fixture.facts.shellHosted = true;
    fixture.facts.shellForeground = false;
    fixture.prompts.onShellMark(ID, true);
    expect(fixture.prompts.atShell(ID)).toBe(false);
    fixture.facts.shellForeground = true;
    fixture.prompts.onShellMark(ID, false);
    expect(fixture.prompts.atShell(ID)).toBe(true);
    fixture.facts.shellHosted = false;
    expect(fixture.prompts.atShell(ID)).toBe(false);
  });

  test("an agent that exits between the text and the Enter gets no Enter", async () => {
    const fixture = setup();
    fixture.facts.shellHosted = true;
    fixture.facts.shellForeground = false;
    fixture.hooks.onWrite = () => (fixture.facts.shellForeground = true);
    await expect(fixture.deliver()).resolves.toEqual({ result: "not-ready" });
    expect(fixture.writes).toEqual([TEXT]);
  });

  test.each([
    ["Ctrl+C twice", ["\x03", "\x03"]],
    ["two Ctrl+C at once", ["\x03\x03"]],
    ["Ctrl+D", ["\x04"]],
  ])("%s may have quit the agent", (_name, keys) => {
    const fixture = setup();
    for (const key of keys) fixture.prompts.onUserInput(ID, key);
    fixture.clock.now += 60_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("a double Esc leaves the tab uncertain", () => {
    const fixture = setup();
    fixture.prompts.onUserInput(ID, "\x1b");
    fixture.prompts.onUserInput(ID, "\x1b");
    fixture.clock.now += 60_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test.each(["StopFailure", "Interrupt", "SessionEnd"])("after %s an Enter is not safe", (hook) => {
    const fixture = setup();
    fixture.prompts.onHook(ID, hook);
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("Esc alone does not end a turn", () => {
    const fixture = setup();
    fixture.prompts.onHook(ID, "UserPromptSubmit");
    fixture.prompts.onUserInput(ID, "\x1b");
    fixture.clock.now += 60 * 60_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-turn");
  });

  test("the user must have left the tab alone for three seconds", () => {
    const fixture = setup();
    fixture.prompts.onUserInput(ID, "\x03");
    fixture.clock.now += 2_999;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
    fixture.clock.now += 1;
    expect(fixture.prompts.readiness(ID)).toBe("ready");
  });

  test("text typed while a dialog looks open is still text in the input line", () => {
    const fixture = setup();
    fixture.facts.dialogOpen = true;
    for (const key of "draft") fixture.prompts.onUserInput(ID, key);
    fixture.facts.dialogOpen = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("a draft of digits is still text when a dialog was announced and is gone", () => {
    const fixture = setup();
    fixture.facts.dialogShown = true;
    fixture.prompts.onUserInput(ID, "4");
    fixture.prompts.onUserInput(ID, "2");
    fixture.facts.dialogShown = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("typing that is no answer is kept although a dialog was announced", () => {
    const fixture = setup();
    fixture.facts.dialogShown = true;
    fixture.prompts.onUserInput(ID, "d");
    fixture.facts.dialogShown = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("a parked permission request that shows no dialog swallows nothing", () => {
    const fixture = setup();
    fixture.facts.dialogOpen = true;
    fixture.prompts.onUserInput(ID, "4");
    fixture.facts.dialogOpen = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("the next dialog takes an answering key again", () => {
    const fixture = setup();
    fixture.facts.dialogShown = true;
    fixture.prompts.onUserInput(ID, "1");
    fixture.prompts.onHook(ID, "Notification");
    fixture.prompts.onUserInput(ID, "1");
    fixture.facts.dialogShown = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("ready");
  });

  test("an answering key in a dialog is not text in the input line", () => {
    const fixture = setup();
    fixture.facts.dialogShown = true;
    fixture.facts.dialogOpen = true;
    fixture.prompts.onUserInput(ID, "2");
    fixture.facts.dialogOpen = false;
    fixture.clock.now += 5_000;
    expect(fixture.prompts.readiness(ID)).toBe("ready");
  });

  test("a new process starts with an empty input line", () => {
    const fixture = setup();
    fixture.prompts.onUserInput(ID, "text");
    fixture.prompts.reset(ID);
    expect(fixture.prompts.readiness(ID)).toBe("ready");
  });
});

describe("between the text and the Enter", () => {
  const during = (change: (fixture: ReturnType<typeof setup>) => void) => {
    const fixture = setup();
    fixture.hooks.onSleep = (ms) => {
      if (ms === 200) change(fixture);
    };
    return fixture;
  };

  test("text typed by the user withholds the Enter", async () => {
    const fixture = during((f) => f.prompts.onUserInput(ID, "x"));
    await expect(fixture.deliver()).resolves.toEqual({ result: "not-ready" });
    expect(fixture.writes).toEqual([TEXT]);
  });

  // Each of these leaves readiness intact three seconds later or at once, so only its own check can hold the Enter.
  test("any input withholds the Enter, even one that leaves the input line empty", async () => {
    const fixture = during((f) => {
      f.prompts.onUserInput(ID, "\x03");
      f.clock.now += 5_000;
    });
    await expect(fixture.deliver()).resolves.toEqual({ result: "not-ready" });
    expect(fixture.writes).toEqual([TEXT]);
  });

  test("a dialog appearing withholds the Enter", async () => {
    const fixture = during((f) => (f.facts.dialogOpen = true));
    await expect(fixture.deliver()).resolves.toEqual({ result: "not-ready" });
    expect(fixture.writes).toEqual([TEXT]);
    // Our text is in the input line now.
    fixture.facts.dialogOpen = false;
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test.each([
    ["another process", (f: ReturnType<typeof setup>) => (f.facts.process = "pty-2")],
    ["a respawn event", (f: ReturnType<typeof setup>) => f.prompts.reset(ID)],
  ])("%s does not get the Enter", async (_name, change) => {
    const fixture = during(change);
    await expect(fixture.deliver()).resolves.toEqual({ result: "closed" });
    expect(fixture.writes).toEqual([TEXT]);
  });

  test("an abort withholds the Enter", async () => {
    const controller = new AbortController();
    const fixture = during(() => controller.abort());
    await expect(fixture.deliver(PASTE, controller.signal)).resolves.toEqual({ result: "aborted" });
    expect(fixture.writes).toEqual([TEXT]);
  });
});

describe("typing and confirmation", () => {
  test("a typed provider gets one character at a time", async () => {
    const fixture = setup();
    await expect(fixture.deliver(TYPE, undefined, "abc")).resolves.toMatchObject({ result: "sent" });
    expect(fixture.writes).toEqual(["a", "b", "c", "\r"]);
  });

  test("typing stops at the first sign of the user", async () => {
    const fixture = setup();
    fixture.hooks.onWrite = (data) => {
      if (data === "b") fixture.prompts.onUserInput(ID, "z");
    };
    await expect(fixture.deliver(TYPE, undefined, "abc")).resolves.toEqual({ result: "not-ready" });
    expect(fixture.writes).toEqual(["a", "b"]);
  });

  test("an unconfirmed message is reported and gets no second Enter", async () => {
    const fixture = setup();
    fixture.hooks.confirm = false;
    await expect(fixture.deliver()).resolves.toEqual({ result: "not-confirmed" });
    expect(fixture.writes).toEqual([TEXT, "\r"]);
    expect(fixture.prompts.readiness(ID)).toBe("waiting-user");
  });

  test("it waits for the turn to end and then sends", async () => {
    const fixture = setup();
    fixture.prompts.onHook(ID, "UserPromptSubmit");
    const stop = vi.fn(() => fixture.prompts.onHook(ID, "Stop"));
    fixture.hooks.onSleep = (ms) => {
      if (ms === 1_000) stop();
    };
    await expect(fixture.deliver()).resolves.toMatchObject({ result: "sent" });
    expect(fixture.waiting).toEqual(["waiting-turn"]);
    expect(stop).toHaveBeenCalledOnce();
  });
});
