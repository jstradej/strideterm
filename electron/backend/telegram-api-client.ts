import type { TelegramManager } from "./telegram-manager.js";
import { Effect } from "effect";
import { getLogger } from "./logger.js";
import { runEffect } from "./effect/runtime.js";
import {
  TelegramApiError,
  TelegramAuthError,
  TelegramRateLimitError,
  TelegramNetworkError,
} from "./effect/errors/telegram-errors.js";
import type { TelegramError } from "./effect/errors/telegram-errors.js";
import {
  type TgSendMessageResult,
  MAX_CONTEXT_AGE_MS,
  MAX_CONTEXT_ENTRIES,
  DEFAULT_HTTP_TIMEOUT_MS,
  telegramRetry,
  isAbortError,
  escapeMarkdown,
  escapeInlineCode,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

export async function _answerText(
  this: TelegramManager,
  token: string,
  chatId: string,
  replyToMessageId: number,
  text: string,
): Promise<void> {
  await this._sendText(token, chatId, text, true, replyToMessageId);
}

export async function _sendConfirmation(
  this: TelegramManager,
  token: string,
  chatId: string,
  promptText: string,
): Promise<void> {
  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: promptText,
    parse_mode: "MarkdownV2",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Confirm", callback_data: "c" },
          { text: "❌ Cancel", callback_data: "x" },
        ],
      ],
    },
  }).catch((err) => {
    log.warn("telegram sendConfirmation failed", { err: (err as Error).message });
  });
}

export async function _sendText(
  this: TelegramManager,
  token: string,
  chatId: string,
  text: string,
  useMarkdown = false,
  replyToMessageId?: number,
): Promise<void> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };
  if (useMarkdown) {
    body.parse_mode = "MarkdownV2";
  }
  if (replyToMessageId) {
    body.reply_to_message_id = replyToMessageId;
  }
  await this._sendMessage(token, body).catch((err) => {
    log.warn("telegram sendText failed", { err: (err as Error).message });
  });
}

export function _sendMessage(
  this: TelegramManager,
  token: string,
  body: Record<string, unknown>,
): Promise<TgSendMessageResult> {
  return this._apiCall<TgSendMessageResult>(token, "sendMessage", body);
}

/**
 * Multipart file upload to Telegram (sendPhoto / sendDocument). Bypasses
 * the JSON path used by sendMessage because Telegram requires
 * multipart/form-data for file uploads.
 *
 * Caption is sent with parse_mode=MarkdownV2 so workspace name and path
 * formatting survive. Telegram caps caption at 1024 chars; we trim
 * defensively to keep within that even after escapes.
 */
export async function _uploadFile(
  this: TelegramManager,
  token: string,
  method: "sendPhoto" | "sendDocument",
  chatId: string,
  fileField: "photo" | "document",
  buf: Buffer,
  filename: string,
  caption: string,
): Promise<void> {
  const fd = new FormData();
  fd.append("chat_id", chatId);
  // Buffer → Blob is fine in Node 18+; FormData accepts it.
  const blob = new Blob([new Uint8Array(buf)]);
  fd.append(fileField, blob, filename);
  if (caption) {
    fd.append("caption", caption.slice(0, 1024));
    fd.append("parse_mode", "MarkdownV2");
  }
  try {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const response = await fetch(url, {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await response.json()) as { ok?: boolean; description?: string };
    if (!response.ok || !json.ok) {
      log.warn("telegram file upload failed", {
        method,
        status: response.status,
        description: json.description,
      });
      // Best-effort caption-as-text fallback so the user still sees something
      await this._sendText(
        token,
        chatId,
        `⚠️ ${escapeMarkdown(method)} failed: \`${escapeInlineCode(json.description?.slice(0, 200) || "unknown")}\``,
        true,
      );
    }
  } catch (err) {
    log.warn("telegram file upload threw", { method, err: (err as Error).message });
    await this._sendText(token, chatId, `⚠️ Could not send file \\(network error\\)\\.`, true);
  }
}

export function _sendPhoto(
  this: TelegramManager,
  token: string,
  chatId: string,
  buf: Buffer,
  filename: string,
  caption: string,
): Promise<void> {
  return this._uploadFile(token, "sendPhoto", chatId, "photo", buf, filename, caption);
}

export function _sendDocument(
  this: TelegramManager,
  token: string,
  chatId: string,
  buf: Buffer,
  filename: string,
  caption: string,
): Promise<void> {
  return this._uploadFile(token, "sendDocument", chatId, "document", buf, filename, caption);
}

// ---------------------------------------------------------------------------
// Low-level API call (Effect-based with retry, tracing spans, and tagged errors)
// ---------------------------------------------------------------------------

export function _apiCall<T>(
  this: TelegramManager,
  token: string,
  method: string,
  body: Record<string, unknown>,
  opts: { httpTimeoutMs?: number; retry?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const httpTimeoutMs = opts.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const shouldRetry = opts.retry !== false;
  const callerSignal = opts.signal;

  const fetchEff: Effect.Effect<T, TelegramError> = Effect.gen(function* () {
    const { status, parsed, raw } = yield* Effect.tryPromise({
      try: async () => {
        const url = `https://api.telegram.org/bot${token}/${method}`;
        const timeoutSignal = AbortSignal.timeout(httpTimeoutMs);
        const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        const text = await response.text();
        let parsed: {
          ok?: boolean;
          error_code?: number;
          description?: string;
          parameters?: { retry_after?: number };
        };
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          parsed = {};
        }
        return { status: response.status, parsed: parsed as T & typeof parsed, raw: text };
      },
      catch: (e) => new TelegramNetworkError({ method, cause: e }),
    });

    // Map Telegram-level errors to tagged errors so retry policy can act on them.
    if (status === 401 || status === 403 || parsed.error_code === 401 || parsed.error_code === 403) {
      return yield* new TelegramAuthError({ method, description: parsed.description || raw.slice(0, 200) });
    }
    if (status === 429 || parsed.error_code === 429) {
      return yield* new TelegramRateLimitError({
        method,
        retryAfterSec: parsed.parameters?.retry_after ?? 1,
        description: parsed.description || raw.slice(0, 200),
      });
    }
    if (status >= 400) {
      // Includes 5xx (retryable) and other 4xx (non-retryable); the retry
      // schedule's `while` clause distinguishes them by statusCode.
      return yield* new TelegramApiError({
        method,
        statusCode: status,
        description: parsed.description || raw.slice(0, 200),
      });
    }

    return parsed as T;
  }).pipe(Effect.withSpan("Telegram.apiCall", { attributes: { method } }));

  const retryable = shouldRetry
    ? Effect.retry(fetchEff, {
        schedule: telegramRetry,
        // Retry only network errors and 5xx — auth, rate-limit, and 4xx fail fast.
        while: (err: TelegramError) =>
          err._tag === "TelegramNetworkError" || (err._tag === "TelegramApiError" && err.statusCode >= 500),
      })
    : fetchEff;

  return runEffect(
    Effect.catch(retryable, (err: TelegramError) => {
      // Translate tagged errors back to plain Errors at the boundary —
      // existing callers use try/catch and rely on Error.message.
      const message = (() => {
        switch (err._tag) {
          case "TelegramAuthError":
            return `Telegram auth failed: ${err.description}`;
          case "TelegramRateLimitError":
            return `Telegram rate limited (retry after ${err.retryAfterSec}s): ${err.description}`;
          case "TelegramApiError":
            return `Telegram API ${err.statusCode}: ${err.description}`;
          case "TelegramNetworkError":
            return `Telegram network error: ${(err.cause as Error)?.message || String(err.cause)}`;
        }
      })();
      // Deliberate aborts (settings update, shutdown, restart) come through
      // as TelegramNetworkError → "This operation was aborted". They are
      // expected control flow, not failures — keep them out of warn-level
      // logs to avoid drowning real problems in restart noise.
      if (err._tag === "TelegramNetworkError" && isAbortError(err.cause)) {
        log.debug("telegram apiCall aborted", { method });
      } else {
        log.warn("telegram apiCall failed", { method, tag: err._tag, message });
      }
      return Effect.fail(new Error(message)) as Effect.Effect<T, Error>;
    }),
    (error) => error,
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function _audit(
  this: TelegramManager,
  entry: {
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
  },
): void {
  if (!this.auditLogStore) return;
  try {
    this.auditLogStore.logEntry({
      timestamp: new Date().toISOString(),
      connectionId: "",
      chatId: entry.chatId || "",
      workspaceId: entry.workspaceId || "",
      operation: entry.operation,
      category: entry.category,
      method: entry.method || "POST",
      url: entry.url || "",
      statusCode: entry.statusCode ?? null,
      success: entry.success !== false,
      errorMessage: entry.errorMessage || null,
      durationMs: entry.durationMs ?? null,
      resourceType: entry.resourceType || "",
      resourceId: entry.resourceId || "",
      summary: entry.summary || "",
      userInitiated: entry.userInitiated || false,
    });
  } catch (err) {
    log.warn("telegram audit log failed", { err: (err as Error).message });
  }
}

export function _pruneContextMap(this: TelegramManager): void {
  const cutoff = Date.now() - MAX_CONTEXT_AGE_MS;

  if (this.contextByMessageId.size <= MAX_CONTEXT_ENTRIES) return;
  for (const [key, entry] of this.contextByMessageId) {
    if (entry.at < cutoff) {
      this.contextByMessageId.delete(key);
    }
  }
  // If still too large, remove oldest entries
  if (this.contextByMessageId.size > MAX_CONTEXT_ENTRIES) {
    const sorted = [...this.contextByMessageId.entries()].sort((a, b) => a[1].at - b[1].at);
    const toRemove = sorted.slice(0, sorted.length - MAX_CONTEXT_ENTRIES);
    for (const [key] of toRemove) {
      this.contextByMessageId.delete(key);
    }
  }
}
