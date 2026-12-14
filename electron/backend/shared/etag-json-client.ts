/// <reference types="node" />
import { createHash } from "node:crypto";

/**
 * Shared ETag-caching JSON HTTP client, factored out of azure-devops-api.ts
 * and github-api.ts. Both providers implemented an (almost) identical
 * ~110-line requestJson: the same ETag cache with the same max-size LRU
 * eviction, the same 304-replay logic (including the fix that re-issues a
 * request once, without If-None-Match, when a 304 arrives for a cache entry
 * that was evicted mid-flight), the same error-text parsing, and the same
 * audit-logging scaffolding.
 *
 * They differ only in:
 *   - how request headers are built (Basic vs Bearer auth, Accept header,
 *     provider-specific headers like GitHub's X-GitHub-Api-Version)
 *   - the error-message prefix/shape (Azure DevOps vs GitHub error bodies)
 *   - whether a 204 response means "no content" (GitHub) or never happens
 *     (Azure)
 *
 * Azure's requestText (build logs are plain text, not JSON) shares the same
 * HTTP-call + audit-logging scaffolding as requestJson, differing only in
 * how the response body is parsed and in having no ETag cache.
 */

export interface AuditClassification {
  operation: string;
  category: "read" | "write";
  resourceType: string;
}

export interface EtagJsonAuditEntry {
  method: string;
  url: string;
  statusCode: number;
  success: boolean;
  durationMs: number;
  errorMessage?: string;
  /** Only set when the client is configured with `requestIdHeader` and the response carried that header. */
  requestId?: string;
  classification?: AuditClassification;
}

export type EtagJsonAuditLogger = (entry: EtagJsonAuditEntry) => void;

interface EtagCacheEntry {
  etag: string;
  data: unknown;
  headers: Headers;
  scope?: string;
}

/** What `requestJsonWithMeta` returns: the parsed body plus the response status and headers (pagination, rate limits). */
export interface EtagJsonResponse {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: provider JSON is open-ended
  data: any;
  status: number;
  headers: Headers;
}

/** Every response the client receives (also errors and 304), before it is interpreted. */
export interface EtagJsonResponseInfo<TOptions> {
  method: string;
  url: string;
  status: number;
  headers: Headers;
  options: TOptions;
}

/** Shape every provider's request-options type must satisfy. */
export interface EtagJsonRequestOptions {
  auditClassification?: AuditClassification;
  auditResponseHasError?: (data: unknown) => boolean;
  /** Turn a successful (2xx) response into a thrown error, e.g. a provider that reports failures in the body. */
  successResponseError?: (response: Response, data: unknown) => Error | undefined;
  method?: string;
  body?: unknown;
  /** Send a multipart body without JSON encoding or a caller-supplied Content-Type boundary. */
  bodyType?: "json" | "form-data";
  headers?: Record<string, string>;
  cacheScope?: string;
  signal?: AbortSignal;
  onLink?(link: string | null): void;
}

export interface EtagJsonClientConfig<TOptions extends EtagJsonRequestOptions> {
  /** Full header set for a JSON request: auth + Accept/Content-Type + any extra headers from options.headers. */
  buildJsonHeaders(options: TOptions): Record<string, string>;
  /** Full header set for a plain-text request. Only required if the provider uses requestText. */
  buildTextHeaders?(options: TOptions): Record<string, string>;
  /** Prefix used in thrown error messages: "${errorPrefix} request failed (${status}): ${message}". */
  errorPrefix: string;
  /** Pull a message out of a parsed JSON error body; return `fallback` if nothing usable is found. */
  extractErrorMessage(parsedBody: unknown, fallback: string): string;
  /** GitHub returns 204 No Content for some endpoints; Azure never does. */
  treatNoContentAsNull?: boolean;
  auditLogger?: EtagJsonAuditLogger;
  maxCacheSize?: number;
  /**
   * Identity the ETag cache entry belongs to (connection id + token generation, ...). The cache key is
   * built from this scope, the request's `cacheScope` option, the method, the URL and the `Accept` header,
   * so two connections (or two tokens) that read the same URL never replay each other's cached body.
   * Optional: without it the scope is a hash of the request's `Authorization` header, which keeps the old
   * providers token-scoped without any change on their side.
   */
  cacheScope?(options: TOptions): string;
  /** Called with the status and headers of every response. Must not throw (a throw is swallowed). */
  onResponse?(info: EtagJsonResponseInfo<TOptions>): void;
  /** Build the error thrown for a non-2xx/304 response. Default: `new Error("${errorPrefix} request failed (...)")`. */
  createError?(info: EtagJsonResponseInfo<TOptions> & { message: string }): Error;
  /** Like `createError`, for providers that only need the response and the parsed message. `createError` wins. */
  createHttpError?(response: Response, message: string): Error;
  /** Response header whose value is copied to the audit entry as `requestId`. */
  requestIdHeader?: string;
  redirect?: NonNullable<Parameters<typeof globalThis.fetch>[1]>["redirect"];
}

const MAX_HTML_ERROR_TEXT_LENGTH = 500;

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function looksLikeHtml(response: Response, text: string): boolean {
  const contentType = typeof response.headers?.get === "function" ? response.headers.get("content-type") || "" : "";
  return /text\/html/i.test(contentType) || /^\s*<(!doctype|html)\b/i.test(text);
}

/** A proxy or IIS error page as the text a person would read on it, without markup, styles or head. */
function htmlToText(html: string): string {
  const text = html
    .slice(0, 64 * 1024)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(head|style|script)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
      if (code[0] !== "#") return HTML_ENTITIES[code.toLowerCase()] ?? entity;
      const point = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
  return text.length > MAX_HTML_ERROR_TEXT_LENGTH
    ? `${text.slice(0, MAX_HTML_ERROR_TEXT_LENGTH - 1).trimEnd()}…`
    : text;
}

/** Short, non-reversible tag of a secret-bearing header value; keeps tokens out of cache keys. */
function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function createEtagJsonClient<TOptions extends EtagJsonRequestOptions>(
  fetchImpl: typeof globalThis.fetch,
  config: EtagJsonClientConfig<TOptions>,
) {
  const {
    buildJsonHeaders,
    buildTextHeaders,
    errorPrefix,
    extractErrorMessage,
    treatNoContentAsNull = false,
    auditLogger,
    maxCacheSize = 200,
    cacheScope,
    onResponse,
    createError,
    createHttpError,
    requestIdHeader,
    redirect,
  } = config;

  const etagCache = new Map<string, EtagCacheEntry>();

  // Only the latest GET may change its validator. Clearing a connection also
  // revokes reads whose response has not yet reached the cache.
  const writers = new Map<string, { scope?: string }>();

  function clearCacheScope(scope: string): void {
    for (const [key, owner] of writers) {
      if (owner.scope === scope) writers.delete(key);
    }
    for (const [key, entry] of etagCache) {
      if (entry.scope === scope) etagCache.delete(key);
    }
  }

  function logAudit(entry: EtagJsonAuditEntry): void {
    if (!auditLogger) return;
    try {
      auditLogger(entry);
    } catch {}
  }

  async function parseErrorMessage(response: Response): Promise<string> {
    const text = await response.text().catch(() => "");
    let message = text || response.statusText;
    try {
      const parsed = JSON.parse(text);
      message = extractErrorMessage(parsed, message);
    } catch {
      if (looksLikeHtml(response, text)) message = htmlToText(text) || response.statusText;
    }
    return message;
  }

  function notifyResponse(info: EtagJsonResponseInfo<TOptions>): void {
    if (!onResponse) return;
    try {
      onResponse(info);
    } catch {}
  }

  function readHeader(response: Response, name: string): string | undefined {
    return typeof response.headers?.get === "function" ? response.headers.get(name) || undefined : undefined;
  }

  async function requestJsonWithMeta(
    url: string,
    options: TOptions = {} as TOptions,
    retryOwner?: { scope?: string },
  ): Promise<EtagJsonResponse> {
    const startTime = Date.now();
    const method = (options.method || "GET").toUpperCase();
    let statusCode = 0;
    let requestId: string | undefined;
    const audit = (entry: EtagJsonAuditEntry) =>
      logAudit({
        ...entry,
        ...(requestId && { requestId }),
        ...(options.auditClassification && { classification: options.auditClassification }),
      });

    const requestHeaders = buildJsonHeaders(options);

    // The cache key carries the identity the entry was fetched for, so another connection or token that
    // reads the same URL can neither receive this body on a 304 nor reuse this ETag. `Accept` is part of
    // the key because the same URL can serve different media types.
    let cacheKey: string | undefined;
    if (method === "GET") {
      const headerValue = (wanted: string) =>
        Object.entries(requestHeaders).find(([name]) => name.toLowerCase() === wanted)?.[1];
      const authorization = headerValue("authorization");
      const scope = cacheScope ? cacheScope(options) : authorization ? fingerprint(authorization) : "";
      cacheKey = createHash("sha256")
        .update(JSON.stringify([scope, options.cacheScope, method, url, headerValue("accept")]))
        .digest("hex");
    }
    const owner = retryOwner ?? { scope: options.cacheScope };
    const cached = cacheKey && !retryOwner ? etagCache.get(cacheKey) : undefined;
    if (cached) requestHeaders["If-None-Match"] = cached.etag;
    if (cacheKey && !retryOwner) writers.set(cacheKey, owner);

    let retrying = false;
    try {
      options.signal?.throwIfAborted();
      const response = await fetchImpl(url, {
        method,
        headers: requestHeaders,
        body:
          options.body == null
            ? undefined
            : options.bodyType === "form-data"
              ? (options.body as RequestInit["body"])
              : JSON.stringify(options.body),
        ...(options.signal && { signal: options.signal }),
        ...(redirect && { redirect }),
      });
      options.signal?.throwIfAborted();

      statusCode = response.status;
      if (requestIdHeader) requestId = readHeader(response, requestIdHeader);
      const link = response.headers?.get?.("link") ?? null;
      notifyResponse({ method, url, status: response.status, headers: response.headers, options });

      // Return cached response on 304 Not Modified
      if (response.status === 304 && method === "GET") {
        if (cached && cacheKey && etagCache.get(cacheKey) === cached) {
          audit({ method, url, statusCode: 304, success: true, durationMs: Date.now() - startTime });
          options.onLink?.(link ?? cached.headers?.get?.("link") ?? null);
          return { data: cached.data, status: 304, headers: cached.headers };
        }

        // The cache entry was evicted (LRU eviction under concurrent requests)
        // between sending If-None-Match and this 304 arriving, so there's
        // nothing to return. Re-issue the same request once without
        // If-None-Match to force a full response with a real body.
        if (!retryOwner) {
          audit({ method, url, statusCode: 304, success: true, durationMs: Date.now() - startTime });
          retrying = true;
          return requestJsonWithMeta(url, options, owner);
        }
      }

      if (!response.ok && response.status !== 304) {
        const message = await parseErrorMessage(response);
        const rateLimited =
          response.headers?.get?.("x-ratelimit-remaining") === "0" || Boolean(response.headers?.get?.("retry-after"));
        if (
          cacheKey &&
          writers.get(cacheKey) === owner &&
          (response.status === 401 || response.status === 404 || (response.status === 403 && !rateLimited))
        ) {
          etagCache.delete(cacheKey);
        }
        const info = { method, url, status: response.status, headers: response.headers, options, message };
        throw (
          createError?.(info) ??
          createHttpError?.(response, message) ??
          new Error(`${errorPrefix} request failed (${response.status}): ${message}`)
        );
      }

      // Some endpoints (GitHub) return 204 No Content
      if (treatNoContentAsNull && response.status === 204) {
        audit({ method, url, statusCode, success: true, durationMs: Date.now() - startTime });
        return { data: null, status: response.status, headers: response.headers };
      }

      const data = await response.json();
      options.signal?.throwIfAborted();
      const bodyError = options.successResponseError?.(response, data);
      if (bodyError) {
        if (cacheKey && writers.get(cacheKey) === owner) etagCache.delete(cacheKey);
        throw bodyError;
      }

      // Cache ETag for GET responses
      if (cacheKey && writers.get(cacheKey) === owner) {
        const etag = typeof response.headers?.get === "function" ? response.headers.get("etag") : null;
        if (etag) {
          // Evict oldest entries if cache grows too large
          if (!etagCache.has(cacheKey) && etagCache.size >= maxCacheSize) {
            const firstKey = etagCache.keys().next().value;
            etagCache.delete(firstKey!);
          }
          etagCache.set(cacheKey, { etag, data, headers: response.headers, scope: options.cacheScope });
        } else {
          etagCache.delete(cacheKey);
        }
      }

      audit({
        method,
        url,
        statusCode,
        success: options.auditResponseHasError?.(data) !== true,
        durationMs: Date.now() - startTime,
      });
      options.onLink?.(link);
      return { data, status: response.status, headers: response.headers };
    } catch (err) {
      audit({
        method,
        url,
        statusCode,
        success: false,
        errorMessage: (err as Error).message,
        durationMs: Date.now() - startTime,
        requestId,
      });
      throw err;
    } finally {
      if (!retrying && cacheKey && writers.get(cacheKey) === owner) writers.delete(cacheKey);
    }
  }

  // MIGRATION-EXEMPT: mirrors github-api.ts's pre-refactor Promise<any> — GitHub's
  // higher-level methods read response properties (e.g. `result?.items`) without a
  // cast, so this can't be narrowed to `unknown` without touching every call site.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function requestJson(url: string, options: TOptions = {} as TOptions): Promise<any> {
    return (await requestJsonWithMeta(url, options)).data;
  }

  // Plain-text fetch (e.g. Azure build logs). Audited like requestJson, but no
  // ETag cache — logs are large and fetched on explicit user action.
  async function requestText(url: string, options: TOptions = {} as TOptions): Promise<string> {
    if (!buildTextHeaders) {
      throw new Error(`${errorPrefix}: requestText is not configured for this client (no buildTextHeaders supplied).`);
    }
    const startTime = Date.now();
    let statusCode = 0;
    const requestHeaders = buildTextHeaders(options);
    try {
      const response = await fetchImpl(url, { method: "GET", headers: requestHeaders });
      statusCode = response.status;
      if (!response.ok) {
        const message = await parseErrorMessage(response);
        throw new Error(`${errorPrefix} request failed (${response.status}): ${message}`);
      }
      const body = await response.text();
      logAudit({ method: "GET", url, statusCode, success: true, durationMs: Date.now() - startTime });
      return body;
    } catch (err) {
      logAudit({
        method: "GET",
        url,
        statusCode,
        success: false,
        errorMessage: (err as Error).message,
        durationMs: Date.now() - startTime,
      });
      throw err;
    }
  }

  return { requestJson, requestJsonWithMeta, requestText, clearCacheScope };
}
