import { getLogger } from "../logger.js";
import { createSecureContext } from "node:tls";
import { readFile } from "node:fs/promises";
import { Agent } from "undici";
import { errorCauseCode, JiraRequestError, type JiraRequestErrorCode } from "./jira-request-error.js";
import { describePfxFailure, type JiraRequestStage } from "./jira-transport-errors.js";
import { MAX_ERROR_BODY_BYTES, JIRA_WRITE_MIN_WINDOW_MS, callBudget, refusalLoggedAt } from "./jira-manager-support.js";
import type { JiraConnection } from "./jira-manager-support.js";
import { jiraErrorDetail } from "./jira-normalize.js";
import type { JiraManager } from "./jira-manager.js";

const log = getLogger("jira");

export async function fetchAuthenticated(
  this: JiraManager,
  connection: JiraConnection,
  url: URL,
  maxDurationMs?: number,
  maxResponseBytes = 10 * 1024 * 1024,
  tooLargeMessage = "Jira response exceeds the 10 MiB response limit.",
): Promise<Response> {
  const root = this.apiRoot(connection);
  const agile = this.agileRoot(connection);
  const allowedPath =
    url.pathname.startsWith(root.pathname) || (url.origin === agile.origin && url.pathname.startsWith(agile.pathname));
  if (url.origin !== root.origin || !allowedPath) throw new Error("Jira API request escaped the configured API root.");
  const deadlineAt = this.requestDeadline(Math.min(25_000, Math.max(1, maxDurationMs ?? 25_000)));
  let release: (() => void) | undefined;
  let dispatcher: Agent | undefined;
  let destroyDispatcher = false;
  let stage: JiraRequestStage = "acquire";
  try {
    release = await this.requestScheduler.acquire(connection.id, deadlineAt);
    stage = "auth";
    const headers = await this.untilDeadline(this.authHeaders(connection), deadlineAt);
    stage = "connect";
    dispatcher = await this.createDispatcher(connection);
    stage = "read";
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchReadResponse(
        url,
        headers,
        deadlineAt,
        maxResponseBytes,
        tooLargeMessage,
        dispatcher,
      );
      if (response.status === 429 && attempt < 2) {
        const backoff = this.retryAfter(response.headers.get("retry-after"), attempt);
        if (backoff >= deadlineAt - Date.now())
          throw new JiraRequestError(
            "rate-limited",
            "Jira rate limit reached. Try again shortly.",
            this.retryAfterHeader(response.headers.get("retry-after")),
            429,
          );
        await this.delayWithinDeadline(backoff, deadlineAt);
        continue;
      }
      const checked = await this.checkResponse(response);
      this.noteSuccess(connection);
      return checked;
    }
  } catch (error) {
    destroyDispatcher = true;
    throw this.failRequest(connection, error, stage, url);
  } finally {
    if (destroyDispatcher) await dispatcher?.destroy().catch(() => undefined);
    else await dispatcher?.close().catch(() => dispatcher?.destroy());
    release?.();
  }
}

export async function fetchReadResponse(
  this: JiraManager,
  url: URL,
  headers: Headers,
  deadlineAt: number,
  maxResponseBytes = 10 * 1024 * 1024,
  tooLargeMessage = "Jira response exceeds the 10 MiB response limit.",
  dispatcher?: Agent,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
  try {
    const response = await this.untilDeadline(
      this.fetchImpl(url, {
        headers,
        redirect: "error",
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      } as RequestInit),
      deadlineAt,
      () => controller.abort(),
    );
    if (!response.body)
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const part = await this.untilDeadline(reader.read(), deadlineAt, () => controller.abort());
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxResponseBytes) {
          void reader.cancel().catch(() => undefined);
          throw new JiraRequestError("unsupported", tooLargeMessage);
        }
        chunks.push(part.value);
      }
    } catch (error) {
      controller.abort();
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* An aborted read can still be settling; its controller owns the stream now. */
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function untilDeadline<T>(
  this: JiraManager,
  promise: Promise<T>,
  deadlineAt: number,
  onTimeout?: () => void,
): Promise<T> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    throw new Error("Jira request deadline exceeded.");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error("Jira request deadline exceeded."));
        }, remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `now + ownMs`, cut to the caller's `withinJiraCallBudget`; refused unsent when less than `minimumMs` is left. */
export function requestDeadline(this: JiraManager, ownMs: number, minimumMs = 1): number {
  const own = Date.now() + ownMs;
  const budget = callBudget.getStore();
  if (!budget?.open) return own;
  if (budget.deadlineAt - Date.now() < minimumMs)
    throw this.notSentError("network", "Jira did not answer in time; nothing more was sent. Try again.");
  return Math.min(own, budget.deadlineAt);
}

export function remainingBudget(this: JiraManager, deadlineAt: number): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new JiraRequestError("network", "Jira request exceeded its time limit.");
  return remaining;
}

export async function delayWithinDeadline(this: JiraManager, delayMs: number, deadlineAt: number): Promise<void> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0 || delayMs >= remaining) throw new Error("Jira request deadline exceeded during retry delay.");
  await this.untilDeadline(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), deadlineAt);
}

/** Jira's own wait, or undefined when it sent none: callers must not mistake a local default for Jira's word. */
export function retryAfterHeader(this: JiraManager, value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(parsed) ? Math.min(10 * 60_000, Math.max(0, parsed)) : undefined;
}

export function retryAfter(this: JiraManager, value: string | null, attempt: number): number {
  return this.retryAfterHeader(value) ?? Math.min(15_000, 500 * 2 ** attempt);
}

export async function sendWrite(
  this: JiraManager,
  connection: JiraConnection,
  path: string,
  body: unknown,
  method: "POST" | "PUT" = "POST",
): Promise<void> {
  const url = new URL(path.replace(/^\//, ""), this.apiRoot(connection));
  const root = this.apiRoot(connection);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname))
    throw new JiraRequestError(
      "configuration-incomplete",
      "The Jira write was refused because it points outside the configured Jira API.",
      undefined,
      undefined,
      { notSent: true },
    );
  const deadlineAt = this.requestDeadline(25_000, JIRA_WRITE_MIN_WINDOW_MS);
  let release: (() => void) | undefined;
  let dispatcher: Agent | undefined;
  let destroyDispatcher = false;
  let stage: JiraRequestStage = "acquire";
  try {
    release = await this.requestScheduler.acquire(connection.id, deadlineAt);
    stage = "auth";
    const headers = await this.untilDeadline(this.authHeaders(connection), deadlineAt);
    stage = "connect";
    dispatcher = await this.createDispatcher(connection);
    stage = "read";
    headers.set("Content-Type", "application/json");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    try {
      const response = await this.untilDeadline(
        this.fetchImpl(url, {
          method,
          headers,
          body: JSON.stringify(body),
          redirect: "error",
          signal: controller.signal,
          ...(dispatcher ? { dispatcher } : {}),
        } as RequestInit),
        deadlineAt,
        () => controller.abort(),
      );
      await this.checkResponse(response);
      await response.body?.cancel().catch(() => undefined);
      this.noteSuccess(connection);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    destroyDispatcher = true;
    throw this.failRequest(connection, error, stage, url, "Jira write request failed or exceeded its time limit.");
  } finally {
    if (destroyDispatcher) await dispatcher?.destroy().catch(() => undefined);
    else await dispatcher?.close().catch(() => dispatcher?.destroy());
    release?.();
  }
}

export async function authHeaders(this: JiraManager, connection: JiraConnection): Promise<Headers> {
  const headers = new Headers({ Accept: "application/json" });
  if (connection.auth.kind === "dc-apim") {
    if (connection.deployment !== "data-center" || !connection.auth.secretRef)
      throw this.notSentError("configuration-incomplete", "Jira API gateway configuration is invalid.");
    const key = this.credentialStore.getSecret(connection.auth.secretRef);
    const name = connection.subscriptionHeaderName || "Ocp-Apim-Subscription-Key";
    if (!key)
      throw this.notSentError(
        "credential-missing",
        "Jira API gateway credentials are missing. Reconnect this Jira connection.",
      );
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name))
      throw this.notSentError(
        "configuration-incomplete",
        "The Jira API gateway header name is invalid. Edit this connection.",
      );
    headers.set(name, key);
  } else if (connection.auth.kind === "dc-pat") {
    if (connection.deployment !== "data-center" || !connection.auth.secretRef)
      throw this.notSentError("configuration-incomplete", "Data Center PAT configuration is invalid.");
    const token = this.credentialStore.getSecret(connection.auth.secretRef);
    if (!token) throw this.notSentError("credential-missing", "Jira PAT is missing. Reconnect this Jira connection.");
    headers.set("Authorization", `Bearer ${token}`);
  } else if (connection.auth.kind === "cloud-api-token") {
    const email = connection.auth.email?.trim();
    if (connection.deployment !== "cloud" || !connection.auth.secretRef || !email)
      throw this.notSentError("configuration-incomplete", "Jira Cloud API token configuration is invalid.");
    const token = this.credentialStore.getSecret(connection.auth.secretRef);
    if (!token)
      throw this.notSentError("credential-missing", "Jira API token is missing. Reconnect this Jira connection.");
    headers.set("Authorization", `Basic ${Buffer.from(`${email}:${token}`, "utf8").toString("base64")}`);
  } else {
    throw this.notSentError("configuration-incomplete", "Jira connection configuration is invalid.");
  }
  return headers;
}

export function notSentError(this: JiraManager, code: JiraRequestErrorCode, message: string): JiraRequestError {
  return new JiraRequestError(code, message, undefined, undefined, { notSent: true });
}

export async function createDispatcher(this: JiraManager, connection: JiraConnection): Promise<Agent | undefined> {
  if (connection.auth.kind !== "dc-apim") return undefined;
  if (!connection.clientCertificatePath) {
    if (connection.auth.passphraseRef)
      throw new JiraRequestError(
        "configuration-incomplete",
        "The saved client certificate file is missing. Edit this connection and choose its PFX/P12 file again. Enter its password again if required.",
      );
    return undefined;
  }
  let pfx: Buffer;
  try {
    pfx = await readFile(connection.clientCertificatePath);
  } catch (error) {
    throw (
      describePfxFailure(error) ??
      new JiraRequestError(
        "certificate-invalid",
        "The client certificate file could not be read. Edit this connection and choose its PFX/P12 file again.",
        undefined,
        undefined,
        { cause: error, notSent: true },
      )
    );
  }
  const passphrase = connection.auth.passphraseRef
    ? this.credentialStore.getSecret(connection.auth.passphraseRef) || undefined
    : undefined;
  try {
    createSecureContext({ pfx, ...(passphrase ? { passphrase } : {}) });
  } catch (error) {
    const failure =
      describePfxFailure(error) ??
      new JiraRequestError(
        "certificate-invalid",
        "The client certificate could not be loaded. Check the PFX/P12 file and its password.",
        undefined,
        undefined,
        { cause: error, notSent: true },
      );
    log.warn("jira client certificate could not be loaded", {
      connectionId: connection.id,
      errCode: errorCauseCode(error),
    });
    throw failure;
  }
  return new Agent({ connect: { pfx, ...(passphrase ? { passphrase } : {}) } });
}

export async function checkResponse(this: JiraManager, response: Response): Promise<Response> {
  if (response.ok) return response;
  const bodyText = await this.readBoundedBody(response);
  const detail = jiraErrorDetail(bodyText);
  const status = response.status;
  if (status === 401)
    throw new JiraRequestError("auth-expired", "Jira rejected this connection. Sign in again.", undefined, 401, {
      detail: detail.message,
    });
  if (status === 403)
    throw new JiraRequestError(
      "permission-denied",
      "This Jira account does not have permission for that data.",
      undefined,
      403,
      { detail: detail.message },
    );
  if (status === 404)
    throw new JiraRequestError("not-found", "Jira could not find the requested issue or resource.", undefined, 404, {
      detail: detail.message,
    });
  if (status === 429)
    throw new JiraRequestError(
      "rate-limited",
      "Jira rate limit reached. Try again shortly.",
      this.retryAfterHeader(response.headers.get("retry-after")),
      429,
    );
  if (status === 400) {
    const normalized = detail.raw.replace(/[’‘]/g, "'").toLowerCase();
    if (
      normalized.includes("the backlog is not available on kanban boards") ||
      normalized.includes("the board doesn't support sprints")
    )
      throw new JiraRequestError("unsupported", "This Jira board does not support the requested view.", undefined, 400);
  }
  if (detail.fields.length || detail.message) {
    const throttleKey = `${status}:${detail.fields.join(",")}`;
    const at = Date.now();
    if (at - (refusalLoggedAt.get(throttleKey) ?? 0) >= 60_000) {
      if (refusalLoggedAt.size > 200) refusalLoggedAt.clear();
      refusalLoggedAt.set(throttleKey, at);
      log.warn("jira refused a request", {
        status,
        fields: detail.fields.slice(0, 10),
        messages: detail.messageCount,
      });
    }
  }
  throw new JiraRequestError(
    status >= 500 ? "network" : "unknown",
    `Jira request failed (${status})${detail.message ? `: ${detail.message}` : "."}`,
    undefined,
    status,
    { detail: detail.message },
  );
}

/** At most a few KiB of an error body, read BEFORE the stream is dropped; never more, never an exception. */
export async function readBoundedBody(this: JiraManager, response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
      total += part.value.byteLength;
    }
  } catch {
    /* A broken body only costs the explanation. */
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
    .subarray(0, MAX_ERROR_BODY_BYTES)
    .toString("utf8");
}
