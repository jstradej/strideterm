/// <reference types="node" />
import os from "node:os";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { isInputBlockingKind, isPassiveTerminalWait } from "../shared/attention-kinds.js";

/**
 * Pure utility functions and constants shared across runtime modules.
 * No state, no side effects — safe to import anywhere.
 */

// --- ANSI / terminal pattern matching ---

// Regexes below operate on terminal byte streams (ANSI/VT escape sequences).
// They are never applied to attacker-controlled network input, so ReDoS is
// not a realistic threat. safe-regex flags them on structural heuristics,
// not actual exploitability.
/* eslint-disable security/detect-unsafe-regex */
export const ANSI_ESCAPE_RE =
  /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007]*(?:\u0007|\u001B\\)|\u009B[0-?]*[ -/]*[@-~]/g;
export const OSC133_COMMAND_FINISHED_RE = /\u001B\]133;D(?:;(-?\d+))?/;
// OSC 133;C = command just submitted by the shell. Used as activity-start
// signal for the tab status chip. Kept separate from signal.busy which has
// different semantics (driven by output, governs notification eligibility).
export const OSC133_COMMAND_START_RE = /\u001B\]133;C/;
export const AGENT_NAME_RE = /\b(claude|codex|opencode|aider|gemini|copilot)\b/i;
export const AGENT_OUTPUT_RE =
  /\b(claude code|openai codex|codex|claude|gemini|aider|opencode|github copilot|copilot)\b/i;
export const AGENT_OUTPUT_BURST_THRESHOLD = 10;

export interface TerminalInputFilterState {
  mode:
    | "text"
    | "escape"
    | "escape-intermediate"
    | "csi"
    | "osc"
    | "osc-escape"
    | "control-string"
    | "control-string-escape";
  csiHasContent: boolean;
  mousePayloadRemaining: number;
}

export function createTerminalInputFilterState(): TerminalInputFilterState {
  return { mode: "text", csiHasContent: false, mousePayloadRemaining: 0 };
}

/**
 * Removes terminal control sequences from text accumulated for command
 * classification. This stateful filter is deliberately separate from PTY
 * forwarding: callers still send the original input bytes to the terminal.
 * Only a few parser flags are retained, never the sequence payload.
 */
export function filterTerminalInputText(data: string, state: TerminalInputFilterState): string {
  let result = "";
  for (const char of data) {
    const code = char.charCodeAt(0);
    if (state.mousePayloadRemaining > 0) {
      state.mousePayloadRemaining--;
      continue;
    }
    if (state.mode !== "text") {
      if (char === "\r" || char === "\n" || char === "\u0003" || char === "\u0004" || code === 0x7f || code === 0x08) {
        // An incomplete control sequence must not make Enter, Ctrl+C/D, or
        // editing keys stop working in the command classifier.
        state.mode = "text";
      }
    }
    if (state.mode === "csi" && code === 0x1b) state.mode = "escape";
    switch (state.mode) {
      case "text":
        if (code === 0x1b) state.mode = "escape";
        else if (code === 0x9b) {
          state.mode = "csi";
          state.csiHasContent = false;
        } else if (code === 0x9d) state.mode = "osc";
        else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
          state.mode = "control-string";
        } else result += char;
        break;
      case "escape":
        if (char === "[") {
          state.mode = "csi";
          state.csiHasContent = false;
        } else if (char === "]") state.mode = "osc";
        else if (char === "P" || char === "X" || char === "^" || char === "_") {
          state.mode = "control-string";
        } else if (code === 0x1b) state.mode = "escape";
        else if (code >= 0x20 && code <= 0x2f) state.mode = "escape-intermediate";
        else state.mode = "text";
        break;
      case "escape-intermediate":
        if (code === 0x1b) state.mode = "escape";
        else if (code >= 0x30 && code <= 0x7e) state.mode = "text";
        break;
      case "csi":
        if (code >= 0x40 && code <= 0x7e) {
          if (!state.csiHasContent && (char === "M" || char === "T")) {
            state.mousePayloadRemaining = char === "M" ? 3 : 6;
          }
          state.mode = "text";
        } else {
          state.csiHasContent = true;
        }
        break;
      case "osc":
        if (code === 0x07 || code === 0x9c) state.mode = "text";
        else if (code === 0x1b) state.mode = "osc-escape";
        break;
      case "osc-escape":
        if (char === "\\") state.mode = "text";
        else if (code !== 0x1b) state.mode = "osc";
        break;
      case "control-string":
        if (code === 0x9c) state.mode = "text";
        else if (code === 0x1b) state.mode = "control-string-escape";
        break;
      case "control-string-escape":
        if (char === "\\") state.mode = "text";
        else if (code !== 0x1b) state.mode = "control-string";
        break;
    }
  }
  return result;
}

// ----------------------------------------------------------------------
// Rate-limit detection
//
// Different agents surface "you're rate-limited" in very different ways:
//
//   - Claude Code (plan/session limit): renders an interactive
//     `/rate-limit-options` dialog (Stop and wait / Upgrade your plan) with
//     option 1 highlighted by default. Session stays alive — pressing Enter
//     accepts the default. After the wait, Claude Code does NOT auto-resume;
//     the user (or us) must send a `continue`-style prompt.
//   - Codex CLI: prints "Rate limit reached for ..." and exits.
//   - Gemini CLI: prints "Quota exceeded ..." / "Please retry in Ns" and
//     exits or fails the request.
//   - GitHub Copilot CLI: prints "Sorry, you've hit a rate limit ... try
//     again in 2 hours." and exits.
//
// Each detector reports whether a confirm keypress is needed (Claude only)
// and a reset time when one can be parsed. When the agent has exited
// (`needsConfirm: false`), the runner restarts the session before resuming.
// When the reset time is unknown (`resetAt: null`), the runner uses an
// exponential fallback delay.
// ----------------------------------------------------------------------

export interface RateLimitMatch {
  /** When the rate-limit window resets, or null if not parseable. */
  resetAt: Date | null;
  /** True if the agent is paused at a confirm prompt (Claude Code dialog). */
  needsConfirm: boolean;
  /** Provider hint for logging — not authoritative. */
  providerHint: "claude" | "codex" | "gemini" | "copilot" | "generic";
}

type RateLimitDetector = (text: string, now: Date) => RateLimitMatch | null;

/** Parse "HH:MM(am|pm)?" → next occurrence in local time. */
function parseClockTime(hh: string, mm: string, meridiem: string | undefined, now: Date): Date | null {
  let hours = Number(hh);
  const minutes = Number(mm);
  const m = (meridiem || "").toLowerCase();
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes < 0 || minutes > 59) return null;
  if (m === "pm" && hours < 12) hours += 12;
  if (m === "am" && hours === 12) hours = 0;
  if (hours < 0 || hours > 23) return null;
  const target = new Date(now);
  target.setHours(hours, minutes, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target;
}

// Claude Code's "/rate-limit-options" dialog. The notice line precedes the
// menu and includes a wall-clock reset, e.g. "resets 5:50am (Europe/Prague)".
// The TZ suffix is intentionally ignored — Claude Code displays the user's
// local zone, which matches the host clock.
const claudeCodePromptDetector: RateLimitDetector = (text, now) => {
  // Primary: the notice line. Current Claude Code writes "You've hit your
  // SESSION limit · resets 6:10pm (Europe/Prague)" — the older pattern lacked
  // the "session" word and silently stopped matching (incident C). Accept the
  // session/usage/weekly variants too.
  const m = text.match(
    /You['’]ve hit your (?:session |usage |weekly )?limit\s*[·.]?\s*resets\s+(\d{1,2})[:.](\d{2})\s*(am|pm)?/i,
  );
  if (m) {
    return {
      resetAt: parseClockTime(m[1]!, m[2]!, m[3], now),
      needsConfirm: true,
      providerHint: "claude",
    };
  }
  // Secondary signal: the /rate-limit-options dialog itself ("1. Stop and wait
  // for limit to reset"). The turn never ends while this dialog is open, so it
  // must be detected even when the notice line scrolled off or the format
  // changed again. Lift a reset time from a nearby "resets …" fragment if present.
  if (/Stop and wait for (?:the )?limit to reset/i.test(text) || /\/rate-limit-options\b/i.test(text)) {
    const resetMatch = text.match(/resets\s+(\d{1,2})[:.](\d{2})\s*(am|pm)?/i);
    return {
      resetAt: resetMatch ? parseClockTime(resetMatch[1]!, resetMatch[2]!, resetMatch[3], now) : null,
      needsConfirm: true,
      providerHint: "claude",
    };
  }
  return null;
};

// Codex CLI exits with "Rate limit reached for <model> ... Limit X, Used Y,
// Requested Z" or wraps an OpenAI `rate_limit_exceeded` error. There's no
// reset time in the console output, so the runner falls back to a delay.
//
// Pattern is intentionally tight: the verb "reached" or "exceeded" must come
// between "rate limit" and "for", followed by a model-name token. Earlier
// looser variants matched any "rate-limit ... for ..." within 40 chars and
// false-positived on narrative mentions like "// rate-limit detection runs
// for any agent" — that locked up the worker via task.rateLimitedUntil.
const codexDetector: RateLimitDetector = (_text, _now) => {
  if (!/(?:rate[\s_-]?limit\s+(?:reached|exceeded)\s+for\s+[\w.-]+|rate_limit_exceeded)/i.test(_text)) return null;
  return { resetAt: null, needsConfirm: false, providerHint: "codex" };
};

// Gemini CLI / Code Assist surfaces 429s with a "retryDelay"-derived hint
// like "Please retry in 15.002s". Sometimes only a generic "Quota exceeded"
// is shown; in that case the runner uses a fallback delay.
const geminiDetector: RateLimitDetector = (text, now) => {
  const retry = text.match(/Please retry in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (retry) {
    const seconds = Number(retry[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return {
        resetAt: new Date(now.getTime() + Math.ceil(seconds * 1000)),
        needsConfirm: false,
        providerHint: "gemini",
      };
    }
  }
  if (/\b(?:Quota exceeded for|exceeded your current quota|generate_content_free_tier)\b/i.test(text)) {
    return { resetAt: null, needsConfirm: false, providerHint: "gemini" };
  }
  return null;
};

// GitHub Copilot CLI: "Sorry, you've hit a rate limit ... Please try again in
// 2 hours." Optional "N hours M minutes" form observed in the wild.
const copilotDetector: RateLimitDetector = (text, now) => {
  const wait = text.match(/try again in\s+(\d+)\s*hours?(?:\s+(\d+)\s*minutes?)?/i);
  if (wait) {
    const hours = Number(wait[1]) || 0;
    const minutes = wait[2] ? Number(wait[2]) || 0 : 0;
    return {
      resetAt: new Date(now.getTime() + (hours * 60 + minutes) * 60_000),
      needsConfirm: false,
      providerHint: "copilot",
    };
  }
  if (/Sorry,?\s+you['’]ve hit a rate limit|exceeded your Copilot token usage|user_weekly_rate_limited/i.test(text)) {
    return { resetAt: null, needsConfirm: false, providerHint: "copilot" };
  }
  return null;
};

// Catch-all for unfamiliar agents — but anchored only on tight error-shape
// patterns. Loose mentions like "the runner was rate-limited", "// rate-limit
// handling", or "test rate-limit retry cap" appear constantly in source code,
// test output, and agent narration of rate-limit-related work, and a false
// positive locks up the worker via task.rateLimitedUntil (which then makes
// onAgentIdle consume idle events and the judge never runs).
//
// Required signal shapes:
//   - HTTP/status framing: "HTTP 429", "status 429", "status_code = 429".
//   - Recognized JSON error codes: "rate_limit_exceeded", "too_many_requests".
//
// If a future provider surfaces rate limits in a different shape that these
// don't catch, add a dedicated detector for it (like the four above) rather
// than loosening this one.
const genericFallbackDetector: RateLimitDetector = (text, _now) => {
  const isHttpStatus = /\b(?:HTTP\s+429|status(?:[\s_]code)?\s*[:=]?\s*429)\b/i.test(text);
  const isJsonError = /"(?:rate_limit_exceeded|too_many_requests)"/i.test(text);
  if (!isHttpStatus && !isJsonError) return null;
  return { resetAt: null, needsConfirm: false, providerHint: "generic" };
};

const RATE_LIMIT_DETECTORS: RateLimitDetector[] = [
  claudeCodePromptDetector,
  codexDetector,
  geminiDetector,
  copilotDetector,
  genericFallbackDetector,
];

/**
 * Run all detectors in order; first match wins. Returns null if no detector
 * recognised a rate-limit signal in `text`.
 */
export function detectRateLimit(text: string, now: Date = new Date()): RateLimitMatch | null {
  for (const detector of RATE_LIMIT_DETECTORS) {
    const match = detector(text, now);
    if (match) return match;
  }
  return null;
}

// When hooks are active, bell/silence detection is suppressed. If no hook
// arrives and the terminal is silent for this long, raise an alert anyway.
export const HOOK_FALLBACK_SILENCE_MS = 120_000; // 2 minutes
export const ATTENTION_MIN_DISPLAY_MS = 3_000;
export const ATTENTION_VISIBILITY_GRACE_MS = 5_000;

// Plan § 3.2.3: end-of-line anchored only. Dropped /\bapprove\b/i and
// /\bdo you want to\b/i — they match anywhere in a line and fire on random
// log output / docs / commit messages.
export const WAITING_PATTERNS = [
  /\bwaiting for input\s*$/i,
  /\bneeds your input\s*$/i,
  /\brequires your input\s*$/i,
  /\bpermission (?:required|needed)\??\s*$/i,
  /\bapproval required\??\s*$/i,
  /\bpress (?:enter|any key)(?: to continue)?\s*$/i,
  /\bcontinue\?\s*$/i,
  /\b(?:select|choose) an option\s*$/i,
  /\[[yYnN/]+\]\s*\??\s*$/, // [y/N], [Y/n], [y/n] — only at end of line, no spaces inside
  /\?\s*\((?:yes\/no|y\/n)\)\s*$/i,
];

// Unambiguous shell prompts only — excludes ›/❯/➜, which agent TUI status
// lines also emit. Used to demote a session's sticky agentLike flag when the
// agent exits back to its host shell (OSC 133;D + one of these = the shell
// owns the terminal again).
export const SHELL_PROMPT_PATTERNS_STRICT = [
  /^PS [^\n>]{0,200}>\s*$/,
  /^[A-Za-z]:[^\n]{0,180}>\s*$/,
  /^(?:\([^)\n]{1,80}\)\s*)?[^$\n]{1,180}[$#]\s*$/,
];

export const PROMPT_PATTERNS_SAFE = [...SHELL_PROMPT_PATTERNS_STRICT, /^(?:\([^)\n]{1,80}\)\s*)?.{0,180}[›❯➜]\s*$/];

// Plan § 3.2.3: drop single-char catcher (`/^\s*>\s*$/` matched any grep /
// markdown line with just `>`). Require trailing space or full box closure.
export const AGENT_IDLE_PATTERNS = [
  /^> $/, // Claude Code idle prompt with trailing space
  /^❯ $/,
  /^➜ $/,
  /^› $/,
  /^╭─ .+ ─╮$/, // full Claude Code boxed prompt (opening + content + closing)
  ...PROMPT_PATTERNS_SAFE, // agent that exited back to shell
];

// Maximum length for idle / prompt pattern matching. Real prompts are short;
// long lines are output text that happened to match loosely.
export const MAX_PATTERN_LINE_LENGTH = 80;

// --- Helpers ---

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function findWorkspace(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: { workspaces: Array<any> },
  workspaceId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  return state.workspaces.find((workspace) => workspace.id === workspaceId) || null;
}

/**
 * Single choke point for "the user actually worked in this workspace" —
 * stamps `lastWorkedAt` on the target workspace inside a store-mutation draft.
 *
 * The caller list is a CLOSED, positive allowlist (V2 plan, "Co timestamp
 * posouvá"). Only these qualify, and only once the action has succeeded:
 *
 *   - viewer-originated meaningful terminal input (runtime's
 *     `stampWorkspaceWorkedByTyping`, which throttles the
 *     persist);
 *   - creating a workspace, a worktree, a review/quickfix workspace or a task
 *     workspace;
 *   - task create / start / resume / reset, a user edit of the brief, and an
 *     answer to input the task asked for;
 *   - successful workspace-scoped mutations from the built-in Git/review UI:
 *     stage/unstage, commit, push/pull, checkout/branch, merge/rebase/stash,
 *     and sending a review action or comment.
 *
 * Everything else must NOT call this — activating a workspace or session,
 * switching a tab, focusing a grid cell, opening a launch panel, organisational
 * sidebar changes, passive terminal focus/mouse sequences, PTY output,
 * agent-internal writes, polling, hooks, running/progress/completion signals,
 * attention alerts, and background refreshes. Those made the sidebar's recent
 * view track "what I opened" (and what an agent did in the background) rather
 * than "where I worked", which is exactly what this field exists to fix.
 *
 * Replaces `markWorkspaceUsed` / `lastUsedAt`.
 */
export function markWorkspaceWorked(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: { workspaces: Array<any> },
  workspaceId: string,
  atIso: string = new Date().toISOString(),
): void {
  const workspace = findWorkspace(state, workspaceId);
  if (workspace) workspace.lastWorkedAt = atIso;
}

/** A workspace editor or a reopened review can carry an older copy of these runtime-owned dates. */
export function preserveWorkspaceTimestamps(target: WorkspaceState, stored?: WorkspaceState): void {
  if (stored?.lastWorkedAt) target.lastWorkedAt = stored.lastWorkedAt;
  else delete target.lastWorkedAt;
  if (stored?.lastAgentFinishedAt) target.lastAgentFinishedAt = stored.lastAgentFinishedAt;
  else delete target.lastAgentFinishedAt;
}

export function createAttentionContext(): {
  visibleSessionIds: Set<string>;
  recentlyVisibleUntil: Map<string, number>;
  visibleByViewer: Map<string, Set<string>>;
  focusedByViewer: Map<string, Set<string>>;
} {
  return {
    // Effective visible set — the UNION of every viewer's currently-visible
    // sessions. Derived from visibleByViewer; never written directly.
    visibleSessionIds: new Set(),
    recentlyVisibleUntil: new Map(),
    // Per-viewer visible sets keyed by windowId (desktop slot) or remote viewer
    // id. Each viewer (desktop window, mobile/web client) reports only the
    // sessions IT can see; the union is what counts as visible. Without this,
    // a single global set let any two concurrent viewers clobber each other's
    // selection — e.g. a mobile client on a non-terminal Azure "Review" tab
    // reporting [] wiped the desktop's visible terminal, and the two flip-flopped.
    visibleByViewer: new Map(),
    // Visible is not the same as attended: a selected tab in a blurred
    // desktop window still needs to record incoming questions.
    focusedByViewer: new Map(),
  };
}

export function stripAnsi(value: unknown): string {
  return String(value || "").replaceAll(ANSI_ESCAPE_RE, "");
}

export function lastNonEmptyLine(value: unknown): string {
  const lines = String(value || "")
    .replaceAll("\r", "\n")
    .split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim()) {
      // Preserve trailing spaces — Claude Code idle prompt is exactly "> "
      // (greater-than + space). Trimming here hid the space and broke
      // the tight AGENT_IDLE_PATTERNS that require it.
      return lines[index];
    }
  }
  return "";
}

export function matchesPrompt(line: string): boolean {
  if (!line) return false;
  // Long lines are not prompts — they're output text that happens to match.
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  return PROMPT_PATTERNS_SAFE.some((pattern) => pattern.test(line));
}

export function matchesShellPromptStrict(line: string): boolean {
  if (!line) return false;
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  return SHELL_PROMPT_PATTERNS_STRICT.some((pattern) => pattern.test(line));
}

// Plan § 3.2.3: empty line is NOT idle by default. Previous behavior fired
// false positives whenever lastOutputLine failed to capture a non-empty line.
//
// IMPORTANT: we do NOT trim trailing whitespace here — a genuine idle prompt
// is exactly `"> "` (greater-than + space). Trimming it away would match
// lines that just happen to end with `>`, which is the loose behavior the
// tightened patterns were designed to prevent.
export function matchesAgentIdle(line: string): boolean {
  if (!line) return false;
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  return AGENT_IDLE_PATTERNS.some((pattern) => pattern.test(line));
}

export function matchesWaitingPattern(line: string): boolean {
  if (!line) return false;
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  return WAITING_PATTERNS.some((pattern) => pattern.test(line));
}

// Interactive shell prompts that mean a coding-agent CLI has EXITED back to its
// parent shell (forced auto-update, crash, or a stray `exit`) mid-task. The
// task runner launches the agent by typing its command into a shell, so when
// the agent dies the shell prompt reappears in the SAME PTY — there is no
// process exit to observe (terminal:exit only fires if the shell itself dies).
// Detecting that prompt is the only signal the runner gets, so it can restart
// the agent and re-inject the last instruction.
//
// Deliberately TIGHTER than PROMPT_PATTERNS_SAFE: these must never match an
// agent's OWN idle prompt (Claude's "> " / boxed "╭─ … ─╮", or the bare
// "❯ " / "➜ " / "› " some TUIs draw). We therefore only accept shapes that
// carry a real shell body (a PS/drive path, or user@host before $/#) and we
// omit the ›❯➜ shape entirely because it overlaps with agent prompts. The
// cost is that oh-my-zsh/powerline prompts ending in ❯ aren't auto-detected —
// the manual "Resend" buttons cover that fallback.
const SHELL_DROPOUT_PATTERNS = [
  /^PS [^\n>]{1,200}>\s*$/, // PowerShell: "PS C:\path>"
  /^[A-Za-z]:\\[^\n]{0,200}>\s*$/, // cmd / drive path: "C:\path>"
  /^(?:\([^)\n]{1,80}\)\s*)?[^$#\n]{2,180}[$#]\s*$/, // bash/zsh: "user@host:~$ " / root "#"
];

// Longer than MAX_PATTERN_LINE_LENGTH (80) on purpose — a real cwd-bearing
// shell prompt (deep PowerShell path) easily exceeds 80 chars.
const MAX_SHELL_PROMPT_LENGTH = 240;

export function looksLikeShellPrompt(line: string): boolean {
  if (!line) return false;
  if (line.length > MAX_SHELL_PROMPT_LENGTH) return false;
  return SHELL_DROPOUT_PATTERNS.some((pattern) => pattern.test(line));
}

/** Hook fields shared by a permission prompt and the result of the corresponding tool. */
export interface PermissionIdentity {
  codex?: boolean;
  claudeSessionId: string;
  promptId: string;
  agentId: string;
  toolName: string;
  fingerprint: string;
}

/**
 * One in-flight Claude Code permission request, remembered on the session
 * signal. `requestId` is our own UUID: the `PermissionRequest` hook input
 * carries no `tool_use_id`, so there is nothing from Claude to correlate on.
 */
export interface PendingPermission extends PermissionIdentity {
  /** `Tool: argument` — what the alert says. */
  summary: string;
  /** The argument alone, without the `Tool: ` prefix. */
  detail: string;
  requestId: string;
  /**
   * Identity of the hook DELIVERY that parked this summary — the uuid
   * `notify.mjs` mints once per hook process and sends with both phases.
   *
   * Emphatically NOT `session_id|prompt_id`: `prompt_id` names the user
   * prompt being processed, so every tool of one turn shares it, and a key
   * built from it merges requests that have nothing to do with each other.
   */
  requestKey: string;
  at: number;
}

/**
 * How many un-consumed permission summaries one session may hold.
 *
 * Concurrent permission requests are possible, and a single slot meant the
 * newest one silently overwrote the previous — so the alert for request A
 * could describe request B. A short queue keeps them distinct; the bound stops
 * a session that never resolves its prompts from growing without limit.
 */
export const MAX_PENDING_PERMISSIONS = 8;

/** How long a parked PermissionRequest summary stays usable. Claude's own
 *  permission_prompt debounce is ~6 s; anything older than this is a stale
 *  request the user (or another hook) already dealt with. */
export const PENDING_PERMISSION_TTL_MS = 10 * 60_000;

export function createSessionSignal(sessionId: string): {
  sessionId: string;
  busy: boolean;
  waitingRaised: boolean;
  agentLike: boolean;
  hasUserInput: boolean;
  outputBursts: number;
  promptTimer: ReturnType<typeof setTimeout> | null;
  lastOutputAt: number;
  lastOutputLine: string;
  lastAlertAt: number;
  decisionSettled: boolean;
  permissionPrompt?: PermissionIdentity;
  hookSessionId?: string;
  hookTurnId?: string;
  interruptedTurn?: boolean;
  elicitation?: { id: string; agentId: string; url: boolean };
  subagentIds?: Set<string>;
  lastHookAlertAt: number;
  everAlerted: boolean;
  hookCapable: boolean;
  completionHookCapable: boolean;
  lastHookAt: number;
  lastHookType: string;
  lastPromptAt: number;
  lastUserInteractionAt: number;
  commandClass: string;
  currentCommand: string;
  inputBuffer: string;
  inputFilterState: TerminalInputFilterState;
  lastAnimationAt: number;
  programStatusStream?: import("./notifications/terminal-program-status.js").ProgramStatusStream;
  programStatus?: import("../shared/types/state.js").TerminalProgramStatus;
  agentTopic?: import("../shared/agent-topic.js").AgentTopic;
  activity: string;
  activityStartedAt: number;
  lastExitCode: number | null;
  lastCommandFinishedAt: number;
  activeSubagents: number;
  turnActive: boolean;
  pendingAgentFinish: boolean;
  pendingPermissions: PendingPermission[];
} {
  return {
    sessionId,
    busy: false,
    waitingRaised: false,
    agentLike: false,
    hasUserInput: false,
    outputBursts: 0,
    promptTimer: null,
    lastOutputAt: 0,
    lastOutputLine: "",
    lastAlertAt: Date.now(),
    decisionSettled: false,
    lastHookAlertAt: 0,
    // True once a user-facing alert has actually been raised for this
    // session. Distinct from `lastAlertAt` (which starts at signal creation
    // time to seed the initial-warmup cooldown). Used by the repeat-idle
    // suppression in dispatcher to tell "first alert ever" apart from
    // "second alert without anything new happening".
    everAlerted: false,
    // Hook-first pipeline tracking (Phase 0 § 3.2.d).
    // hookCapable is set on any hook event; completionHookCapable is set only
    // once a user-facing completion/waiting hook arrives. UserPromptSubmit
    // alone must not disable fallback because it does not prove Stop works.
    hookCapable: false,
    completionHookCapable: false,
    lastHookAt: 0,
    lastHookType: "", // e.g. "Notification:idle_prompt", "Stop"
    lastPromptAt: 0, // UserPromptSubmit timestamp
    // Plan Phase 1 § 4.7 / Phase 2 § 3.2.5:
    // Updated on any user input / when session becomes visible + focused.
    // T3 (heuristic) alerts suppressed while within userInteractionGraceMs.
    lastUserInteractionAt: 0,
    // Phase 2 § 3.2.4: detected command class for current invocation.
    // null / "" until classified; reset by OSC 133;C or by shell prompt match.
    commandClass: "",
    // Name of the currently-running command (best-effort, for diagnostics).
    currentCommand: "",
    // Keystroke accumulator for command classification on Enter.
    inputBuffer: "",
    inputFilterState: createTerminalInputFilterState(),
    // Phase 3 § 3.2.2: timestamp of last cursor-movement / spinner / progress
    // animation in PTY output. T3 alerts suppress if this was recent — the
    // program is still redrawing, not idle.
    lastAnimationAt: 0,
    // Tab-status chip state — purely UI, independent of busy/alert logic.
    // "idle"    — at prompt, nothing executing (no chip shown)
    // "running" — command executing (shell OSC 133;C → ;D, or agent UserPromptSubmit → Stop)
    // "done"    — recently finished; lastExitCode drives tone; fades to "idle" after ~3 s
    activity: "idle",
    // Epoch ms the CURRENT "running" stretch began; 0 whenever the session is
    // not running. Deliberately NOT derived from lastOutputAt/lastPromptAt &c —
    // those keep advancing while the agent works, so an elapsed computed from
    // them would read seconds for a six-hour run. Only the two controlled
    // paths in runtime-terminal-events.ts (setSessionActivity / scheduleActivityFade) write it.
    activityStartedAt: 0,
    lastExitCode: null,
    lastCommandFinishedAt: 0,
    // Number of agent subagents (Claude "Agent"/"Task" tool) currently running,
    // counted up on PreToolUse(Agent) and down on SubagentStop. Keeps the chip
    // "running" while BACKGROUND agents keep working after the turn's Stop.
    activeSubagents: 0,
    // Whether the agent is mid-turn (UserPromptSubmit seen, Stop not yet). Lets
    // a subagent finishing mid-turn avoid flashing a premature "done".
    turnActive: false,
    // A successful main turn waiting for its last background agent to finish.
    pendingAgentFinish: false,
    // Summaries of Claude Code `PermissionRequest`s seen on this session,
    // parked here so the `Notification:permission_prompt` that follows ~6 s
    // later can say WHAT is being approved. Matched back by Claude's own
    // `session_id`, so a concurrent request cannot lend its text to an
    // unrelated question. Cleared on UserPromptSubmit / Stop and treated as
    // expired after PENDING_PERMISSION_TTL_MS.
    pendingPermissions: [],
  };
}

// --- Terminal environment detection ---

function parseWindowsBuildNumber(release: string): number | null {
  const normalized = String(release || "").trim();
  if (!normalized) {
    return null;
  }
  const parts = normalized.split(".");
  const buildNumber = Number.parseInt(parts[parts.length - 1], 10);
  return Number.isInteger(buildNumber) ? buildNumber : null;
}

export function detectTerminalEnvironment({
  platform = process.platform,
  release = os.release(),
}: { platform?: string; release?: string } = {}): {
  platform: string;
  windowsPty?: { backend: string; buildNumber: number };
} {
  const environment: { platform: string } = { platform };
  if (platform !== "win32") {
    return environment;
  }
  const buildNumber = parseWindowsBuildNumber(release);
  if (!Number.isInteger(buildNumber)) {
    return environment;
  }
  return {
    ...environment,
    windowsPty: {
      backend: (buildNumber as number) >= 18309 ? "conpty" : "winpty",
      buildNumber: buildNumber as number,
    },
  };
}

// --- Native attention (taskbar badge / title count) ---

/**
 * Per-profile attention summary used by updateNativeAttention (main.ts) to
 * badge/flash desktop windows. Keyed by PROFILE, not by window slot: every
 * window currently showing `profileId` — there may be several — gets the
 * same count. Pure so multi-window routing is unit-testable.
 */
export function summarizeAttentionForProfile(
  payload: {
    appState?: { workspaces?: Array<{ id: string; profileId?: string }> };
    attention?: { byWorkspace?: Record<string, { alerts?: Array<{ kind?: string; tier?: number; detail?: string }> }> };
  },
  profileId: string,
  inboxCount?: number,
): { count: number; waitingCount: number } {
  const workspaces = payload?.appState?.workspaces || [];
  const byWorkspace = payload?.attention?.byWorkspace || {};
  const profileWsIds = new Set(workspaces.filter((ws) => (ws.profileId || "default") === profileId).map((ws) => ws.id));
  let waitingCount = 0;
  for (const [wsId, bucket] of Object.entries(byWorkspace)) {
    if (!profileWsIds.has(wsId)) continue;
    const alerts = bucket?.alerts || [];
    waitingCount += alerts.filter((a) => isInputBlockingKind(a.kind) && !isPassiveTerminalWait(a)).length;
  }
  // Open renderers also know about review decisions and snoozed reminders. With
  // no renderer for this profile, the backend can still identify blocked terminals.
  const count = inboxCount ?? waitingCount;
  return { count, waitingCount: Math.min(waitingCount, count) };
}

// --- perf-deletion round 2 helpers -------------------------------------------

export interface HandleReleaseResult {
  released: boolean;
  /** "enoent" when the path was already gone (nothing to wait for). */
  reason?: "enoent";
}

/**
 * Windows handle-release probe (Krok 1). Repeatedly attempts
 * `renameImpl(diskPath, diskPath)` — a cheap OS-level lock probe that fails with
 * EBUSY/EPERM/EACCES while any file handle inside the directory is still open
 * and succeeds once they are all released.
 *
 * Bug fix vs the old inline loop: a NEEXISTING directory makes `rename` throw
 * `ENOENT`, which the old catch treated like EBUSY and span the full 5s before
 * giving up. Here ENOENT short-circuits to `{ released: true, reason: "enoent" }`
 * — there is nothing to wait for; `rmPath` / `fs.rm({ force: true })` will no-op.
 *
 * Platform-neutral and fully dependency-injected (rename / sleep / clock) so it
 * unit-tests deterministically on any OS. The win32-only guard stays at the call
 * site — POSIX can unlink directories with open handles, so no probe is needed.
 */
export async function waitForHandleRelease(
  diskPath: string,
  {
    renameImpl,
    timeoutMs = 5000,
    intervalMs = 150,
    sleepImpl = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  }: {
    renameImpl: (from: string, to: string) => Promise<unknown>;
    timeoutMs?: number;
    intervalMs?: number;
    sleepImpl?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<HandleReleaseResult> {
  const start = now();
  for (;;) {
    try {
      await renameImpl(diskPath, diskPath);
      return { released: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return { released: true, reason: "enoent" };
      if (now() - start >= timeoutMs) return { released: false };
      await sleepImpl(intervalMs);
    }
  }
}

/**
 * Leading-edge rate-limit decision (Krok 3). Given the current clock, the last
 * time an action actually ran, and a minimum interval, decide whether to run it
 * now or defer it. Pure so the throttle is unit-testable without timers.
 *
 * - `elapsed >= minIntervalMs` → run immediately (leading edge: a human typing a
 *   command after a quiet period never waits).
 * - otherwise → defer by the remaining time so the LAST state is always
 *   eventually refreshed, while an agent OSC storm is squashed to ≤1 run /
 *   interval.
 */
export function shouldRefreshNow(
  now: number,
  lastAt: number,
  minIntervalMs: number,
): { refresh: boolean; deferMs: number } {
  const elapsed = now - lastAt;
  if (elapsed >= minIntervalMs) return { refresh: true, deferMs: 0 };
  return { refresh: false, deferMs: minIntervalMs - elapsed };
}

/**
 * Per-key interval gate (Krok 7). Returns `allow: true` at most once per
 * `intervalMs` per key; suppressed calls in between are counted and reported
 * with the next allowed call so a log line can say "(N similar suppressed)".
 * Used to throttle the per-PTY-chunk bell/trace log lines that flooded the dev
 * log (17.5k lines/day).
 */
export function createIntervalGate(intervalMs = 10_000, now: () => number = () => Date.now()) {
  const lastAt = new Map<string, number>();
  const suppressed = new Map<string, number>();
  return {
    allow(key: string): { allow: boolean; suppressed: number } {
      const t = now();
      const prev = lastAt.get(key);
      if (prev === undefined || t - prev >= intervalMs) {
        const skipped = suppressed.get(key) ?? 0;
        suppressed.set(key, 0);
        lastAt.set(key, t);
        return { allow: true, suppressed: skipped };
      }
      suppressed.set(key, (suppressed.get(key) ?? 0) + 1);
      return { allow: false, suppressed: 0 };
    },
  };
}

/**
 * What an already-accepted background run hands a quick-fix create handler so
 * it need not look the caller up again: the profile and the Jira work item
 * were authorized when the run was accepted, and the caller's window or
 * session may be gone by the time it executes.
 */
export interface AcceptedQuickFixContext {
  profileId: string;
  workItem?: NonNullable<WorkspaceState["workItems"]>[number];
  development?: {
    assertCurrent: () => void;
    prepareWorkspace: (_workspace: WorkspaceState) => void;
  };
}

/** Only this read or checkout sees the connection. The polling snapshot still follows the desktop window slots. */
export function scopedDevelopmentConnection(
  getState: () => AppState,
  provider: "github" | "gitlab",
  connectionId: string,
  profileId: string,
) {
  function resolve() {
    const state = getState();
    const { github, gitlab } = state.settings.integrations;
    // eslint-disable-next-line security/detect-object-injection -- the key is one of the two typed providers
    const settings = { github, gitlab }[provider];
    const connection = settings.connections.find(
      (item) => item.id === connectionId && (item.profileId || "default") === profileId,
    );
    if (
      !settings.enabled ||
      !connection ||
      connection.enabled === false ||
      !state.profiles.some(({ id }) => id === profileId)
    ) {
      throw new Error("The connection is not available in this profile.");
    }
    return {
      ...connection,
      reviewRoot: "reviewRoot" in connection ? connection.reviewRoot || settings.reviewRoot : settings.reviewRoot,
    };
  }
  const key = JSON.stringify(resolve());
  return () => {
    const current = resolve();
    if (JSON.stringify(current) !== key) throw new Error("The connection changed while preparing development.");
    return current;
  };
}
