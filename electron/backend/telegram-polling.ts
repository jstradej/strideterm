import type { TelegramManager } from "./telegram-manager.js";
import { getLogger } from "./logger.js";
import {
  type TelegramConnectionConfig,
  type TgGetUpdatesResult,
  GETUPDATES_LONG_POLL_SEC,
  GETUPDATES_HTTP_TIMEOUT_MS,
  isAbortError,
  escapeMarkdown,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

// ---------------------------------------------------------------------------
// Public: detect chats — given just a bot token, find chats the bot has
// recently received messages in. Lets the user skip the "look up the chat
// ID manually" step entirely.
// ---------------------------------------------------------------------------

export async function detectChats(
  this: TelegramManager,
  opts: { botToken: string },
): Promise<{
  botUsername: string;
  chats: Array<{
    chatId: string;
    title: string;
    type: string;
    lastFromUser: string;
    lastText: string;
  }>;
}> {
  log.info("telegram detectChats");
  // Validate token
  const me = await this._apiCall<{
    ok: boolean;
    result?: { username?: string; first_name?: string };
    description?: string;
  }>(opts.botToken, "getMe", {});
  if (!me.ok) {
    const msg = `Telegram bot token invalid: ${me.description || "unknown error"}`;
    log.warn("telegram detectChats: getMe failed", { description: me.description });
    this._audit({
      operation: "detectChats",
      category: "read",
      method: "POST",
      url: "/getMe",
      success: false,
      errorMessage: msg,
    });
    throw new Error(msg);
  }
  const botUsername = me.result?.username || me.result?.first_name || "unknown";

  // Use offset=-100 so we look back at the most recent updates without
  // consuming the polling cursor (Telegram only marks updates as confirmed
  // when offset > update_id is sent).
  const updates = await this._apiCall<TgGetUpdatesResult>(
    opts.botToken,
    "getUpdates",
    { offset: -100, timeout: 0, limit: 100, allowed_updates: ["message", "channel_post"] },
    { retry: false, httpTimeoutMs: 10_000 },
  );

  if (!updates.ok || !updates.result) {
    log.warn("telegram detectChats: getUpdates returned non-ok", { description: updates.description });
    this._audit({
      operation: "detectChats",
      category: "read",
      method: "POST",
      url: "/getUpdates",
      success: false,
      errorMessage: updates.description || "getUpdates returned ok=false",
    });
    return { botUsername, chats: [] };
  }

  interface ChatLike {
    id: number;
    type?: string;
    title?: string;
    first_name?: string;
    last_name?: string;
    username?: string;
  }
  interface MsgLike {
    chat?: ChatLike;
    from?: { first_name?: string; username?: string; id?: number };
    text?: string;
  }
  const seen = new Map<
    string,
    { chatId: string; title: string; type: string; lastFromUser: string; lastText: string }
  >();

  for (const update of updates.result) {
    const m: MsgLike | undefined = update.message ?? (update as unknown as { channel_post?: MsgLike }).channel_post;
    if (!m?.chat) continue;
    const id = String(m.chat.id);
    if (seen.has(id)) continue;
    const title =
      m.chat.title || [m.chat.first_name, m.chat.last_name].filter(Boolean).join(" ") || m.chat.username || id;
    seen.set(id, {
      chatId: id,
      title,
      type: m.chat.type || "private",
      lastFromUser: m.from?.first_name || m.from?.username || "",
      lastText: (m.text || "").slice(0, 100),
    });
  }

  const chats = Array.from(seen.values());
  log.info("telegram detectChats: found chats", { count: chats.length, botUsername });
  this._audit({
    operation: "detectChats",
    category: "read",
    method: "POST",
    url: "/getMe+getUpdates",
    success: true,
    userInitiated: true,
    summary: `bot=@${botUsername} chats=${chats.length}`,
  });
  return { botUsername, chats };
}

// ---------------------------------------------------------------------------
// Public: verify bot token + chat ID before saving connection
// ---------------------------------------------------------------------------

export async function verifyConnection(
  this: TelegramManager,
  opts: {
    botToken: string;
    chatId: string;
  },
): Promise<{ ok: true; botUsername: string; botName: string; chatTitle: string }> {
  log.info("telegram verifyConnection", { chatId: opts.chatId });
  try {
    const meResult = await this._apiCall<{
      ok: boolean;
      result?: { username?: string; first_name?: string };
      description?: string;
    }>(opts.botToken, "getMe", {});

    if (!meResult.ok) {
      const msg = `Telegram bot token invalid: ${meResult.description || "unknown error"}`;
      log.warn("telegram verifyConnection: getMe failed", { description: meResult.description });
      this._audit({
        chatId: opts.chatId,
        operation: "verifyConnection",
        category: "read",
        method: "POST",
        url: "/getMe",
        success: false,
        errorMessage: msg,
      });
      throw new Error(msg);
    }

    const botUsername = meResult.result?.username || meResult.result?.first_name || "unknown";

    // Try sending a test message to verify chat access
    const chatResult = await this._apiCall<{
      ok: boolean;
      result?: { chat?: { title?: string; type?: string }; message_id?: number };
      description?: string;
    }>(opts.botToken, "sendMessage", {
      chat_id: opts.chatId,
      text: escapeMarkdown("✅ strIDEterm connection test succeeded."),
      parse_mode: "MarkdownV2",
    });

    if (!chatResult.ok) {
      const msg = `Cannot send to chat ${opts.chatId}: ${chatResult.description || "access denied"}`;
      log.warn("telegram verifyConnection: sendMessage failed", { description: chatResult.description });
      this._audit({
        chatId: opts.chatId,
        operation: "verifyConnection",
        category: "write",
        method: "POST",
        url: "/sendMessage",
        success: false,
        errorMessage: msg,
      });
      throw new Error(msg);
    }

    log.info("telegram verifyConnection: success", { botUsername, chatId: opts.chatId });
    this._audit({
      chatId: opts.chatId,
      operation: "verifyConnection",
      category: "read",
      method: "POST",
      url: "/getMe+sendMessage",
      success: true,
      userInitiated: true,
      summary: `bot=@${botUsername}`,
    });

    const chatTitle = String(opts.chatId);
    // The frontend expects { ok, botName }; keep botUsername for backwards compat with any IPC consumer.
    return { ok: true, botUsername, botName: botUsername, chatTitle };
  } catch (err) {
    log.warn("telegram verifyConnection threw", { err: (err as Error).message });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

export function start(this: TelegramManager): void {
  if (this.running) return;
  this.running = true;
  this.currentPollAbort = new AbortController();
  this._scheduleNextPoll();
  log.info("telegram polling started", { connectionCount: this.connections.length });
}

export function stop(this: TelegramManager): void {
  this.running = false;
  if (this.pollTimer) {
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }
  if (this.currentPollAbort) {
    this.currentPollAbort.abort();
    this.currentPollAbort = null;
  }
  log.info("telegram polling stopped");
}

export function _scheduleNextPoll(this: TelegramManager): void {
  if (!this.running) return;
  if (this.pollTimer !== null) {
    clearTimeout(this.pollTimer);
  }
  const baseDelay =
    this.connections.length > 0 ? Math.min(...this.connections.map((c) => c.pollSeconds * 1000)) : 30000;
  // Exponential backoff when the most-failed connection keeps erroring,
  // capped at 5 min so we still recover within a reasonable window after
  // the network comes back. Cautious by design — we never poll *faster*
  // than the configured pollSeconds, only slower when things are broken,
  // so we never risk hammering Telegram. Jitter (±15 %) avoids every
  // connection retrying in lock-step after a global network blip.
  const worstFailures = Math.max(0, ...Array.from(this.consecutivePollFailures.values()));
  const backoffMultiplier = Math.min(2 ** worstFailures, 10); // 1, 2, 4, 8, 10, 10…
  // Jitter only when we're already backing off — keeps the happy-path
  // timing deterministic for tests and predictable for users, but
  // de-synchronises retries after a global blip so we don't thundering-
  // herd Telegram when the network returns.
  const jitter = worstFailures > 0 ? 0.85 + Math.random() * 0.3 : 1;
  const delay = Math.min(baseDelay * backoffMultiplier * jitter, 5 * 60 * 1000);
  if (worstFailures > 0) {
    log.debug("telegram poll backoff applied", {
      consecutiveFailures: worstFailures,
      delayMs: Math.round(delay),
    });
  }
  this.pollTimer = setTimeout(() => {
    this.pollTimer = null;
    this._poll().catch((err) => {
      log.warn("telegram poll error", { err: (err as Error).message });
    });
  }, delay);
}

export async function _poll(this: TelegramManager): Promise<void> {
  if (!this.running) return;

  for (const conn of this.connections) {
    await this._pollConnection(conn).catch((err) => {
      // Don't warn on aborts — those are deliberate (settings update,
      // shutdown, restart) and would spam the log every time the user
      // tweaks Telegram config.
      if (isAbortError(err)) {
        log.debug("telegram poll connection aborted", { connectionId: conn.id });
        return;
      }
      const prev = this.consecutivePollFailures.get(conn.id) ?? 0;
      this.consecutivePollFailures.set(conn.id, prev + 1);
      log.warn("telegram poll connection error", {
        connectionId: conn.id,
        err: (err as Error).message,
        consecutiveFailures: prev + 1,
      });
    });
  }

  this._scheduleNextPoll();
}

export async function _pollConnection(this: TelegramManager, conn: TelegramConnectionConfig): Promise<void> {
  const token = this.credentialStore.getSecret(conn.botTokenRef);
  if (!token) {
    log.debug("telegram poll skipped: no token", { connectionId: conn.id });
    return;
  }

  const offset = this.pollOffsets.get(conn.id) ?? 0;

  const result = await this._apiCall<TgGetUpdatesResult>(
    token,
    "getUpdates",
    {
      offset,
      timeout: GETUPDATES_LONG_POLL_SEC,
      limit: 100,
      allowed_updates: ["message", "callback_query"],
    },
    { httpTimeoutMs: GETUPDATES_HTTP_TIMEOUT_MS, retry: false, signal: this.currentPollAbort?.signal },
  );

  // Successful round-trip — clear any prior failure streak so backoff
  // resets to the configured pollSeconds.
  this.consecutivePollFailures.delete(conn.id);

  if (!result.ok || !result.result) {
    log.debug("telegram getUpdates returned non-ok", { description: result.description });
    return;
  }

  if (result.result.length > 0) {
    log.debug("telegram getUpdates received", { count: result.result.length, connectionId: conn.id });
  }

  for (const update of result.result) {
    this.pollOffsets.set(conn.id, Math.max(offset, update.update_id + 1));

    if (update.message) {
      await this._handleMessage(update.message, conn, token);
    } else if (update.callback_query) {
      await this._handleCallbackQuery(update.callback_query, conn, token);
    }
  }
}
