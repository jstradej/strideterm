/// <reference types="node" />
/**
 * TelegramManager — forwards strIDEterm alerts to Telegram and processes
 * user replies to dispatch actions (start task, open PR review, etc.).
 *
 * Uses the Telegram Bot API (long-polling getUpdates — no public URL needed).
 *
 * Thread model: every forwarded notification is sent as a Telegram message.
 * User replies to that message using Telegram's native reply feature, or
 * presses an inline button. The manager maps messageId → AlertContext so it
 * can route replies to the correct workspace / PR.
 *
 * Security: the bot token is stored in the credential store (encrypted at
 * rest). The chat ID is validated on connection save so only the configured
 * chat can trigger actions.
 */

import { EventEmitter } from "node:events";
import type { CredentialStore } from "./shared/credential-store.js";
import { getLogger } from "./logger.js";
import type { TelegramAuditLogStore } from "./telegram-audit-log-store.js";
import {
  type TelegramConnectionConfig,
  type TelegramAlertContext,
  type TelegramAlertPayload,
  type TelegramCommandEvent,
  type TgMessage,
  type TgCallbackQuery,
  type TgSendMessageResult,
  type TelegramPrInfo,
  type TelegramTunnelInfo,
  type TelegramWorkspaceInfo,
  type TelegramProfileInfo,
  type PendingRequest,
  type ProfileResolutionSource,
  escapeMarkdown,
  escapeInlineCode,
} from "./telegram-manager-support.js";
import * as telegramApiClient from "./telegram-api-client.js";
import * as telegramAlerts from "./telegram-alerts.js";
import * as telegramPolling from "./telegram-polling.js";
import * as telegramCommands from "./telegram-commands.js";
import * as telegramCallbacks from "./telegram-callbacks.js";
export {
  type TelegramConnectionConfig,
  type TelegramAlertContext,
  type TelegramAlertPayload,
  telegramProviderLabel,
  telegramProviderIcon,
  type TelegramPrInfo,
  type TelegramTunnelInfo,
  type TelegramWorkspaceInfo,
  type TelegramProfileInfo,
  sortWorkspacesStarredFirst,
  escapeMarkdown,
  escapeInlineCode,
  normalizeBranchName,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

// ---------------------------------------------------------------------------
// TelegramManager
// ---------------------------------------------------------------------------

const MAX_FORWARDED_PR_KEYS = 1000;

export class TelegramManager extends EventEmitter {
  /** @internal */
  credentialStore: CredentialStore;
  /** @internal */
  auditLogStore: TelegramAuditLogStore | null;
  /** @internal */
  connections: TelegramConnectionConfig[] = [];
  /** @internal */
  pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** @internal */
  pollOffsets: Map<string, number> = new Map();
  /** @internal */
  running: boolean = false;
  /** @internal */
  currentPollAbort: AbortController | null = null;
  /** Consecutive poll failures per connection — used to back off when the
   * network is flaky so we don't hammer Telegram with `getUpdates` calls
   * that are about to fail anyway. Reset on the first successful poll. */
  /** @internal */
  consecutivePollFailures: Map<string, number> = new Map();

  /** Maps Telegram message_id → alert context, per connection */
  /** @internal */
  contextByMessageId: Map<number, { context: TelegramAlertContext; connectionId: string; at: number }> = new Map();

  /** Pending text input requests (awaiting user's next message in chat) */
  /** @internal */
  pendingRequests: Map<string, PendingRequest> = new Map(); // chatId → PendingRequest

  /** Bounded LRU of PR keys already forwarded so we don't double-notify */
  private forwardedPrKeys: Map<string, number> = new Map();

  /** Per-chat cooldown for /task (and similar destructive commands) */
  /** @internal */
  lastTaskCommandAt: Map<string, number> = new Map();

  /** Per-chat profile pin (chatId → profileId), set when the user answers the
   * profile picker or runs /profile. Lets follow-up commands skip the picker
   * on unbound (global) connections. In-memory by design: cleared on app
   * restart (the only-open-profile default below covers the common case
   * across restarts) and validated against the current profile list at use
   * time so a deleted profile can never be silently targeted. */
  /** @internal */
  pinnedProfileByChat: Map<string, string> = new Map();

  /** Last auto-resolved profile announced per chat ("Acting on profile X")
   * so the notice is sent once per change, not on every command. */
  /** @internal */
  announcedProfileByChat: Map<string, string> = new Map();

  /** Runtime-provided getter for current workspace list — used by /status and /task commands */
  /** @internal */
  getWorkspaces: (() => TelegramWorkspaceInfo[]) | null = null;
  /** @internal */
  getWindowSlots:
    (() => { id: string; profileId: string; activeWorkspaceId?: string; lastFocusedAt?: number }[]) | null = null;

  /** Runtime-provided getter for the active profile id — used by /task to filter candidates */
  private getActiveProfileId: (() => string) | null = null;
  private getProfiles: (() => TelegramProfileInfo[]) | null = null;

  /** Runtime-provided getter for current PR list — used by /prs command */
  /** @internal */
  getPrInfos: (() => TelegramPrInfo[]) | null = null;

  /** Runtime-provided getter for tunnel/remote-access info — used by /tunnel command */
  /** @internal */
  getTunnelInfo: (() => TelegramTunnelInfo) | null = null;

  /** Runtime-provided action that re-establishes the Cloudflare tunnel —
   * used by the /tunnel "Reconnect" button and `/tunnel reconnect`. */
  /** @internal */
  reconnectTunnel: (() => Promise<void>) | null = null;

  /** Guards against double-taps on the Reconnect button while a reconnect
   * is still in flight (cloudflared restart takes several seconds). */
  /** @internal */
  tunnelReconnectInFlight = false;

  constructor({
    credentialStore,
    auditLogStore = null,
  }: {
    credentialStore: CredentialStore;
    auditLogStore?: TelegramAuditLogStore | null;
  }) {
    super();
    this.credentialStore = credentialStore;
    this.auditLogStore = auditLogStore;
  }

  /** Called by the runtime during setup so TelegramManager can query workspace state */
  setWorkspacesGetter(fn: () => TelegramWorkspaceInfo[]): void {
    this.getWorkspaces = fn;
  }

  /** Called by the runtime so /task can scope candidates to the user's current profile. */
  setActiveProfileGetter(fn: () => string): void {
    this.getActiveProfileId = fn;
  }

  setProfilesGetter(fn: () => TelegramProfileInfo[]): void {
    this.getProfiles = fn;
  }

  /** Called by the runtime so /screenshot N can map window index to windowId
   *  and multi-window menus can label windows by their active workspace. */
  setWindowSlotsGetter(
    fn: () => { id: string; profileId: string; activeWorkspaceId?: string; lastFocusedAt?: number }[],
  ): void {
    this.getWindowSlots = fn;
  }

  /** Called by the runtime so /prs can list open pull requests. */
  setPrInfosGetter(fn: () => TelegramPrInfo[]): void {
    this.getPrInfos = fn;
  }

  /**
   * Called by the runtime so `/tunnel` can report current LAN / Cloudflare
   * URLs to the user's phone. The runtime owns the source of truth (remote
   * server + tunnel manager), this getter just snapshots it on demand.
   */
  setTunnelInfoGetter(fn: () => TelegramTunnelInfo): void {
    this.getTunnelInfo = fn;
  }

  /**
   * Called by the runtime so the /tunnel "Reconnect" button can re-establish
   * a dropped Cloudflare quick tunnel. The runtime owns the policy (it only
   * reconnects when remote access is enabled and the tunnel was previously
   * configured); the manager only offers the button when `canReconnect` is
   * true and re-checks it before invoking the handler.
   */
  setTunnelReconnectHandler(fn: () => Promise<void>): void {
    this.reconnectTunnel = fn;
  }

  /** @internal */
  _profileChoices(): TelegramProfileInfo[] {
    // Commands are PROFILE-scoped, not window-scoped: every existing profile
    // is a valid target, even one with no desktop window (runtime-only
    // commands work headless; window-needing commands resolve/spawn a window
    // separately via the window resolver). A profile open in several windows
    // is still ONE choice.
    const profiles = this.getProfiles?.() ?? [];
    if (profiles.length > 0) return profiles;
    // Legacy fallbacks: distinct profiles from open window slots, then the
    // active profile.
    const slots = this.getWindowSlots?.();
    if (slots && slots.length > 0) {
      const seen = new Set<string>();
      const result: TelegramProfileInfo[] = [];
      for (const slot of slots) {
        if (seen.has(slot.profileId)) continue;
        seen.add(slot.profileId);
        result.push({ id: slot.profileId, name: slot.profileId });
      }
      return result;
    }
    const active = this.getActiveProfileId?.() || "default";
    return [{ id: active, name: active }];
  }

  /** @internal */
  _resolveCommandProfile(
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): { profileId: string; source: ProfileResolutionSource } | null {
    const profiles = this._profileChoices();
    const profileExists = (id: string) => profiles.some((profile) => profile.id === id);
    if (explicitProfileId) {
      return profileExists(explicitProfileId) ? { profileId: explicitProfileId, source: "explicit" } : null;
    }
    if (conn.profileId) {
      if (profileExists(conn.profileId)) return { profileId: conn.profileId, source: "connection" };
      // Bound profile no longer exists — fall through to the picker.
      return profiles.length === 0 ? { profileId: conn.profileId, source: "connection" } : null;
    }
    // Chat-level pin (profile picker reply or /profile). Re-validated on
    // every command — a pin to a deleted profile is dropped, not targeted.
    const pinned = this.pinnedProfileByChat.get(conn.chatId);
    if (pinned) {
      if (profileExists(pinned)) return { profileId: pinned, source: "pinned" };
      this.pinnedProfileByChat.delete(conn.chatId);
    }
    if (profiles.length <= 1) {
      return { profileId: profiles[0]?.id || this.getActiveProfileId?.() || "default", source: "only-profile" };
    }
    // Several profiles exist but exactly one is open in desktop windows —
    // the overwhelmingly likely target for a command typed right now. The
    // chat gets a one-time "Acting on profile X" notice (see
    // _maybeAnnounceActingProfile) so this default never routes commands
    // somewhere surprising; headless profiles stay reachable via /profile.
    const openProfiles = new Set((this.getWindowSlots?.() ?? []).map((slot) => slot.profileId || "default"));
    if (openProfiles.size === 1) {
      const only = [...openProfiles][0];
      if (profileExists(only)) return { profileId: only, source: "only-open-profile" };
    }
    return null;
  }

  /** @internal */
  _profileName(profileId: string): string {
    const profile = this._profileChoices().find((p) => p.id === profileId);
    return profile?.name || profileId;
  }

  /** One-time notice when a command profile was chosen automatically (chat
   * pin or only-open-profile default) so the user always knows where their
   * commands land. Explicit picks and connection-bound profiles are already
   * obvious and stay silent. Re-announces only when the profile changes. */
  private async _maybeAnnounceActingProfile(
    chatId: string,
    token: string,
    profileId: string,
    source: ProfileResolutionSource,
  ): Promise<void> {
    if (source !== "pinned" && source !== "only-open-profile") return;
    if (this.announcedProfileByChat.get(chatId) === profileId) return;
    this.announcedProfileByChat.set(chatId, profileId);
    await this._sendText(
      token,
      chatId,
      `🧭 Acting on profile *${escapeMarkdown(this._profileName(profileId))}* — send /profile to switch\\.`,
      true,
    );
  }

  /** @internal */
  async _resolveProfileOrPrompt(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    command: PendingRequest["profileCommand"],
    explicitProfileId?: string,
  ): Promise<string | null> {
    // A profile bound to this connection is valid even when no desktop
    // window shows it — commands are profile-scoped; window-needing actions
    // resolve (or spawn) a window separately.
    const resolved = this._resolveCommandProfile(conn, explicitProfileId);
    if (resolved) {
      await this._maybeAnnounceActingProfile(chatId, token, resolved.profileId, resolved.source);
      return resolved.profileId;
    }

    const choices = this._profileChoices();
    if (choices.length === 0) {
      await this._sendText(token, chatId, "⚠️ No profile exists in this installation\\.", true);
      return null;
    }
    const lines = ["🧭 *Pick a profile*:", ""];
    for (let i = 0; i < choices.length; i++) {
      const profile = choices[i];
      lines.push(`${i + 1}\\. *${escapeMarkdown(profile.name || profile.id)}*`);
    }
    lines.push("");
    lines.push("Reply with a number — remembered for this chat \\(/profile to change later\\)\\.");

    this.pendingRequests.set(chatId, {
      type: "profile-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      profileChoices: choices,
      profileCommand: command,
    });
    await this._sendText(token, chatId, lines.join("\n"), true);
    return null;
  }

  configure(connections: TelegramConnectionConfig[]): void {
    this.connections = connections.filter((c) => c.enabled && c.botTokenRef && c.chatId);
    // Drop poll-failure / poll-offset entries for connections that aren't
    // around anymore — without this, removing & re-creating a connection
    // with the same id would inherit a stale backoff multiplier or a
    // stale update cursor.
    const activeIds = new Set(this.connections.map((c) => c.id));
    for (const id of [...this.consecutivePollFailures.keys()]) {
      if (!activeIds.has(id)) this.consecutivePollFailures.delete(id);
    }
    for (const id of [...this.pollOffsets.keys()]) {
      if (!activeIds.has(id)) this.pollOffsets.delete(id);
    }
    log.debug("telegram configured", { count: this.connections.length });
  }

  getSnapshot(): {
    connections: Array<{
      id: string;
      label: string;
      chatId: string;
      status: string;
      pollSeconds: number;
      notificationsEnabled: boolean;
      profileId?: string;
      forwardKinds: string[];
      needsProfileBinding?: boolean;
    }>;
  } {
    return {
      connections: this.connections.map((c) => ({
        id: c.id,
        label: c.label,
        chatId: c.chatId,
        status: this.credentialStore.hasSecret(c.botTokenRef) ? "configured" : "missing-token",
        // Surface the operational config so the side-panel Telegram tab can
        // show the user how the bot is wired up — at-a-glance answers to
        // "how often is this polling?" and "what kinds of alerts forward?"
        // without forcing a trip into Settings.
        pollSeconds: c.pollSeconds,
        notificationsEnabled: c.notificationsEnabled !== false,
        profileId: c.profileId || "",
        forwardKinds: Array.isArray(c.forwardKinds) ? [...c.forwardKinds] : [],
        // Connections without an explicit profile binding behave as global
        // (deliver from every profile). The old "needs binding" warning is
        // no longer applicable; left as false for renderer back-compat.
        needsProfileBinding: false,
      })),
    };
  }

  /** Returns true if a PR has already been forwarded; otherwise records it. */
  hasForwardedPr(prKey: string): boolean {
    return this.forwardedPrKeys.has(prKey);
  }

  markPrForwarded(prKey: string): void {
    this.forwardedPrKeys.set(prKey, Date.now());
    if (this.forwardedPrKeys.size > MAX_FORWARDED_PR_KEYS) {
      // Map iteration order is insertion order — drop the oldest.
      const firstKey = this.forwardedPrKeys.keys().next().value;
      if (firstKey !== undefined) this.forwardedPrKeys.delete(firstKey);
    }
  }

  forgetForwardedPr(prKey: string): void {
    this.forwardedPrKeys.delete(prKey);
  }

  // ---------------------------------------------------------------------------
  // Public: runtime → manager reverse channel
  // ---------------------------------------------------------------------------

  /**
   * Resolve a chat's connection and bot token together. Several
   * runtime → manager methods need both: the connection (to know a chat is
   * actually configured) and the decrypted secret (to make API calls).
   * `getSecret` is only invoked when a connection was found, matching every
   * call site's original short-circuit behavior.
   */
  /** @internal */
  _tokenForChat(chatId: string): { conn: TelegramConnectionConfig | undefined; token: string } {
    const conn = this.connections.find((c) => c.chatId === chatId);
    const token = conn ? this.credentialStore.getSecret(conn.botTokenRef) : "";
    return { conn, token };
  }

  /**
   * Send a plain text notification to a chat. Used by the runtime to confirm
   * follow-up state changes (task started, task paused, ...) so the user
   * gets immediate feedback in Telegram.
   *
   * Markdown V2 formatting is enabled — caller must escape special characters.
   */
  async notifyChat(chatId: string, text: string): Promise<void> {
    const { conn, token } = this._tokenForChat(chatId);
    if (!conn) {
      log.debug("telegram notifyChat: no matching connection", { chatId });
      return;
    }
    if (!token) {
      log.debug("telegram notifyChat: no token", { chatId });
      return;
    }
    await this._sendText(token, chatId, text, true);
  }

  /**
   * Audit a target-window resolution made by the runtime so "why did the
   * screenshot/review land in window X?" is answerable from the audit log.
   */
  recordWindowResolution(entry: {
    chatId?: string;
    operation: string;
    profileId?: string;
    selectedWindowId?: string;
    reason: string;
    candidateWindowCount: number;
  }): void {
    this._audit({
      chatId: entry.chatId || "",
      operation: "windowResolution",
      category: "read",
      method: "RESOLVE",
      url: "",
      success: true,
      resourceType: "window",
      resourceId: entry.selectedWindowId || "",
      summary:
        `op=${entry.operation} profileId=${entry.profileId || ""} ` +
        `selectedWindowId=${entry.selectedWindowId || ""} reason=${entry.reason} ` +
        `candidateWindowCount=${entry.candidateWindowCount}`,
      userInitiated: true,
    });
  }

  /** Same-profile windows labeled by their 1-based index + active workspace name. */
  /** @internal */
  _screenshotWindowCandidates(profileId: string): { windowId: string; label: string; lastFocusedAt?: number }[] {
    const slots = this.getWindowSlots?.() ?? [];
    const workspaces = this.getWorkspaces?.() ?? [];
    return slots
      .map((slot, idx) => ({ slot, idx }))
      .filter(({ slot }) => (slot.profileId || "default") === profileId)
      .map(({ slot, idx }) => {
        const wsName = workspaces.find((w) => w.id === slot.activeWorkspaceId)?.name || "—";
        return { windowId: slot.id, label: `Window ${idx + 1}: ${wsName}`, lastFocusedAt: slot.lastFocusedAt };
      });
  }

  /**
   * Show the multi-window screenshot menu: current focused window, each
   * same-profile window labeled by its active workspace, and a workspace
   * picker. Never silently picks one of several windows.
   */
  /** @internal */
  async _sendScreenshotWindowMenu(
    token: string,
    chatId: string,
    profileId: string,
    candidates: { windowId: string; label: string; lastFocusedAt?: number }[],
  ): Promise<void> {
    const workspaces = (this.getWorkspaces?.() ?? []).filter((w) => (w.profileId || "default") === profileId);
    this.pendingRequests.set(chatId, {
      type: "screenshot-window-pick",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      windowChoices: candidates,
      workspaceChoices: workspaces,
      activeProfileId: profileId,
    });
    const rows: { text: string; callback_data: string }[][] = [
      [{ text: "🪟 Current focused window", callback_data: "ssn:f" }],
    ];
    candidates.forEach((candidate, idx) => {
      rows.push([{ text: `📸 ${candidate.label}`, callback_data: `ssn:${idx}` }]);
    });
    rows.push([{ text: "🗂 Pick workspace", callback_data: "ss:w" }]);
    rows.push([{ text: "❌ Cancel", callback_data: "x" }]);
    await this._apiCall(token, "sendMessage", {
      chat_id: chatId,
      text: "📸 *Several windows show this profile* — which one should I capture?",
      parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard: rows },
    }).catch((err) => {
      log.warn("telegram screenshot window menu send failed", { err: (err as Error).message });
    });
  }

  /**
   * Runtime → manager: the window resolver found several candidate windows
   * for a current-window screenshot. Ask the user instead of guessing.
   */
  async promptScreenshotWindowPick(
    chatId: string,
    profileId: string,
    candidates: { windowId: string; activeWorkspaceId?: string; lastFocusedAt?: number }[],
  ): Promise<void> {
    const { token } = this._tokenForChat(chatId);
    if (!token) {
      log.debug("telegram promptScreenshotWindowPick: no connection/token", { chatId });
      return;
    }
    // Re-label from live slots; fall back to the resolver's candidate list.
    const labeled = this._screenshotWindowCandidates(profileId);
    const filtered = labeled.filter((candidate) => candidates.some((c) => c.windowId === candidate.windowId));
    await this._sendScreenshotWindowMenu(token, chatId, profileId, filtered.length ? filtered : labeled);
  }

  /**
   * Runtime → manager: a current-window screenshot was requested but the
   * profile has NO desktop window. Tell the user plainly and offer the
   * workspace picker (workspace screenshots can create a window).
   */
  async promptNoWindowForScreenshot(chatId: string, profileId: string): Promise<void> {
    const { token } = this._tokenForChat(chatId);
    if (!token) {
      log.debug("telegram promptNoWindowForScreenshot: no connection/token", { chatId });
      return;
    }
    const workspaces = (this.getWorkspaces?.() ?? []).filter((w) => (w.profileId || "default") === profileId);
    this.pendingRequests.set(chatId, {
      type: "screenshot-mode-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      workspaceChoices: workspaces,
      activeProfileId: profileId,
    });
    await this._apiCall(token, "sendMessage", {
      chat_id: chatId,
      text: `⚠️ *No current desktop window exists* for profile *${escapeMarkdown(profileId)}*\\. Pick a workspace instead — that opens a window for it\\.`,
      parse_mode: "MarkdownV2",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🗂 Pick workspace", callback_data: "ss:w" }],
          [{ text: "❌ Cancel", callback_data: "x" }],
        ],
      },
    }).catch((err) => {
      log.warn("telegram no-window prompt send failed", { err: (err as Error).message });
    });
  }

  /**
   * Send a file from a task workspace to the chat in a format-aware way.
   * Caller (runtime) is responsible for path validation and resolution.
   *
   *   - Image extensions → sendPhoto (rendered inline on phone)
   *   - Small text-like files → sendMessage with a fenced code block (and
   *     a language hint based on extension) so the user can read it inline
   *     without opening a download
   *   - Anything else → sendDocument (downloadable attachment, preserves
   *     the original byte content for binary files / large logs)
   *
   * Resolves the absolute path via dynamic imports to avoid hard-wiring
   * Node fs at module scope (keeps the manager portable for future tests).
   */
  async sendFile(opts: {
    chatId: string;
    absolutePath: string;
    relPath: string;
    workspaceName?: string;
    /** `auto` = pick photo/code-block/document by extension+size (default).
     *  `document` = always upload as a Telegram document attachment so the
     *  user can save / forward the original bytes regardless of type. */
    mode?: "auto" | "document";
  }): Promise<void> {
    const { conn, token } = this._tokenForChat(opts.chatId);
    if (!conn) {
      log.warn("telegram sendFile: no matching connection", { chatId: opts.chatId });
      return;
    }
    if (!token) {
      log.warn("telegram sendFile: no token", { chatId: opts.chatId });
      return;
    }

    const { readFile, stat } = await import("node:fs/promises");
    const path = await import("node:path");
    let buf: Buffer;
    let size: number;
    try {
      const st = await stat(opts.absolutePath);
      if (!st.isFile()) {
        await this._sendText(token, opts.chatId, "⚠️ Path does not exist or is not a file\\.", true);
        return;
      }
      size = st.size;
      buf = await readFile(opts.absolutePath);
    } catch (err) {
      const errMsg = (err as Error).message;
      log.warn("telegram sendFile: read failed", { absolutePath: opts.absolutePath, err: errMsg });
      await this._sendText(
        token,
        opts.chatId,
        `⚠️ Cannot read file: \`${escapeInlineCode(errMsg.slice(0, 200))}\``,
        true,
      );
      return;
    }

    const ext = path.extname(opts.absolutePath).toLowerCase();
    const basename = path.basename(opts.absolutePath);
    const captionHeader = opts.workspaceName
      ? `📂 *${escapeMarkdown(opts.workspaceName)}* › \`${escapeInlineCode(opts.relPath)}\``
      : `📂 \`${escapeInlineCode(opts.relPath)}\``;

    const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
    const TEXT_EXTS = new Set([
      ".md",
      ".txt",
      ".log",
      ".json",
      ".yaml",
      ".yml",
      ".toml",
      ".ini",
      ".env",
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".vue",
      ".svelte",
      ".py",
      ".rb",
      ".go",
      ".rs",
      ".java",
      ".kt",
      ".swift",
      ".cs",
      ".php",
      ".c",
      ".cc",
      ".cpp",
      ".h",
      ".hpp",
      ".m",
      ".html",
      ".htm",
      ".css",
      ".scss",
      ".sass",
      ".less",
      ".sh",
      ".bash",
      ".zsh",
      ".fish",
      ".ps1",
      ".psm1",
      ".bat",
      ".cmd",
      ".sql",
      ".graphql",
      ".proto",
      ".csv",
      ".xml",
    ]);
    const LANGUAGE_HINT: Record<string, string> = {
      ".ts": "ts",
      ".tsx": "tsx",
      ".js": "js",
      ".jsx": "jsx",
      ".mjs": "js",
      ".cjs": "js",
      ".py": "python",
      ".rb": "ruby",
      ".go": "go",
      ".rs": "rust",
      ".java": "java",
      ".kt": "kotlin",
      ".swift": "swift",
      ".cs": "csharp",
      ".php": "php",
      ".c": "c",
      ".cc": "cpp",
      ".cpp": "cpp",
      ".h": "c",
      ".hpp": "cpp",
      ".html": "html",
      ".htm": "html",
      ".css": "css",
      ".scss": "scss",
      ".sh": "bash",
      ".bash": "bash",
      ".zsh": "bash",
      ".ps1": "powershell",
      ".sql": "sql",
      ".graphql": "graphql",
      ".json": "json",
      ".yaml": "yaml",
      ".yml": "yaml",
      ".toml": "toml",
      ".xml": "xml",
    };

    // sendPhoto caption max is 1024 chars; sendMessage max is 4096; large
    // files always go through sendDocument which has 50MB upper bound.
    const TEXT_INLINE_MAX_BYTES = 3500; // leaves headroom for caption+escapes

    // Forced-document mode bypasses extension-based detection — user
    // explicitly asked for the raw file (so they can save/forward it),
    // not a chat-friendly preview.
    if (opts.mode === "document") {
      await this._sendDocument(token, opts.chatId, buf, basename, captionHeader);
      return;
    }

    if (IMAGE_EXTS.has(ext)) {
      await this._sendPhoto(token, opts.chatId, buf, basename, captionHeader);
      return;
    }

    if (TEXT_EXTS.has(ext) && size <= TEXT_INLINE_MAX_BYTES) {
      const content = buf.toString("utf8");
      const lang = LANGUAGE_HINT[ext] || "";
      // Code-fence escapes: only ` and \ (per MarkdownV2 rules for pre/code).
      const fenced = content.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
      const fence = lang ? `\`\`\`${lang}` : "```";
      const text = `${captionHeader}\n${fence}\n${fenced}\n\`\`\``;
      await this._sendText(token, opts.chatId, text, true);
      return;
    }

    // Fallback: send as document attachment. Caption is small (file metadata).
    await this._sendDocument(token, opts.chatId, buf, basename, captionHeader);
  }

  /**
   * After a task workspace is created from Telegram, ask the user whether to
   * start it now or leave it idle so they can edit TASK.md first. Stores a
   * pending confirm-action that emits `start-existing-task` on confirm.
   */
  async promptStartAfterCreate(opts: {
    chatId: string;
    workspaceId: string;
    description: string;
    parentName: string;
    cwd: string;
  }): Promise<void> {
    const { conn, token } = this._tokenForChat(opts.chatId);
    if (!conn) {
      log.warn("telegram promptStartAfterCreate: no matching connection", { chatId: opts.chatId });
      return;
    }
    if (!token) {
      log.warn("telegram promptStartAfterCreate: no token", { chatId: opts.chatId });
      return;
    }

    this.pendingRequests.set(opts.chatId, {
      type: "confirm-action",
      workspaceId: opts.workspaceId,
      panelId: "",
      createdAt: Date.now(),
      pendingCmd: {
        type: "start-existing-task",
        workspaceId: opts.workspaceId,
        panelId: "",
      },
    });

    const lines = [
      `✅ Task workspace created in *${escapeMarkdown(opts.parentName)}*\\.`,
      "",
      `📝 _${escapeMarkdown(opts.description.slice(0, 200))}_`,
      `📁 \`${escapeInlineCode(opts.cwd)}\``,
      "",
      "Start now, or leave it IDLE \\(you can edit TASK\\.md and start it manually\\)?",
    ];

    await this._apiCall(token, "sendMessage", {
      chat_id: opts.chatId,
      text: lines.join("\n"),
      parse_mode: "MarkdownV2",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "▶️ Start now", callback_data: "c" },
            { text: "⏸ Leave IDLE", callback_data: "x" },
          ],
        ],
      },
    }).catch((err) => {
      log.warn("telegram promptStartAfterCreate send failed", { err: (err as Error).message });
    });
  }

  forwardAlert(payload: TelegramAlertPayload): Promise<void> {
    return telegramAlerts.forwardAlert.call(this, payload);
  }

  /** @internal */
  _sendAlertToConnection(conn: TelegramConnectionConfig, payload: TelegramAlertPayload): Promise<void> {
    return telegramAlerts._sendAlertToConnection.call(this, conn, payload);
  }

  /** @internal */
  _buildAlertText(payload: TelegramAlertPayload): string {
    return telegramAlerts._buildAlertText.call(this, payload);
  }

  /** @internal */
  _buildKeyboard(payload: TelegramAlertPayload): Array<Array<{ text: string; callback_data: string }>> | null {
    return telegramAlerts._buildKeyboard.call(this, payload);
  }

  /** @internal */
  _kindIcon(kind: string): string {
    return telegramAlerts._kindIcon.call(this, kind);
  }

  /** @internal */
  _humanizeDetail(detail: string): string {
    return telegramAlerts._humanizeDetail.call(this, detail);
  }

  detectChats(opts: { botToken: string }): Promise<{
    botUsername: string;
    chats: Array<{
      chatId: string;
      title: string;
      type: string;
      lastFromUser: string;
      lastText: string;
    }>;
  }> {
    return telegramPolling.detectChats.call(this, opts);
  }

  verifyConnection(opts: {
    botToken: string;
    chatId: string;
  }): Promise<{ ok: true; botUsername: string; botName: string; chatTitle: string }> {
    return telegramPolling.verifyConnection.call(this, opts);
  }

  start(): void {
    return telegramPolling.start.call(this);
  }

  stop(): void {
    return telegramPolling.stop.call(this);
  }

  /** @internal */
  _scheduleNextPoll(): void {
    return telegramPolling._scheduleNextPoll.call(this);
  }

  /** @internal */
  _poll(): Promise<void> {
    return telegramPolling._poll.call(this);
  }

  /** @internal */
  _pollConnection(conn: TelegramConnectionConfig): Promise<void> {
    return telegramPolling._pollConnection.call(this, conn);
  }

  /** @internal */
  _helpText(variant: "full" | "short"): string {
    return telegramCommands._helpText.call(this, variant);
  }

  /** @internal */
  _handleMessage(msg: TgMessage, conn: TelegramConnectionConfig, token: string): Promise<void> {
    return telegramCommands._handleMessage.call(this, msg, conn, token);
  }

  /** @internal */
  _handleStatusCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handleStatusCommand.call(this, chatId, token, conn, explicitProfileId);
  }

  /** @internal */
  _handleWorkspacesCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handleWorkspacesCommand.call(this, chatId, token, conn, explicitProfileId);
  }

  /** @internal */
  _handleTaskCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handleTaskCommand.call(this, chatId, token, conn, explicitProfileId);
  }

  /** @internal */
  _handleScreenshotCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    arg?: string,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handleScreenshotCommand.call(this, chatId, token, conn, arg, explicitProfileId);
  }

  /** @internal */
  _handleMenuCommand(chatId: string, token: string): Promise<void> {
    return telegramCommands._handleMenuCommand.call(this, chatId, token);
  }

  /** @internal */
  _handleProfileCommand(chatId: string, token: string, conn: TelegramConnectionConfig, clear: boolean): Promise<void> {
    return telegramCommands._handleProfileCommand.call(this, chatId, token, conn, clear);
  }

  private _withTunnelProfile(urlValue: string, profileId: string): string {
    return telegramCommands._withTunnelProfile.call(this, urlValue, profileId);
  }

  /** @internal */
  _handleTunnelCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handleTunnelCommand.call(this, chatId, token, conn, explicitProfileId);
  }

  /** @internal */
  _handleTunnelReconnect(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    method: "COMMAND" | "BUTTON",
    force = false,
  ): Promise<void> {
    return telegramCommands._handleTunnelReconnect.call(this, chatId, token, conn, method, force);
  }

  /** @internal */
  _handlePrsCommand(
    chatId: string,
    token: string,
    conn: TelegramConnectionConfig,
    explicitProfileId?: string,
  ): Promise<void> {
    return telegramCommands._handlePrsCommand.call(this, chatId, token, conn, explicitProfileId);
  }

  /** @internal */
  _presentPrActionsMenu(token: string, chatId: string, pr: TelegramPrInfo): Promise<void> {
    return telegramCommands._presentPrActionsMenu.call(this, token, chatId, pr);
  }

  /** @internal */
  _buildStartTaskConfirmText(
    taskDescription: string,
    ws?: TelegramWorkspaceInfo,
    draft?: PendingRequest["draftTask"],
  ): string {
    return telegramCommands._buildStartTaskConfirmText.call(this, taskDescription, ws, draft);
  }

  /** @internal */
  _taskStateIcon(state: string): string {
    return telegramCommands._taskStateIcon.call(this, state);
  }

  /** @internal */
  _dispatchTextReply(text: string, ctx: TelegramAlertContext, chatId: string, token: string): Promise<void> {
    return telegramCallbacks._dispatchTextReply.call(this, text, ctx, chatId, token);
  }

  /** @internal */
  _handleCallbackQuery(query: TgCallbackQuery, conn: TelegramConnectionConfig, token: string): Promise<void> {
    return telegramCallbacks._handleCallbackQuery.call(this, query, conn, token);
  }

  /** @internal */
  _handleTaskActionCallback(
    data: string,
    chatId: string,
    token: string,
    messageId: number,
    conn: TelegramConnectionConfig,
  ): Promise<void> {
    return telegramCallbacks._handleTaskActionCallback.call(this, data, chatId, token, messageId, conn);
  }

  /** @internal */
  _findExistingWorktrees(parent: TelegramWorkspaceInfo): TelegramWorkspaceInfo[] {
    return telegramCallbacks._findExistingWorktrees.call(this, parent);
  }

  /** @internal */
  _presentWorktreeModeMenu(token: string, chatId: string, parent: TelegramWorkspaceInfo): Promise<void> {
    return telegramCallbacks._presentWorktreeModeMenu.call(this, token, chatId, parent);
  }

  /** @internal */
  _takePendingOrExpire(
    chatId: string,
    token: string,
    messageId: number,
    types: string[],
    op: string,
    logLabel: string,
    opts?: { extraValid?: (p: PendingRequest) => boolean; expiredText?: string },
  ): Promise<PendingRequest | null> {
    return telegramCallbacks._takePendingOrExpire.call(this, chatId, token, messageId, types, op, logLabel, opts);
  }

  /** @internal */
  _handleWorktreeModeCallback(data: string, chatId: string, token: string, messageId: number): Promise<void> {
    return telegramCallbacks._handleWorktreeModeCallback.call(this, data, chatId, token, messageId);
  }

  /** @internal */
  _handleFileModeCallback(data: string, chatId: string, token: string, messageId: number): Promise<void> {
    return telegramCallbacks._handleFileModeCallback.call(this, data, chatId, token, messageId);
  }

  /** @internal */
  _handleScreenshotModeCallback(data: string, chatId: string, token: string, messageId: number): Promise<void> {
    return telegramCallbacks._handleScreenshotModeCallback.call(this, data, chatId, token, messageId);
  }

  /** @internal */
  _handleScreenshotWindowCallback(data: string, chatId: string, token: string, messageId: number): Promise<void> {
    return telegramCallbacks._handleScreenshotWindowCallback.call(this, data, chatId, token, messageId);
  }

  /** @internal */
  _handleMenuCallback(data: string, chatId: string, token: string, conn: TelegramConnectionConfig): Promise<void> {
    return telegramCallbacks._handleMenuCallback.call(this, data, chatId, token, conn);
  }

  sendScreenshotPng(chatId: string, png: Buffer, workspaceName: string): Promise<void> {
    return telegramCallbacks.sendScreenshotPng.call(this, chatId, png, workspaceName);
  }

  /** @internal */
  _emitTaskCommand(cmd: TelegramCommandEvent): void {
    return telegramCallbacks._emitTaskCommand.call(this, cmd);
  }

  /** @internal */
  _buildConfirmAcknowledgment(cmd: TelegramCommandEvent): string {
    return telegramCallbacks._buildConfirmAcknowledgment.call(this, cmd);
  }

  /** @internal */
  _sendTaskActionMenu(chatId: string, token: string, ws: TelegramWorkspaceInfo): Promise<void> {
    return telegramCallbacks._sendTaskActionMenu.call(this, chatId, token, ws);
  }

  /** @internal */
  _answerText(token: string, chatId: string, replyToMessageId: number, text: string): Promise<void> {
    return telegramApiClient._answerText.call(this, token, chatId, replyToMessageId, text);
  }

  /** @internal */
  _sendConfirmation(token: string, chatId: string, promptText: string): Promise<void> {
    return telegramApiClient._sendConfirmation.call(this, token, chatId, promptText);
  }

  /** @internal */
  _sendText(
    token: string,
    chatId: string,
    text: string,
    useMarkdown = false,
    replyToMessageId?: number,
  ): Promise<void> {
    return telegramApiClient._sendText.call(this, token, chatId, text, useMarkdown, replyToMessageId);
  }

  /** @internal */
  _sendMessage(token: string, body: Record<string, unknown>): Promise<TgSendMessageResult> {
    return telegramApiClient._sendMessage.call(this, token, body);
  }

  /** @internal */
  _uploadFile(
    token: string,
    method: "sendPhoto" | "sendDocument",
    chatId: string,
    fileField: "photo" | "document",
    buf: Buffer,
    filename: string,
    caption: string,
  ): Promise<void> {
    return telegramApiClient._uploadFile.call(this, token, method, chatId, fileField, buf, filename, caption);
  }

  /** @internal */
  _sendPhoto(token: string, chatId: string, buf: Buffer, filename: string, caption: string): Promise<void> {
    return telegramApiClient._sendPhoto.call(this, token, chatId, buf, filename, caption);
  }

  private _sendDocument(token: string, chatId: string, buf: Buffer, filename: string, caption: string): Promise<void> {
    return telegramApiClient._sendDocument.call(this, token, chatId, buf, filename, caption);
  }

  /** @internal */
  _apiCall<T>(
    token: string,
    method: string,
    body: Record<string, unknown>,
    opts: { httpTimeoutMs?: number; retry?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    return (telegramApiClient._apiCall<T>).call(this, token, method, body, opts);
  }

  /** @internal */
  _audit(entry: {
    chatId?: string;
    workspaceId?: string;
    operation: string;
    category: "read" | "write";
    method?: string;
    url?: string;
    statusCode?: number;
    success?: boolean;
    errorMessage?: string;
    durationMs?: number | null;
    resourceType?: string;
    resourceId?: string;
    summary?: string;
    userInitiated?: boolean;
  }): void {
    return telegramApiClient._audit.call(this, entry);
  }

  /** @internal */
  _pruneContextMap(): void {
    return telegramApiClient._pruneContextMap.call(this);
  }
}
