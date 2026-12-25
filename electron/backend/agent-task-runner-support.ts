import { getLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import type { WorkspaceState } from "../shared/types/state.js";
import type { CompanionRole, TaskState } from "../shared/types/task.js";
import { sessionIdFor as sharedSessionIdFor } from "../shared/task-states.js";
import type { TaskBindingRole } from "../shared/task-states.js";

export const log: Logger = getLogger("task-runner");

export const COPILOT_PROGRAMMATIC_JUDGE_PROMPT_FILE = "JUDGE_INPUT.md";

export const COPILOT_PROGRAMMATIC_JUDGE_TIMEOUT_MS = 180_000;

// ------ Types -------

/** Full task state as used internally (extends persisted TaskState with runtime fields) */
export interface RuntimeTaskState extends TaskState {
  judgeNudged?: boolean;
  // Attached mode only.
  /** True once a capture-incomplete nudge has been sent to Primary; a second
   * incomplete idle pauses instead of nudging forever. */
  captureNudged?: boolean;
  /** Which evaluation phase the last companion request was for — read back
   * by _handleCompanionVerdict / recovery to validate the verdict on disk. */
  companionPhase?: "baseline" | "round-review" | "recovery";
  /** How many times the runner has asked the Companion to rewrite a malformed
   * or stale verdict for the CURRENT evaluation. Deliberately not `judgeNudged`:
   * that one boolean is shared with the "no file at all" branch, so a
   * missing-then-malformed sequence used to get zero repair attempts, and one
   * rejection was enough to pause a task the Companion could still have fixed. */
  companionRepairAttempts?: number;
  /** The rejected verdict bytes the last repair request was about. Several idle
   * signals arrive per Companion turn (hook:stop, notification, the watcher
   * backstop) and each re-reads the same unchanged file — without this they
   * would burn the whole repair budget on one rejection. */
  companionRepairFingerprint?: string;
  /** Questions from the last "needs-input" companion verdict, surfaced by
   * the Dashboard and consumed by answerCompanionTask. */
  pendingQuestions?: Array<{ id: string; question: string; whyNeeded: string; options?: string[] }>;
  // showerResumePrompt, pausedFromState, promptSent are already in TaskState
  [key: string]: unknown; // index signature for TaskData compatibility in prompts
}

export const COMPANION_ROLE_DISPLAY_NAMES: Record<CompanionRole, string> = {
  reviewer: "Reviewer",
  planner: "Planner",
  consultant: "Consultant",
  critic: "Critic",
};

/** A workspace that has a task attached (narrowed from WorkspaceState) */
export interface TaskWorkspaceState extends WorkspaceState {
  task: RuntimeTaskState;
}

export interface TaskOperationContext {
  readonly id: number;
  readonly label: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly mode: string;
  readonly lifecycleEpoch: number;
  readonly cwd: string;
  readonly workerPanelId: string;
  readonly judgePanelId: string;
  readonly workerWorkspaceId: string;
  readonly round?: number;
  readonly checksRound: boolean;
  readonly evaluationAttempt?: number;
  readonly checksEvaluationAttempt: boolean;
  readonly sessionEpochs: Record<string, number>;
  /** Which role each `sessionEpochs` key was captured for — diagnostics only. */
  readonly sessionRoles: Readonly<Record<string, TaskBindingRole>>;
  /** Date.now() at capture — lets a refusal report how long the step ran. */
  readonly capturedAt: number;
  /** Set by an operation that races the hook-driven main line by design. */
  readonly expectedRefusal?: ExpectedTaskOperationRefusal;
  rejectedLogged: boolean;
}

/** One identity check a stale task operation failed. Ids, states, counters and
 * (only for the cwd check) paths — never prompt text or terminal content. */
export interface TaskOperationCheckFailure {
  readonly check: string;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly sessionId?: string;
  readonly role?: TaskBindingRole;
}

/**
 * A refusal the operation (or one call site) declares normal: a backstop, a
 * timer or a probe that loses to the step it races. When every failed check is
 * in `checks` (or `checks` is omitted), the refusal is logged at debug with
 * `reason` instead of as a possibly stuck task.
 */
export interface ExpectedTaskOperationRefusal {
  readonly reason: string;
  readonly checks?: ReadonlySet<string>;
}

/**
 * Checks whose failure means the task itself moved on — disposed runner, a
 * lifecycle advance (start / resume / reset / reject / pause / complete / fail
 * all advance it), the workspace or task gone, or a different task. A step
 * refused for one of these is expected and logs at debug. Any other refusal —
 * a session incarnation (user input into an agent panel, a respawn, a panel
 * closed), a moved panel / cwd / mode, or a state or round the task reached
 * without a lifecycle change — stops the step with nothing else to drive the
 * task, so it logs at warn. See _reportStaleTaskOperation.
 */
export const LIFECYCLE_EXPLAINED_CHECKS: ReadonlySet<string> = new Set([
  "disposed",
  "lifecycleEpoch",
  "workspace",
  "task",
  "taskId",
]);

/**
 * The checks another runner step trips when it advances the task — a forward
 * transition (running → evaluating → judge-evaluating → running, the attached
 * equivalents), a new round or a new Companion evaluation attempt. None of them
 * advances the lifecycle epoch. A main-line step holds the ownership guard for
 * its phase, so for it such a change is unexpected and stays a warn; only an
 * operation that races the main line by design (the watcher backstop, the
 * rate-limit confirm window, a replay queued behind a pass) declares it.
 */
export const TASK_ADVANCED_CHECKS: ReadonlySet<string> = new Set(["state", "round", "evaluationAttempt"]);

/**
 * Why a pending injection was cancelled, recorded so the step it belonged to
 * can say so when it finds its controller gone. Every reason except the
 * session-level ones is a lifecycle event or a newer injection that takes over.
 */
export type InjectionCancelReason =
  | "superseded-by-new-injection"
  | "task-left-active-state"
  | "managed-session-restart"
  | "disposed"
  | "quota-auto-resume"
  | "session-exit"
  | "session-reset";

export const EXPLAINED_INJECTION_CANCELS: ReadonlySet<InjectionCancelReason> = new Set([
  "superseded-by-new-injection",
  "task-left-active-state",
  "managed-session-restart",
  "disposed",
  "quota-auto-resume",
]);

/** How one runner write (text + Enter) ended — see _deliverRunnerText. */
export type RunnerWriteOutcome = "submitted" | "interrupted" | "stopped";

/** What a polite runner write is waiting for — see _politeWaitReason. */
export type PoliteWaitReason =
  "dialog-open" | "ui-uncertain" | "user-typing" | "agent-turn" | "agent-answer" | "submit-pending";

/**
 * What the agent's screen shows, as far as the runner can know it:
 *  - "prompt"    — at its prompt (nothing signalled otherwise);
 *  - "dialog"    — a permission / question / elicitation dialog is up;
 *  - "uncertain" — the user pressed Esc twice in a row, which may have
 *    opened a selector where an Enter picks an old message: Claude Code's
 *    rewind picker (two Escs within 800 ms) or Codex's backtrack (two Escs
 *    with no other key between them, however far apart). The runner cannot
 *    see the gap the agent saw, so any two Escs in a row count. Only a
 *    submitted prompt (UserPromptSubmit) or the user's own word settles it
 *    — never a turn-end signal, which might arrive with the selector open.
 * A single Esc only closes a menu, rejects a dialog or interrupts the turn —
 * the agent is back at its prompt after it. Anything but "prompt" blocks
 * every runner write — see _politeWaitReason.
 */
export type SessionUiState = "prompt" | "dialog" | "uncertain";

/**
 * What the runner knows about the user's hands in one task session — fed by
 * the user's terminal input (onUserInput) and the idle / hook signals the
 * runner already receives. Diagnostics and polite injection only; never task
 * state, never persisted, never logged as text.
 */
export interface SessionUserActivity {
  /** Date.now() of the user's last real keystroke or paste; 0 = never. */
  lastInputAt: number;
  /** The composer probably holds text the user has not submitted. */
  pending: boolean;
  /** Last input character — a backslash or ESC before Enter makes it a newline. */
  lastChar: string;
  /** A turn is running since the last submit seen (the user's, ours, or a hook). */
  turnActive: boolean;
  /** …and that turn answers the user (their Enter, or ours sent on their behalf). */
  userTurn: boolean;
  turnStartedAt: number;
  /** What the agent's screen shows — see SessionUiState. */
  uiState: SessionUiState;
  /** Escs pressed in a row, with no other key (the user's or the runner's) between them. */
  escRun: number;
  /** This session has reported a submitted prompt (its UserPromptSubmit hook works). */
  sawPromptSubmit: boolean;
  /** When the runner's own write was last submitted into this session. */
  lastRunnerSubmitAt: number;
  /** When the agent last reported a submitted prompt (UserPromptSubmit), anyone's. */
  lastPromptSubmitAt: number;
  /** The injection whose /clear still waits for its prompt, and when the /clear went in. */
  clearGeneration: AbortController | null;
  clearedAt: number;
}

/** Idle-signal sources that mean a dialog is waiting on the user, not that the turn ended. */
export const DIALOG_IDLE_SOURCES: ReadonlySet<string> = new Set([
  "hook:permission_prompt",
  "hook:elicitation_dialog",
  "hook:elicitation_url_dialog",
  "hook:agent_needs_input",
  "hook:quota_auto_resume_stale",
  "hook:quota_auto_resume_disabled",
]);

/** Task states in which runtime-attention.ts holds back a task panel's normal-urgency question. */
export const RUNNER_OWNED_TURN_STATES: ReadonlySet<string> = new Set([
  "running",
  "evaluating",
  "judge-evaluating",
  "refreshing",
]);

/** Turn ends the agent reports itself — they also mean no dialog is open. */
export const DIALOG_CLOSING_IDLE_SOURCES: ReadonlySet<string> = new Set([
  "hook:stop",
  "hook:idle_prompt",
  "hook:notification",
  "osc133",
]);

/** Idle-signal sources that end the agent's turn: hooks for hook-capable
 * providers, the runtime's silence detection for the others. */
export const TURN_END_IDLE_SOURCES: ReadonlySet<string> = new Set([
  "hook:stop",
  "hook:idle_prompt",
  "hook:notification",
  "silence",
  "hook-fallback",
  "osc133",
]);

export const BRACKETED_PASTE_START = "\x1b[200~";

export const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * Fold one chunk of the user's terminal input into what is known about the
 * agent's composer. Generic across agent TUIs:
 *  - printable text and bracketed-paste content → pending;
 *  - a bare Enter ("\r") → submits it — unless it follows a backslash or ESC,
 *    the newline forms agents accept (backslash+Enter, Alt/Option+Enter);
 *  - Ctrl+C → clears it (or, with nothing typed, interrupts the agent);
 *  - Esc (a lone ESC, not the start of a key sequence) → interrupts the agent
 *    and leaves the composer as it was;
 *  - anything else (arrows, history, editing keys, "\n", CSI-u Shift+Enter,
 *    unknown sequences) → pending.
 * When unsure it says "pending": a false pending only costs an Enter on an
 * empty composer, which agent TUIs ignore, while a false "submitted" would let
 * the runner glue its prompt onto the user's text. `entered` reports any bare
 * Enter (it also answers an open dialog); `submitted` one that sent text.
 * `dismissed` reports Esc or Ctrl+C — both reject an open dialog — `escaped`
 * Esc alone, and `interrupted` that the agent's turn was cut short (no Stop
 * hook follows). `escRun` counts the Escs pressed in a row with no other key
 * between them, across chunks; `doubleEscaped` says it reached two — the one
 * Esc pattern that may open a selector (see SessionUiState).
 */
export function foldTerminalInput(
  state: { pending: boolean; lastChar: string; escRun?: number },
  data: string,
): {
  pending: boolean;
  lastChar: string;
  entered: boolean;
  submitted: boolean;
  dismissed: boolean;
  escaped: boolean;
  interrupted: boolean;
  escRun: number;
  doubleEscaped: boolean;
} {
  let { pending, lastChar } = state;
  let escRun = state.escRun ?? 0;
  let entered = false;
  let submitted = false;
  let dismissed = false;
  let escaped = false;
  let interrupted = false;
  let doubleEscaped = false;
  let index = 0;
  while (index < data.length) {
    if (data.startsWith(BRACKETED_PASTE_START, index)) {
      const end = data.indexOf(BRACKETED_PASTE_END, index + BRACKETED_PASTE_START.length);
      index = end < 0 ? data.length : end + BRACKETED_PASTE_END.length;
      pending = true;
      lastChar = "";
      escRun = 0;
      continue;
    }
    const char = data[index];
    index += 1;
    if (char === "\x03") {
      dismissed = true;
      // With text in the composer Ctrl+C clears it; with none it interrupts.
      if (!pending) interrupted = true;
      pending = false;
      lastChar = "";
      escRun = 0;
      continue;
    }
    // A lone ESC is the Esc key — xterm sends sequences (arrows, Alt+key,
    // Alt+Enter) as one chunk that starts with ESC and goes on.
    if (char === "\x1b" && (index >= data.length || data[index] === "\x1b")) {
      dismissed = true;
      escaped = true;
      interrupted = true;
      lastChar = "";
      escRun += 1;
      if (escRun >= 2) doubleEscaped = true;
      continue;
    }
    escRun = 0;
    if (char === "\r" && lastChar !== "\\" && lastChar !== "\x1b") {
      entered = true;
      if (pending) submitted = true;
      pending = false;
      lastChar = char;
      continue;
    }
    pending = true;
    lastChar = char;
  }
  return { pending, lastChar, entered, submitted, dismissed, escaped, interrupted, escRun, doubleEscaped };
}

export type TaskStateKind =
  | "idle"
  | "running"
  | "paused"
  | "evaluating"
  | "judge-evaluating"
  | "refreshing"
  | "completed"
  | "failed"
  // Attached mode (Companion loop) only.
  | "capturing-context"
  | "brief-ready"
  | "awaiting-user";

export interface TaskRound {
  round: number;
  startedAt: string;
  checks: CheckResult[];
  judgeVerdict: string | null;
  judgeReason: string;
  action: string;
  [key: string]: unknown;
}

export interface CheckResult {
  label: string;
  passed: boolean;
  exitCode?: number;
  outputTail?: string;
}

export interface RaiseAlertArgs {
  projectId: string;
  panelId: string;
  sessionId: string;
  title: string;
  kind: string;
  tier: number;
  urgency: string;
  detail: string;
  message?: string;
}

export interface InjectionStrategy {
  style: string;
  submitDelayMs: number;
  typingGapMs: number;
  clearSettleMs: number;
}

// ------ Module-level pure helpers -------

export function quoteShellArg(value: unknown, platform: string = process.platform): string {
  const text = String(value ?? "");
  if (platform === "win32") return `"${text.replace(/"/g, '""')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The programmatic Judge runs the Copilot CLI directly on the host, outside any sandbox, so an isolated
 * workspace never uses it: its Judge is the interactive tab, which the session manager launches inside the
 * sandbox (and fails closed when it cannot).
 */
export function shouldUseProgrammaticCopilotJudge(
  providerConfig: { providerId?: string } | null | undefined,
  platform: string = process.platform,
  sandboxEnabled = false,
): boolean {
  return !sandboxEnabled && platform === "win32" && providerConfig?.providerId === "copilot";
}

export function buildProgrammaticCopilotJudgeCommand({
  promptPath,
  cwd,
  model,
  platform = process.platform,
}: {
  promptPath: string;
  cwd?: string;
  model?: string;
  platform?: string;
}): string {
  const source =
    platform === "win32" ? `type ${quoteShellArg(promptPath, platform)}` : `cat ${quoteShellArg(promptPath, platform)}`;
  const parts = ["copilot", "-s", "--no-ask-user", "--allow-all-tools"];
  if (cwd) parts.push("--add-dir", quoteShellArg(cwd, platform));
  if (model) parts.push("--model", quoteShellArg(model, platform));
  return `${source} | ${parts.join(" ")}`;
}

// Helper to narrow WorkspaceState to TaskWorkspaceState
export function isTaskWorkspace(workspace: WorkspaceState): workspace is TaskWorkspaceState {
  return workspace.kind === "task" && workspace.task != null;
}

export interface TaskBinding {
  workspace: TaskWorkspaceState;
  task: RuntimeTaskState;
  role: TaskBindingRole;
}

/**
 * Canonical session id for a task workspace's worker/"Primary" or
 * judge/"Companion" role. The implementation now lives in
 * `electron/shared/task-states.ts` so the renderer's running-agent selector
 * resolves the exact same id; this typed wrapper keeps the runner's call
 * sites (which always hold a narrowed TaskWorkspaceState) unchanged.
 */
export function sessionIdFor(workspace: TaskWorkspaceState, role: TaskBindingRole): string {
  return sharedSessionIdFor(workspace, role);
}
