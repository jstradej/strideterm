import { Schedule } from "effect";
import { reviewProviderInfo, type ReviewProviderId } from "../shared/review-providers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TelegramConnectionConfig {
  id: string;
  label: string;
  botTokenRef: string;
  chatId: string;
  enabled: boolean;
  /** Defaults to true for configurations written before per-connection filtering existed. */
  notificationsEnabled?: boolean;
  pollSeconds: number;
  /**
   * Profile binding.
   *  - Empty / undefined → **global**: this connection receives alerts from
   *    every profile (the common single-bot scenario). Window-scoped commands
   *    issued from this chat fall through to per-command profile selection.
   *  - Explicit profile id (e.g. "default", "profile-abc") → strict isolation:
   *    only alerts whose workspace lives in that profile are delivered, and
   *    window-scoped commands target that profile.
   *
   * Note: prior to 2.2.15 an empty string silently mapped to "default" inside
   * forwardAlert(). The mapping is now inverted (empty = global) so the user
   * with a single bot is served well by default. See release notes.
   */
  profileId?: string;
  forwardKinds: string[];
}

export interface TelegramAlertContext {
  /** Unique strIDEterm alert/notification ID */
  alertId: string;
  /** Workspace the alert belongs to */
  workspaceId: string;
  /** Panel within the workspace */
  panelId: string;
  /** Kind: "completed" | "waiting" | "review" | "error" | "info" | ... */
  kind: string;
  /** PR key if this is a pull / merge request notification */
  prKey?: string;
  /** Review provider id (`ReviewProviderId`) */
  provider?: string;
  /** Connection ID for PR reviews */
  connectionId?: string;
  /** Workspace name for display */
  workspaceName?: string;
  /** Panel title for display */
  panelTitle?: string;
  /** Alert title (used for auto-review to populate the task description) */
  title?: string;
  /** Profile id that owns the workspace this alert came from. Stored so a
   * later callback (e.g. auto-review button) can route the resulting command
   * to the correct desktop window even when a global bot receives alerts
   * from multiple profiles. */
  profileId?: string;
}

export interface TelegramAlertPayload {
  alertId?: string;
  workspaceId: string;
  panelId: string;
  workspaceName?: string;
  panelTitle?: string;
  kind: string;
  urgency?: string;
  title: string;
  detail?: string;
  /**
   * Human-readable context line rendered under the title. Carries what the
   * agent is actually asking about for `question` alerts ("Bash: chmod +x
   * deploy.sh") and what was approved for `auto_approved` ones. Clipped to
   * ALERT_MESSAGE_MAX_CHARS before it reaches the chat.
   */
  message?: string;
  /** For PR-related alerts */
  prKey?: string;
  provider?: string;
  connectionId?: string;
  /** The profile that owns the workspace firing the alert. Used for two
   * things:
   *  1. Per-profile connection filtering — connections bound to a specific
   *     profile only receive matching alerts. Global connections (no
   *     profileId) receive every alert regardless of this field.
   *  2. Routing follow-up commands (auto-review, open PR review, start
   *     task) back to the desktop window that owns the originating profile,
   *     spawning a new window for that profile when none is open. */
  workspaceProfileId?: string;
  /** Display name of the owning profile. Shown verbatim in the alert text
   * so the user can see at a glance which profile the notification came
   * from — important when one bot receives alerts from every profile. */
  workspaceProfileName?: string;
}

export interface TelegramCommandEvent {
  type:
    | "start-task"
    | "start-existing-task"
    | "pause-task"
    | "resume-task"
    | "stop-task"
    | "reset-task"
    | "update-task-description"
    | "send-task-file"
    | "screenshot-current"
    | "screenshot-workspace"
    | "open-pr-review"
    | "confirm"
    | "dismiss"
    | "custom-message";
  workspaceId: string;
  panelId: string;
  prKey?: string;
  provider?: string;
  connectionId?: string;
  taskDescription?: string;
  alertId?: string;
  /** Chat that triggered this command — runtime uses it for follow-up messages. */
  chatId?: string;
  /** For update-task-description: action to chain after the description is saved. */
  followUp?: "none" | "resume" | "start";
  /** For start-task: create a git worktree for the task (default false). */
  useWorktree?: boolean;
  /** For start-task with useWorktree: branch name for the new worktree. */
  worktreeBranch?: string;
  /** For start-task: explicit cwd override (used when picking an existing worktree). */
  targetCwd?: string;
  /** For send-task-file: relative path inside the task workspace's cwd. */
  filePath?: string;
  /** For send-task-file: how to deliver the file. `auto` picks photo/code-block/document
   *  by extension+size; `document` always uploads as a Telegram document attachment. */
  fileMode?: "auto" | "document";
  /** For screenshot-current / screenshot-workspace: target windowId (undefined = primary). */
  windowId?: string;
  /** User-selected profile for window-scoped actions (screenshot, open-pr-review).
   *  Runtime resolves this to a windowId via state.windowSlots — same scope unit
   *  the rest of the runtime (IPC, remote-server) already uses. */
  profileId?: string;
}

// Minimal Telegram API types
export interface TgMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
  reply_to_message?: { message_id: number };
  from?: { id: number; username?: string; first_name?: string };
}

export interface TgCallbackQuery {
  id: string;
  from: { id: number };
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface TgSendMessageResult {
  ok: boolean;
  result?: { message_id: number };
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export interface TgGetUpdatesResult {
  ok: boolean;
  result?: TgUpdate[];
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

/** Telegram has no icon font: one emoji per provider, exhaustive over the registry. */
export const TELEGRAM_PROVIDER_EMOJI: Record<ReviewProviderId, string> = {
  "azure-devops": "🔷",
  github: "🐙",
  gitlab: "🦊",
  gitea: "🍵",
};

/** Label from the registry; an unknown provider id is shown as-is, never as Azure. */
export function telegramProviderLabel(provider: string): string {
  return reviewProviderInfo(provider)?.label ?? provider;
}

export function telegramProviderIcon(provider: string): string {
  const info = reviewProviderInfo(provider);
  return info ? TELEGRAM_PROVIDER_EMOJI[info.id] : "🔀";
}

/** Minimal PR info the manager needs for /prs and auto-review */
export interface TelegramPrInfo {
  prKey: string;
  provider: ReviewProviderId;
  connectionId: string;
  /** Profile that owns the provider connection / PR summary. */
  profileId: string;
  /** ID of the workspace used when forwarding this PR alert */
  workspaceId: string;
  title: string;
  hasAttention: boolean;
  attentionReason?: string;
  checksFailedCount?: number;
  checksPendingCount?: number;
  webUrl?: string;
}

/** Tunnel/remote-access info the manager needs for the /tunnel command */
export interface TelegramTunnelInfo {
  /** Whether LAN remote access is enabled in settings */
  remoteEnabled: boolean;
  /** LAN URLs (one per network interface when host=0.0.0.0). */
  lanUrls: string[];
  /** Cloudflare quick tunnel public URL when connected; empty otherwise. */
  cloudflareUrl: string;
  /** Mint a one-use URL ticket scoped to the exact URL origin and profile. */
  createBrowserTicket: (profileId: string, origin: string, chatId?: string) => string;
  /** Cloudflare tunnel status: idle | connecting | connected | degraded */
  cloudflareStatus: string;
  /** Configured tunnel mode (e.g. "off" | "cloudflare" | "lan-only") */
  tunnelMode: string;
  /** Whether Telegram may (re)start the Cloudflare tunnel. The runtime sets
   * this only when remote access is enabled AND a tunnel was previously
   * started from the desktop (autoTunnel) — a chat can re-establish a dropped
   * tunnel but never create brand-new public exposure. */
  canReconnect?: boolean;
}

/** Minimal workspace info the manager needs for status/task commands */
export interface TelegramWorkspaceInfo {
  id: string;
  name: string;
  cwd: string;
  kind: string;
  /** Active profile owner. Used to scope /task to current profile. */
  profileId?: string;
  /** Free-form notes — used to detect "Worktree of ..." children. */
  notes?: string;
  /** Set when this workspace is a child (review/quickfix/task/worktree subtree). Empty for top-level workspaces. */
  parentWorkspaceId?: string;
  panels: Array<{ id: string; title: string }>;
  task?: { state: string; description: string } | null;
  /** Whether the user has flagged this workspace as a favourite. Telegram
   * listings surface starred entries first. */
  starred?: boolean;
}

export interface TelegramProfileInfo {
  id: string;
  name: string;
  color?: string;
}

/**
 * Sort helper used by every Telegram listing of workspaces or worktrees:
 * starred entries first (★), then alphabetical by name. Mutates a copy and
 * returns it.
 */
export function sortWorkspacesStarredFirst<T extends { starred?: boolean; name?: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (!!a.starred !== !!b.starred) return a.starred ? -1 : 1;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
}

// State machine for pending user input
export interface PendingRequest {
  type:
    | "task-description"
    | "confirm-action"
    | "workspace-selection"
    | "task-edit-description"
    | "worktree-mode-selection"
    | "worktree-branch-input"
    | "worktree-existing-pick"
    | "file-path-input"
    | "file-mode-selection"
    | "profile-selection"
    | "screenshot-mode-selection"
    | "screenshot-window-pick"
    | "screenshot-workspace-pick"
    | "pr-selection";
  workspaceId: string;
  panelId: string;
  alertId?: string;
  createdAt: number;
  /** For confirm-action: the command to emit on confirm */
  pendingCmd?: TelegramCommandEvent;
  /** For workspace-selection: ordered list of choices shown to the user */
  workspaceChoices?: TelegramWorkspaceInfo[];
  /** For screenshot-window-pick: ordered list of same-profile windows shown to the user */
  windowChoices?: { windowId: string; label: string; lastFocusedAt?: number }[];
  /** For screenshot-mode-selection / screenshot-workspace-pick: profile the
   *  user chose at the start of the flow. Carries through to emit time so the
   *  `ss:c` (current-workspace) button knows which window to capture. */
  activeProfileId?: string;
  /** For task-edit-description: what to do after saving the new description */
  followUp?: "none" | "resume" | "start";
  /** For worktree-* steps: accumulating task creation parameters */
  draftTask?: {
    parentWorkspaceId: string;
    parentName: string;
    parentCwd: string;
    useWorktree: boolean;
    worktreeBranch?: string;
    /** When picking an existing worktree, this overrides parentCwd as the task root. */
    targetCwd?: string;
  };
  /** For worktree-existing-pick: list of existing worktree children to choose from */
  worktreeChoices?: TelegramWorkspaceInfo[];
  /** For file-mode-selection: relative path the user typed, awaiting delivery-mode choice */
  pendingFilePath?: string;
  /** For pr-selection: ordered list of PR choices shown to the user */
  prChoices?: TelegramPrInfo[];
  /** For profile-selection: ordered list of profiles shown to the user */
  profileChoices?: TelegramProfileInfo[];
  /** Profile id inherited from the alert that started this request flow.
   * Preserved across the "press button → type description → confirm" round
   * trip so the eventual start-task command targets the correct profile/
   * window — without this the user has to be in the originating window's
   * profile when they confirm, which defeats the point of a global bot. */
  profileId?: string;
  /** Command to resume after choosing a profile for an unbound connection.
   * "bind" only pins the chosen profile for the chat (used by /profile). */
  profileCommand?: {
    type: "status" | "workspaces" | "task" | "screenshot" | "prs" | "tunnel" | "bind";
    screenshotArg?: string;
  };
}

/** How a command's target profile was determined — drives the one-time
 * "Acting on profile X" notice for the automatic sources. */
export type ProfileResolutionSource = "explicit" | "connection" | "pinned" | "only-profile" | "only-open-profile";

// ---------------------------------------------------------------------------
// TelegramManager
// ---------------------------------------------------------------------------

export const MAX_CONTEXT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// 7 days
export const MAX_CONTEXT_ENTRIES = 500;

export const PENDING_TIMEOUT_MS = 10 * 60 * 1000;

export const TASK_COMMAND_COOLDOWN_MS = 10_000;

// /task can fire at most every 10 s per chat
/**
 * Cap on the human context line of an alert (`TelegramAlertPayload.message`).
 * The source is a summarised shell command / file path, but a pathological one
 * (a 4 KB heredoc) must not turn a phone notification into a wall of text —
 * and a shorter line is also less likely to carry a secret the redactor's
 * patterns missed.
 */
export const ALERT_MESSAGE_MAX_CHARS = 200;

// Server long-poll timeout (seconds). HTTP abort lives at GETUPDATES_HTTP_TIMEOUT_MS,
// which MUST be larger than this value × 1000 so the server's own timeout fires
// first and returns an empty array.
export const GETUPDATES_LONG_POLL_SEC = 25;

export const GETUPDATES_HTTP_TIMEOUT_MS = 35_000;

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

// HTTP retry: 200 ms exponential, max 3 retries; skipped for auth/rate-limit/4xx errors.
export const telegramRetry = Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(3)]);

/** Collapse whitespace and clip to ALERT_MESSAGE_MAX_CHARS. */
export function truncateAlertMessage(message: string): string {
  const collapsed = String(message || "")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= ALERT_MESSAGE_MAX_CHARS) return collapsed;
  return collapsed.slice(0, ALERT_MESSAGE_MAX_CHARS - 1) + "…";
}

/**
 * Detect a deliberate AbortController.abort() result — either a native
 * AbortError or the Effect-wrapped message that bubbles up from fetch.
 * Used to suppress noisy warn-level logs when polling is restarted on
 * settings update / shutdown.
 */
export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyErr = err as any;
  if (anyErr?.name === "AbortError") return true;
  if (anyErr?.cause?.name === "AbortError") return true;
  const msg: string = String(anyErr?.message || "");
  return /this operation was aborted|aborterror/i.test(msg);
}

// Compact callback action codes (kept short to fit in Telegram's 64 B limit).
export type CallbackAction = "s" | "o" | "d" | "c" | "x" | "ar";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Escape special characters for Telegram MarkdownV2.
 * Ref: https://core.telegram.org/bots/api#markdownv2-style
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/[_*[\]()~`>#+=|{}.!\\-]/g, (char) => `\\${char}`);
}

/**
 * Escape content placed inside a Telegram MarkdownV2 inline code span
 * (backtick) or pre/code block. Per spec, only `\` and `` ` `` need escaping
 * inside code entities — all other characters are treated as literals, so
 * applying escapeMarkdown there would produce visible backslashes before
 * parentheses, dashes, dots, etc.
 */
export function escapeInlineCode(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
}

/**
 * Normalize a user-typed git branch name from a chat input. Mobile keyboards
 * autocapitalize the first letter, slip in trailing spaces, smart-quote
 * punctuation, and Czech / other-Latin users have diacritics they typed
 * without thinking — none of which git accepts. We:
 *
 *   - NFD-decompose then strip combining marks (`česká` → `ceska`, `větev`
 *     → `vetev`) so Latin diacritics survive in usable form instead of
 *     having their base letters stripped along with the accent
 *   - lowercase everything (git is case-sensitive but lowercase is the de
 *     facto convention; users typing on a phone almost never *want*
 *     `Feature/Auth-Fix`)
 *   - normalize whitespace around `/` BEFORE replacing whitespace with `-`
 *     so `feature  /  auth` becomes `feature/auth` not `feature-/-auth`
 *   - replace runs of whitespace with a single hyphen
 *   - drop any character still outside the branch-allowed alphabet (smart
 *     quotes, emojis, en-dashes — git rejects them outright)
 *   - collapse repeated `-` and `/` and trim leading/trailing separators
 *
 * Returns "" when nothing valid survives, so the caller can re-ask.
 */
export function normalizeBranchName(input: string): string {
  if (!input) return "";
  // NFD splits accented chars into base+combining-mark; the regex strips the
  // marks (Unicode category \p{M}), keeping the base letters intact. This is
  // the standard "strip diacritics" idiom in JS — no transliteration tables.
  let s = input.normalize("NFD").replace(/\p{M}/gu, "");
  s = s.trim().toLowerCase();
  // Normalize whitespace around slashes BEFORE turning whitespace into `-`,
  // otherwise `feature  /  auth` ends up as `feature-/-auth`.
  s = s.replace(/\s*\/\s*/g, "/");
  s = s.replace(/\s+/g, "-");
  // Strip anything still outside the branch-allowed alphabet (smart quotes,
  // emojis, en-dashes — git rejects them outright).
  s = s.replace(/[^a-z0-9._/-]/g, "");
  // Collapse runs of separators, including mixed `-/-` patterns left over
  // from earlier substitutions.
  s = s.replace(/-+/g, "-").replace(/\/+/g, "/");
  s = s.replace(/-+\/-+|-+\/|\/-+/g, "/");
  // Trim leading/trailing `-` `/` `.` (git rejects refs starting/ending with `.` or `/`)
  s = s.replace(/^[-/.]+|[-/.]+$/g, "");
  return s;
}
