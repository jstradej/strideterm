/**
 * Sends one line to an agent tab the user works in, and presses Enter only when that is safe.
 *
 * The rule above everything else: an Enter from strIDEterm must never answer a dialog, submit text the user typed,
 * or run in a shell. Every doubt therefore means "not ready"; the caller can always go on without the agent. The one
 * gap is an agent that crashed in a shell that does not say so, see `atShell`.
 *
 * The task runner has its own injection for its own sessions and does not track ordinary tabs, which is why this
 * is a separate, much stricter thing that only shares its reading of the user's input.
 */
import { foldTerminalInput } from "./agent-task-runner.js";

/** How long the user must have left the tab alone. */
const USER_QUIET_MS = 3_000;
const POLL_MS = 1_000;
const READY_TIMEOUT_MS = 15 * 60_000;
const CONFIRM_TIMEOUT_MS = 10_000;
const DIALOG_KEY = /^(?:[1-9]|\r|\t|\x1b|\x1b\[[A-D])$/u;

/** What the runtime knows about a tab right now. */
export interface LivePromptFacts {
  /** Identity of the PTY process: a respawned tab is another one. */
  process: unknown;
  running: boolean;
  /** The agent has reported a finished turn or a dialog through its hooks. */
  hookCapable: boolean;
  /** The agent's conversation is open. */
  conversation: boolean;
  turnActive: boolean;
  activeSubagents: number;
  /** A permission request, a question or another blocking prompt is on the screen. */
  dialogOpen: boolean;
  /** A dialog the agent itself announced, so one that takes the user's next answering key. */
  dialogShown: boolean;
  /** The agent's command was typed into a shell, which is still there when the agent goes away. */
  shellHosted: boolean;
  /** Whether a shell is the terminal's foreground program; undefined where the system does not say (Windows). */
  shellForeground?: boolean;
  /** Something else of strIDEterm writes into this tab (a companion loop). */
  otherWriter: boolean;
}

export type LivePromptReadiness = "ready" | "waiting-turn" | "waiting-user";

export interface LivePromptStrategy {
  style: string;
  typingGapMs: number;
  submitDelayMs: number;
}

/** Counters of the tab's hooks, to tell what happened after a message was sent. */
export interface LivePromptMark {
  /** Changes when the tab is respawned or removed. */
  tab: object;
  process: unknown;
  stops: number;
  aborts: number;
}

export type LivePromptDelivery =
  { result: "sent"; mark: LivePromptMark } | { result: "not-ready" | "not-confirmed" | "closed" | "aborted" };

interface TabState {
  pending: boolean;
  uncertain: boolean;
  /** `pending` is strIDEterm's own unconfirmed Enter, which a late UserPromptSubmit still confirms. */
  ownEnter: boolean;
  /** The user pressed Enter after whatever made the tab uncertain, so a prompt hook may be theirs. */
  userEntered: boolean;
  lastInputAt: number;
  lastChar: string;
  escRun: number;
  /** Counts every input of the user, also into a dialog. */
  inputs: number;
  turnActive: boolean;
  stops: number;
  aborts: number;
  /** By the shell's own marks, its last command has finished and no other has started. */
  shellReturned: boolean;
  interruptKey: boolean;
  /** The open dialog already got its answering key. */
  dialogAnswered: boolean;
  confirmations: Set<(submitted: boolean) => void>;
}

export type LivePromptSleep = (ms: number, signal: AbortSignal) => Promise<void>;

export const abortableSleep: LivePromptSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done);
  });

export function createAgentLivePrompts(options: {
  facts: (sessionId: string) => LivePromptFacts | null;
  /** Writes to the PTY. It must not count as the user's input. */
  write: (sessionId: string, data: string) => void;
  now?: () => number;
  sleep?: LivePromptSleep;
}) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const tabs = new Map<string, TabState>();

  function tab(sessionId: string): TabState {
    let state = tabs.get(sessionId);
    if (!state) {
      state = {
        pending: false,
        uncertain: false,
        ownEnter: false,
        userEntered: false,
        lastInputAt: 0,
        lastChar: "",
        escRun: 0,
        inputs: 0,
        turnActive: false,
        stops: 0,
        aborts: 0,
        shellReturned: false,
        interruptKey: false,
        dialogAnswered: false,
        confirmations: new Set(),
      };
      tabs.set(sessionId, state);
    }
    return state;
  }

  const settle = (state: TabState, submitted: boolean) => {
    for (const resolve of [...state.confirmations]) resolve(submitted);
  };

  function reset(sessionId: string): void {
    const state = tabs.get(sessionId);
    if (!state) return;
    tabs.delete(sessionId);
    settle(state, false);
  }

  /**
   * Whether the agent has gone and its shell has the terminal. cmd.exe says neither, so there only the user's keys and
   * the agent's hooks tell. An agent that crashed there can be missed; the shell then gets one line that names no
   * program, never text of the user.
   */
  function atShell(sessionId: string): boolean {
    const facts = options.facts(sessionId);
    return Boolean(facts?.shellHosted) && (facts?.shellForeground ?? tab(sessionId).shellReturned);
  }

  function readiness(sessionId: string): LivePromptReadiness {
    const facts = options.facts(sessionId);
    const state = tab(sessionId);
    if (!facts) return "waiting-user";
    // A turn is over only when a hook says so; silence never ends it.
    if (facts.turnActive || state.turnActive || facts.activeSubagents > 0) return "waiting-turn";
    if (
      !facts.running ||
      !facts.hookCapable ||
      !facts.conversation ||
      facts.dialogOpen ||
      atShell(sessionId) ||
      facts.otherWriter ||
      state.pending ||
      state.uncertain ||
      now() - state.lastInputAt < USER_QUIET_MS
    )
      return "waiting-user";
    return "ready";
  }

  return {
    readiness,
    atShell,

    /** The shell reported (OSC 133) that a command finished, or that one started. */
    onShellMark(sessionId: string, finished: boolean): void {
      tab(sessionId).shellReturned = finished;
    },

    /** The user's own input, from the terminal-input path (passive terminal reports are filtered out before). */
    onUserInput(sessionId: string, data: string): void {
      const state = tab(sessionId);
      state.inputs += 1;
      state.lastInputAt = now();
      // One answering key goes to an announced dialog. Anything else is kept: the dialog may be gone already and
      // the text then sits in the agent's input line.
      const shown = options.facts(sessionId)?.dialogShown === true;
      if (!shown) state.dialogAnswered = false;
      else if (!state.dialogAnswered && DIALOG_KEY.test(data)) {
        // Enter, Esc and the arrows leave no text behind, so only a digit uses the allowance up.
        state.dialogAnswered = /^[1-9]$/u.test(data);
        return;
      }
      const next = foldTerminalInput(state, data);
      state.pending = next.pending;
      state.lastChar = next.lastChar;
      state.escRun = next.escRun;
      // A slash command or a double Esc may have opened a picker that an Enter would answer.
      if (next.entered || next.doubleEscaped) {
        state.uncertain = true;
        state.userEntered = !next.doubleEscaped;
      }
      state.ownEnter = false;
      // One Ctrl+C empties the input line; a second one quits the agent. (Ctrl+D stays in `pending` like any key.)
      const interrupt = data.includes("\x03");
      if (interrupt) {
        state.pending = false;
        state.uncertain = state.interruptKey || data.indexOf("\x03") !== data.lastIndexOf("\x03");
        state.userEntered = false;
      }
      state.interruptKey = interrupt;
    },

    /** A hook of the tab's main agent (never of a subagent). */
    onHook(sessionId: string, hook: string): void {
      const state = tab(sessionId);
      // A new dialog or a new turn: the next answering key is for it.
      if (hook === "Notification" || hook === "UserPromptSubmit" || hook === "Stop") state.dialogAnswered = false;
      if (hook === "UserPromptSubmit") {
        state.turnActive = true;
        state.shellReturned = state.interruptKey = false;
        // Claude sends this hook also when a background subagent reports back. Then nobody pressed Enter: a draft is
        // still in the input line and a menu is still open.
        if (state.ownEnter) state.pending = false;
        if (state.userEntered) state.uncertain = false;
        state.ownEnter = state.userEntered = false;
        settle(state, true);
      } else if (hook === "Stop") {
        // It does not clear `uncertain`: a slash command queued during the turn may open a picker now.
        // Nor `shellReturned`: the hook may arrive after the agent has gone.
        state.turnActive = false;
        state.stops += 1;
      } else if (hook === "StopFailure" || hook === "Interrupt" || hook === "SessionEnd") {
        state.turnActive = false;
        state.aborts += 1;
        // A usage-limit menu may be open now, or the interrupted prompt may be back in the input line.
        state.uncertain = true;
        state.userEntered = false;
      }
    },

    /** A new process (empty input line, no turn) or a removed tab. */
    reset,

    /** strIDEterm left text in the tab's input line. */
    markPending(sessionId: string): void {
      tab(sessionId).pending = true;
    },

    /** What a sent message is compared with, and whether the tab's turn is running. */
    turn(sessionId: string): LivePromptMark & { turnActive: boolean } {
      const state = tab(sessionId);
      return {
        tab: state,
        process: options.facts(sessionId)?.process,
        stops: state.stops,
        aborts: state.aborts,
        turnActive: state.turnActive,
      };
    },

    /**
     * Waits until the tab is free, writes the one-line message and presses Enter once. Whenever anything changes
     * between the first character and the Enter, the Enter is withheld.
     */
    async deliver(input: {
      sessionId: string;
      text: string;
      strategy: LivePromptStrategy;
      signal: AbortSignal;
      onWaiting: (step: Exclude<LivePromptReadiness, "ready">) => Promise<void> | void;
    }): Promise<LivePromptDelivery> {
      const { sessionId, strategy, signal } = input;
      const state = tab(sessionId);
      const process = options.facts(sessionId)?.process;
      const gone = () => {
        const facts = options.facts(sessionId);
        return tabs.get(sessionId) !== state || !facts?.running || facts.process !== process;
      };
      const deadline = now() + READY_TIMEOUT_MS;
      for (;;) {
        if (signal.aborted) return { result: "aborted" };
        if (gone()) return { result: "closed" };
        const ready = readiness(sessionId);
        if (ready === "ready") break;
        await input.onWaiting(ready);
        if (now() >= deadline) return { result: "not-ready" };
        await sleep(POLL_MS, signal);
      }

      const inputs = state.inputs;
      let written = false;
      const withheld = (): LivePromptDelivery | null => {
        const result = signal.aborted
          ? "aborted"
          : gone()
            ? "closed"
            : state.inputs !== inputs || readiness(sessionId) !== "ready"
              ? "not-ready"
              : null;
        if (!result) return null;
        // What was written stays in the input line, where the user's Enter would now send it.
        if (written && result !== "closed") state.pending = true;
        return { result };
      };

      for (const chunk of strategy.style === "type" ? [...input.text] : [input.text]) {
        const stop = withheld();
        if (stop) return stop;
        options.write(sessionId, chunk);
        written = true;
        if (strategy.style === "type") await sleep(strategy.typingGapMs, signal);
      }
      await sleep(strategy.submitDelayMs, signal);
      const stop = withheld();
      if (stop) return stop;

      const mark: LivePromptMark = { tab: state, process, stops: state.stops, aborts: state.aborts };
      const waiting = new AbortController();
      const confirmed = new Promise<boolean>((resolve) => {
        const finish = (submitted: boolean) => {
          state.confirmations.delete(finish);
          waiting.abort();
          resolve(submitted);
        };
        state.confirmations.add(finish);
        signal.addEventListener("abort", () => finish(false), { once: true, signal: waiting.signal });
        options.write(sessionId, "\r");
        void sleep(CONFIRM_TIMEOUT_MS, waiting.signal).then(() => finish(false));
      });
      if (await confirmed) return { result: "sent", mark };
      if (signal.aborted) return { result: "aborted" };
      if (gone()) return { result: "closed" };
      // No second Enter: the first one may still arrive.
      state.pending = state.ownEnter = true;
      return { result: "not-confirmed" };
    },
  };
}

export type AgentLivePrompts = ReturnType<typeof createAgentLivePrompts>;
