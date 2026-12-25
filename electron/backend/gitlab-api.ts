/**
 * GitLab REST v4 client — raw fetch over the shared ETag/audit client, no GraphQL (plan §5.1).
 *
 *   createGitLabApi(fetchImpl, { auditLogger }) → the methods below
 *
 * Auth: `PRIVATE-TOKEN: <pat>`. Every method takes `connection` (only `id` and the backend-derived
 * `apiBaseUrl` are read) and the token, which the caller reads from the credential store; this module
 * never stores a token, writes one to the audit log or sends one to a host other than the API origin.
 *
 * METHODS (all `async`; `connection` and `token` are always the first two arguments, so only the rest is shown)
 *   Transport   requestJson(connection, token, path, opts?) → { data, status, headers }
 *               requestAllPages(connection, token, path, { query?, maxPages? }) → { items, partial, pages }
 *               getRateLimitState(connection) · resetRateLimit(connection)
 *   Identity    getCurrentUser() · getTokenSelf() → info | null · getMetadata() → { version, revision?, enterprise?, plan?, source }
 *   Inbox       listMergeRequests({ scope?: "created_by_me"|"assigned_to_me", reviewerId?, state?, updatedAfter?, search?, maxPages? })
 *   MR          getMergeRequest(projectId, iid, opts?) · listReviewers · getApprovals · getApprovalState · probeApprovalState
 *               listCommits · listVersions · getVersion(versionId) · listDiffs({ maxPages? })
 *   Threads     listDiscussions · createDiscussion({ body, position? }) · replyToDiscussion(discussionId, body)
 *               setDiscussionResolved(discussionId, resolved) · updateNote(noteId, body) · deleteNote(noteId)
 *   Drafts      createDraftNote({ note, position?, inReplyToDiscussionId?, resolveDiscussion? }) · listDraftNotes
 *               deleteDraftNote(draftId) · bulkPublishDraftNotes({ ids?, note?, reviewerState? })
 *   Decision    approveMergeRequest({ sha? }) · unapproveMergeRequest
 *   Actions     mergeMergeRequest(projectId, iid, opts) · cancelAutoMerge(projectId, iid, variant) · updateMergeRequest(projectId, iid, fields)
 *               rebaseMergeRequest(projectId, iid, opts?)
 *   CI          listMergeRequestPipelines(projectId, iid) · getPipeline(projectId, pipelineId) · listPipelineJobs(projectId, pipelineId)
 *               getJob(projectId, jobId) · retryJob · cancelJob · retryPipeline(projectId, pipelineId) · cancelPipeline(projectId, pipelineId)
 *               listCommitStatuses(projectId, sha) · readJobTrace(projectId, jobId, { maxBytes?, signal?, timeoutMs? })
 *   Repos       listProjects({ search?, membership?, minAccessLevel?, maxPages? }) · getProject(idOrPath)
 *               listBranches(projectId, { search?, maxPages? }) · createMergeRequest(projectId, input)
 *
 * Errors are `GitLabRequestError` (status, kind, requestId?, retryAfterMs?). Error BODIES are shown to the
 * user via `message` but never reach the audit log: the audit sink only receives type, URL, status, duration
 * and request id.
 */
import { createHash } from "node:crypto";
import {
  createEtagJsonClient,
  type EtagJsonAuditEntry,
  type EtagJsonRequestOptions,
  type EtagJsonResponse,
} from "./shared/etag-json-client.js";
import { GITLAB_JOB_LOG_DEFAULT_MAX_BYTES } from "../shared/gitlab-types.js";
import { stripTerminalControl } from "./gitlab-utils.js";
import { gitLabIssueAttachmentMaxBytes } from "../shared/gitlab-issues.js";
import { githubAttachmentTypeInfo, sniffGitHubAttachmentType } from "../shared/github-issue-attachments.js";
import { validGitLabIssueUploadName, type GitLabIssueUpload } from "./gitlab-issue-attachments.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type GitLabRequestErrorKind =
  "auth" | "forbidden" | "not-found" | "conflict" | "rate-limit" | "server" | "network" | "unknown";

/** Status → kind. 405/412/422 stay `unknown`: callers read `status` (405 = merge train, 422 = cannot merge). */
export function classifyGitLabStatus(status: number): GitLabRequestErrorKind {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limit";
  if (status >= 500) return "server";
  if (status === 0) return "network";
  return "unknown";
}

export class GitLabRequestError extends Error {
  readonly status: number;
  readonly kind: GitLabRequestErrorKind;
  /** From `X-Request-Id` (header name unverified: empty when the server does not send it). */
  readonly requestId?: string;
  /** For `rate-limit`: how long GitLab asked us to wait. */
  readonly retryAfterMs?: number;
  /** The server's own message, without the "GitLab request failed" framing. */
  readonly detail: string;

  constructor(init: {
    status: number;
    kind?: GitLabRequestErrorKind;
    message: string;
    /** The server's own message when `message` adds framing around it. */
    detail?: string;
    requestId?: string;
    retryAfterMs?: number;
  }) {
    super(init.message);
    this.name = "GitLabRequestError";
    this.status = init.status;
    this.kind = init.kind ?? classifyGitLabStatus(init.status);
    this.requestId = init.requestId;
    this.retryAfterMs = init.retryAfterMs;
    this.detail = init.detail ?? init.message;
  }
}

export function isGitLabRequestError(error: unknown): error is GitLabRequestError {
  return error instanceof GitLabRequestError;
}

function flattenMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flattenMessage).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, inner]) => `${key}: ${flattenMessage(inner)}`)
      .join("; ");
  }
  return value == null ? "" : String(value);
}

/** GitLab answers with `{message}`, `{message: {field: [..]}}`, `{error, error_description}` or `{errors: []}`. */
function extractGitLabErrorMessage(parsed: unknown, fallback: string): string {
  const body = parsed as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return fallback;
  const text =
    flattenMessage(body.message) ||
    [flattenMessage(body.error), flattenMessage(body.error_description)].filter(Boolean).join(": ") ||
    flattenMessage(body.errors);
  return text || fallback;
}

const AUDIT_STATUS_TEXT: Record<number, string> = {
  0: "network error",
  304: "not modified",
};

/** The audit trail never carries a response body, so an error row says only what the status means. */
function auditSafeMessage(statusCode: number): string {
  // eslint-disable-next-line security/detect-object-injection -- numeric key of a fixed record
  return AUDIT_STATUS_TEXT[statusCode] ?? `GitLab ${classifyGitLabStatus(statusCode)} (HTTP ${statusCode})`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The two connection fields the client reads. `apiBaseUrl` is derived by the backend (`deriveApiBaseUrl`). */
export interface GitLabApiConnection {
  id?: string;
  apiBaseUrl: string;
}

export interface GitLabRateLimitState {
  limit: number | null;
  remaining: number | null;
  /** Epoch ms at which the quota resets, when the server said so. */
  resetAt: number | null;
  /** Epoch ms before which no request is sent (set by a 429 or by `remaining === 0`). */
  blockedUntil: number | null;
  updatedAt: number;
}

export interface GitLabAuditEntry extends EtagJsonAuditEntry {}

export interface CreateGitLabApiOptions {
  auditLogger?: (entry: GitLabAuditEntry) => void;
  /** Longest pause the client sleeps through for rate limiting; a longer wait throws `rate-limit` instead. Default 10 s. */
  maxRateLimitWaitMs?: number;
  /** Page cap of `requestAllPages` when the caller gives none. Default 10. */
  defaultMaxPages?: number;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

interface RequestOptions extends EtagJsonRequestOptions {
  token?: string;
  /** Pacing / cache scope key of the connection. */
  scopeKey?: string;
}

export interface RequestJsonOptions {
  method?: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  bodyType?: "json" | "form-data";
}

type QueryValue = string | number | boolean | null | undefined | Array<string | number>;

export interface PagedResult<T = any> {
  items: T[];
  /** The page cap (or a foreign `Link`) stopped the walk before the last page. */
  partial: boolean;
  pages: number;
  nextPage?: number;
}

export interface GitLabPosition {
  position_type: "text";
  base_sha: string;
  start_sha: string;
  head_sha: string;
  old_path: string;
  new_path: string;
  old_line?: number;
  new_line?: number;
  line_range?: unknown;
}

export interface GitLabJobTrace {
  /** The tail of the log, terminal control sequences removed. */
  text: string;
  truncated: boolean;
  totalBytes: number | null;
  /** 404 on a job that exists: the log was erased or expired. */
  expired?: boolean;
  /** The read hit its time limit; `text` is the tail of what had arrived (`totalBytes` is then only what was read). */
  timedOut?: boolean;
}

const DEFAULT_PER_PAGE = 100;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 30_000;
const MAX_REDIRECTS = 3;
const TRACE_TIMEOUT_MS = 30_000;
const TRACE_HARD_CAP_BYTES = 128 * 1024 * 1024;
const MIN_TRACE_BYTES = 1024;
const MAX_TRACE_BYTES = 8 * 1024 * 1024;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function fingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

function positiveInt(value: unknown, label: string): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`Invalid GitLab ${label}: ${String(value)}`);
  }
  return number;
}

function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) for (const item of value) params.append(`${key}[]`, String(item));
    else params.append(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** Same origin AND the path stays under the API prefix — the guard on every URL taken from a response. */
export function isUnderApiBase(candidate: string, apiBaseUrl: string): boolean {
  try {
    const url = new URL(candidate);
    const base = new URL(apiBaseUrl);
    if (url.origin !== base.origin) return false;
    const prefix = base.pathname.replace(/\/+$/, "");
    return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
  } catch {
    return false;
  }
}

function parseNextLink(header: string | null | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (match) return match[1];
  }
  return null;
}

function parseRetryAfterMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const resetAt = parseResetAt(headers, now);
  return resetAt === null ? undefined : Math.max(0, resetAt - now);
}

/** `RateLimit-ResetTime` is a date; `RateLimit-Reset` is epoch seconds (or seconds-from-now). Which exists is unverified, so both are read. */
function parseResetAt(headers: Headers, now: number): number | null {
  const resetTime = headers.get("ratelimit-resettime");
  if (resetTime) {
    const date = Date.parse(resetTime);
    if (Number.isFinite(date)) return date;
  }
  const reset = headers.get("ratelimit-reset");
  if (reset) {
    const value = Number(reset);
    if (Number.isFinite(value) && value >= 0) return value > 1e9 ? value * 1000 : now + value * 1000;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createGitLabApi(fetchImpl: typeof globalThis.fetch, options: CreateGitLabApiOptions = {}) {
  const maxRateLimitWaitMs = options.maxRateLimitWaitMs ?? 10_000;
  const defaultMaxPages = options.defaultMaxPages ?? 10;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const auditLogger = options.auditLogger;

  const pacing = new Map<string, GitLabRateLimitState>();

  function recordRateLimit(key: string, headers: Headers, status: number): void {
    if (typeof headers?.get !== "function") return;
    const at = now();
    const remainingText = headers.get("ratelimit-remaining");
    const limitText = headers.get("ratelimit-limit");
    const previous = pacing.get(key);
    const remaining = remainingText !== null && remainingText !== "" ? Number(remainingText) : null;
    const resetAt = parseResetAt(headers, at);
    const state: GitLabRateLimitState = {
      limit:
        limitText !== null && limitText !== "" && Number.isFinite(Number(limitText))
          ? Number(limitText)
          : (previous?.limit ?? null),
      remaining: remaining !== null && Number.isFinite(remaining) ? remaining : (previous?.remaining ?? null),
      resetAt: resetAt ?? previous?.resetAt ?? null,
      blockedUntil: previous?.blockedUntil && previous.blockedUntil > at ? previous.blockedUntil : null,
      updatedAt: at,
    };
    if (status === 429) {
      state.blockedUntil = at + (parseRetryAfterMs(headers, at) ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
    } else if (state.remaining !== null && state.remaining <= 0 && state.resetAt !== null && state.resetAt > at) {
      state.blockedUntil = state.resetAt;
    }
    pacing.set(key, state);
  }

  async function pace(key: string, signal?: AbortSignal): Promise<void> {
    const blockedUntil = pacing.get(key)?.blockedUntil ?? 0;
    const wait = blockedUntil - now();
    if (wait <= 0) return;
    if (wait > maxRateLimitWaitMs) throw rateLimitError(wait);
    await sleep(wait, signal);
  }

  function rateLimitError(retryAfterMs: number, requestId?: string): GitLabRequestError {
    return new GitLabRequestError({
      status: 429,
      kind: "rate-limit",
      message: `GitLab rate limit reached; try again in ${Math.max(1, Math.ceil(retryAfterMs / 1000))} s`,
      requestId,
      retryAfterMs,
    });
  }

  /**
   * `fetch` with redirects handled here instead of by the runtime: a runtime redirect would carry the
   * `PRIVATE-TOKEN` header to whatever host GitLab names. Only a same-origin, same-prefix GET redirect is
   * followed.
   */
  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
    const method = (init?.method || "GET").toUpperCase();
    let url = String(input);
    for (let hop = 0; ; hop++) {
      const response = await fetchImpl(url, { ...init, redirect: "manual" });
      if (response.status < 300 || response.status >= 400 || response.status === 304) return response;
      const location = response.headers.get("location");
      if (hop >= MAX_REDIRECTS || !location || (method !== "GET" && method !== "HEAD")) {
        throw new GitLabRequestError({
          status: response.status,
          kind: "unknown",
          message: `GitLab redirected the request (HTTP ${response.status}); the host URL of the connection is probably wrong.`,
        });
      }
      const next = new URL(location, url).toString();
      if (new URL(next).origin !== new URL(url).origin) {
        throw new GitLabRequestError({
          status: response.status,
          kind: "unknown",
          message: "GitLab redirected the request to another host; the token was not sent there.",
        });
      }
      // Same prefix: a relative-URL install lives under `/<prefix>/api/v4`; a redirect may not leave that prefix.
      const apiIndex = new URL(url).pathname.indexOf("/api/v4");
      const prefix = apiIndex > 0 ? new URL(url).pathname.slice(0, apiIndex) : "";
      const nextPath = new URL(next).pathname;
      if (prefix && nextPath !== prefix && !nextPath.startsWith(`${prefix}/`)) {
        throw new GitLabRequestError({
          status: response.status,
          kind: "unknown",
          message: "GitLab redirected the request outside the installation path; the token was not sent there.",
        });
      }
      url = next;
    }
  };
  const client = createEtagJsonClient<RequestOptions>(guardedFetch, {
    buildJsonHeaders: ({ token, headers = {}, bodyType }) => ({
      Accept: "application/json",
      ...(bodyType !== "form-data" ? { "Content-Type": "application/json" } : {}),
      "PRIVATE-TOKEN": String(token || ""),
      ...headers,
    }),
    errorPrefix: "GitLab",
    extractErrorMessage: extractGitLabErrorMessage,
    treatNoContentAsNull: true,
    requestIdHeader: "x-request-id",
    cacheScope: ({ scopeKey, token }) => `${scopeKey || ""}|${fingerprint(String(token || ""))}`,
    onResponse({ headers, status, options: opts }) {
      if (opts.scopeKey) recordRateLimit(opts.scopeKey, headers, status);
    },
    createError: ({ status, headers, message }) => {
      const requestId = headers.get("x-request-id") || undefined;
      if (status === 429) {
        return rateLimitError(parseRetryAfterMs(headers, now()) ?? DEFAULT_RATE_LIMIT_BACKOFF_MS, requestId);
      }
      return new GitLabRequestError({
        status,
        message: `GitLab request failed (${status}): ${message}`,
        detail: message,
        requestId,
      });
    },
    auditLogger: auditLogger
      ? (entry) =>
          auditLogger({ ...entry, errorMessage: entry.success ? undefined : auditSafeMessage(entry.statusCode) })
      : undefined,
  });
  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  function apiBase(connection: GitLabApiConnection): string {
    const base = String(connection?.apiBaseUrl || "").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) throw new Error("GitLab connection has no API URL; save the connection again.");
    return base;
  }

  function scopeKeyOf(connection: GitLabApiConnection): string {
    return connection.id || apiBase(connection);
  }

  function toGitLabError(error: unknown): Error {
    if (error instanceof GitLabRequestError) return error;
    if ((error as Error)?.name === "AbortError") return error as Error;
    if (error instanceof SyntaxError) {
      return new GitLabRequestError({
        status: 200,
        kind: "unknown",
        message:
          "GitLab answered with something that is not JSON; check that the host URL points at a GitLab instance.",
      });
    }
    const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
    const reason = cause?.code || cause?.message || (error as Error)?.message || "unknown error";
    return new GitLabRequestError({
      status: 0,
      kind: "network",
      message: `GitLab request failed: network error (${reason})`,
    });
  }

  /** One request through pacing, the audit-wrapped client and the error mapping. */
  async function requestJson(
    connection: GitLabApiConnection,
    token: string,
    path: string,
    opts: RequestJsonOptions = {},
  ): Promise<EtagJsonResponse> {
    if (!token)
      throw new GitLabRequestError({
        status: 401,
        kind: "auth",
        message: "No GitLab token is configured for this connection.",
      });
    const key = scopeKeyOf(connection);
    const method = (opts.method || "GET").toUpperCase();
    const url = /^https?:\/\//i.test(path) ? path : `${apiBase(connection)}${path}${buildQuery(opts.query)}`;
    if (/^https?:\/\//i.test(path) && !isUnderApiBase(path, apiBase(connection))) {
      throw new Error("Refusing to send the GitLab token to a URL outside the connection's API.");
    }
    const requestOptions: RequestOptions = { token, method, body: opts.body, bodyType: opts.bodyType, scopeKey: key };
    for (let attempt = 0; ; attempt++) {
      await pace(key);
      try {
        return await client.requestJsonWithMeta(url, requestOptions);
      } catch (error) {
        const mapped = toGitLabError(error);
        // A rate-limited read is retried once when GitLab's own wait is short; writes are never replayed.
        if (
          attempt === 0 &&
          method === "GET" &&
          mapped instanceof GitLabRequestError &&
          mapped.kind === "rate-limit" &&
          (mapped.retryAfterMs ?? Infinity) <= maxRateLimitWaitMs
        ) {
          continue;
        }
        throw mapped;
      }
    }
  }

  /**
   * Walks an offset-paginated list. The next page comes from `x-next-page` (rebuilt on our own URL) or, failing
   * that, from `Link rel="next"` — which is followed only while it stays on the API origin and prefix.
   */
  async function requestAllPages<T = any>(
    connection: GitLabApiConnection,
    token: string,
    path: string,
    opts: { query?: Record<string, QueryValue>; maxPages?: number } = {},
  ): Promise<PagedResult<T>> {
    const maxPages = Math.max(1, opts.maxPages ?? defaultMaxPages);
    const base = apiBase(connection);
    const items: T[] = [];
    const seen = new Set<string>();
    let url = `${base}${path}${buildQuery({ per_page: DEFAULT_PER_PAGE, ...opts.query })}`;
    let pages = 0;
    let partial = false;
    let nextPageNumber: number | undefined;
    while (true) {
      if (seen.has(url)) {
        partial = true;
        break;
      }
      seen.add(url);
      const { data, headers } = await requestJson(connection, token, url);
      pages++;
      if (!Array.isArray(data)) {
        partial = true;
        break;
      }
      items.push(...(data as T[]));

      let next: string | null = null;
      const nextPage = headers.get("x-next-page");
      if (nextPage && /^[1-9]\d*$/u.test(nextPage)) {
        const nextUrl = new URL(url);
        nextUrl.searchParams.set("page", nextPage);
        next = nextUrl.toString();
      } else if (nextPage && nextPage !== "0") {
        partial = true;
        break;
      } else {
        const link = parseNextLink(headers.get("link"));
        if (link) {
          const absolute = URL.parse(link, url)?.href;
          if (!absolute || !isUnderApiBase(absolute, base)) {
            partial = true;
            break;
          }
          next = absolute;
        }
      }
      if (!next) break;
      if (pages >= maxPages) {
        partial = true;
        const currentPage = Number(new URL(url).searchParams.get("page") || 1);
        const candidate = Number(new URL(next).searchParams.get("page"));
        if (Number.isSafeInteger(candidate) && candidate > currentPage) nextPageNumber = candidate;
        break;
      }
      url = next;
    }
    return { items, partial, pages, ...(nextPageNumber && { nextPage: nextPageNumber }) };
  }

  const data = async (
    connection: GitLabApiConnection,
    token: string,
    path: string,
    opts?: RequestJsonOptions,
  ): Promise<any> => (await requestJson(connection, token, path, opts)).data;

  const projectPath = (projectId: number) => `/projects/${positiveInt(projectId, "project id")}`;
  const mrPath = (projectId: number, iid: number) =>
    `${projectPath(projectId)}/merge_requests/${positiveInt(iid, "merge request iid")}`;
  const segment = (value: string | number, label: string) => {
    const text = String(value ?? "");
    if (!text) throw new TypeError(`Invalid GitLab ${label}`);
    return encodeURIComponent(text);
  };

  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------

  const getCurrentUser = async (c: GitLabApiConnection, t: string): Promise<any> => data(c, t, "/user");

  /** Scopes / expiry of the token; `null` when the server does not answer (404/403): "unknown", not a failure. */
  async function getTokenSelf(c: GitLabApiConnection, t: string): Promise<any | null> {
    try {
      return await data(c, t, "/personal_access_tokens/self");
    } catch (error) {
      if (isGitLabRequestError(error) && (error.kind === "not-found" || error.kind === "forbidden")) return null;
      throw error;
    }
  }

  /** `GET /metadata`, falling back to `GET /version` when the endpoint is missing or out of the token's scope. */
  async function getMetadata(
    c: GitLabApiConnection,
    t: string,
  ): Promise<{
    version: string;
    revision?: string;
    enterprise?: boolean;
    plan?: string;
    source: "metadata" | "version";
  }> {
    try {
      const meta = await data(c, t, "/metadata");
      return {
        version: String(meta?.version || ""),
        revision: meta?.revision ? String(meta.revision) : undefined,
        enterprise: typeof meta?.enterprise === "boolean" ? meta.enterprise : undefined,
        plan: meta?.plan ? String(meta.plan) : undefined,
        source: "metadata",
      };
    } catch (error) {
      if (!isGitLabRequestError(error) || (error.kind !== "not-found" && error.kind !== "forbidden")) throw error;
    }
    const version = await data(c, t, "/version");
    return {
      version: String(version?.version || ""),
      revision: version?.revision ? String(version.revision) : undefined,
      source: "version",
    };
  }

  // -------------------------------------------------------------------------
  // Inbox
  // -------------------------------------------------------------------------

  /**
   * Open MRs across projects. Give `scope` (`created_by_me`, `assigned_to_me`) OR `reviewerId` (then `scope=all`
   * is sent, because the endpoint's default scope is `created_by_me`). The inbox lists are always full: no
   * `updatedAfter` unless the caller insists (a delta would make unchanged MRs look gone — plan §2.5).
   */
  function listMergeRequests(
    c: GitLabApiConnection,
    t: string,
    filter: {
      scope?: "created_by_me" | "assigned_to_me" | "all";
      projectId?: number;
      reviewerId?: number;
      state?: "opened" | "closed" | "merged" | "all";
      updatedAfter?: string;
      search?: string;
      in?: "title" | "description" | "title,description";
      authorUsername?: string;
      labels?: string;
      sourceBranch?: string;
      targetBranch?: string;
      wip?: "yes" | "no";
      maxPages?: number;
      page?: number;
      perPage?: number;
    } = {},
  ): Promise<PagedResult> {
    const path = filter.projectId === undefined ? "/merge_requests" : `${projectPath(filter.projectId)}/merge_requests`;
    return requestAllPages(c, t, path, {
      maxPages: filter.maxPages,
      query: {
        ...(filter.page && { page: positiveInt(filter.page, "page") }),
        ...(filter.perPage && { per_page: Math.min(100, positiveInt(filter.perPage, "page size")) }),
        scope: filter.reviewerId ? "all" : filter.scope,
        reviewer_id: filter.reviewerId ? positiveInt(filter.reviewerId, "reviewer id") : undefined,
        state: filter.state ?? "opened",
        updated_after: filter.updatedAfter,
        search: filter.search,
        in: filter.in,
        author_username: filter.authorUsername,
        labels: filter.labels,
        source_branch: filter.sourceBranch,
        target_branch: filter.targetBranch,
        wip: filter.wip,
        order_by: "updated_at",
        sort: "desc",
      },
    });
  }

  // -------------------------------------------------------------------------
  // Merge request
  // -------------------------------------------------------------------------

  const getMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { includeRebaseInProgress?: boolean } = {},
  ): Promise<any> =>
    data(c, t, mrPath(projectId, iid), {
      query: { include_rebase_in_progress: opts.includeRebaseInProgress ? true : undefined },
    });

  /** `[{ user, state, created_at }]` — `state` is the REVIEW state (the MR's own `reviewers[].state` is the account state). */
  const listReviewers = async (c: GitLabApiConnection, t: string, projectId: number, iid: number): Promise<any[]> =>
    data(c, t, `${mrPath(projectId, iid)}/reviewers`);

  const getApprovals = async (c: GitLabApiConnection, t: string, projectId: number, iid: number): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/approvals`);

  /** Premium/Ultimate only. */
  const getApprovalState = async (c: GitLabApiConnection, t: string, projectId: number, iid: number): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/approval_state`);

  /** Capability probe: 200 → `yes`, 403/404 → `no`; every other failure (auth, network, 5xx) is thrown. */
  async function probeApprovalState(
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
  ): Promise<{ state: "yes" | "no"; data: any | null }> {
    try {
      return { state: "yes", data: await getApprovalState(c, t, projectId, iid) };
    } catch (error) {
      if (isGitLabRequestError(error) && (error.kind === "not-found" || error.kind === "forbidden")) {
        return { state: "no", data: null };
      }
      throw error;
    }
  }

  const listCommits = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { maxPages?: number } = {},
  ): Promise<PagedResult> => requestAllPages(c, t, `${mrPath(projectId, iid)}/commits`, opts);

  /** Newest first; the first entry's `head_commit_sha` / `base_commit_sha` / `start_commit_sha` are the current diff refs. */
  const listVersions = async (c: GitLabApiConnection, t: string, projectId: number, iid: number): Promise<any[]> =>
    data(c, t, `${mrPath(projectId, iid)}/versions`);

  const getVersion = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    versionId: number,
  ): Promise<any> => data(c, t, `${mrPath(projectId, iid)}/versions/${positiveInt(versionId, "version id")}`);

  /** Resolve the common ancestor of two commit SHAs in one repository. */
  const getRepositoryMergeBase = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    refs: [string, string],
  ): Promise<any> => data(c, t, `${projectPath(projectId)}/repository/merge_base`, { query: { refs } });

  /** Per-file diffs (`collapsed`, `too_large`, `generated_file` flags on 18.4+). */
  const listDiffs = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { maxPages?: number } = {},
  ): Promise<PagedResult> => requestAllPages(c, t, `${mrPath(projectId, iid)}/diffs`, opts);

  // -------------------------------------------------------------------------
  // Discussions
  // -------------------------------------------------------------------------

  const listDiscussions = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { maxPages?: number } = {},
  ): Promise<PagedResult> => requestAllPages(c, t, `${mrPath(projectId, iid)}/discussions`, opts);

  /** A general discussion, or an inline one when `position` is given (see `gitlab-anchor.ts`). */
  const createDiscussion = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    input: { body: string; position?: GitLabPosition },
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/discussions`, {
      method: "POST",
      body: input.position ? { body: input.body, position: input.position } : { body: input.body },
    });

  const replyToDiscussion = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    discussionId: string,
    body: string,
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/discussions/${segment(discussionId, "discussion id")}/notes`, {
      method: "POST",
      body: { body },
    });

  const setDiscussionResolved = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    discussionId: string,
    resolved: boolean,
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/discussions/${segment(discussionId, "discussion id")}`, {
      method: "PUT",
      body: { resolved },
    });

  /** Own notes only; not used by the UI, kept for the retry check. */
  const updateNote = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    noteId: number,
    body: string,
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/notes/${positiveInt(noteId, "note id")}`, { method: "PUT", body: { body } });

  const deleteNote = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    noteId: number,
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/notes/${positiveInt(noteId, "note id")}`, { method: "DELETE" });

  // -------------------------------------------------------------------------
  // Draft notes (only inside a confirmed publish operation, plan §2.4)
  // -------------------------------------------------------------------------

  const createDraftNote = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    input: {
      note: string;
      position?: GitLabPosition;
      inReplyToDiscussionId?: string;
      resolveDiscussion?: boolean;
      /** The head commit the inline position was made on (docs: `commit_id`); sent for inline drafts. */
      commitId?: string;
    },
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/draft_notes`, {
      method: "POST",
      body: {
        note: input.note,
        commit_id: input.commitId,
        position: input.position,
        in_reply_to_discussion_id: input.inReplyToDiscussionId,
        resolve_discussion: input.resolveDiscussion,
      },
    });

  const listDraftNotes = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
  ): Promise<PagedResult> => requestAllPages(c, t, `${mrPath(projectId, iid)}/draft_notes`);

  const deleteDraftNote = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    draftId: number,
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/draft_notes/${positiveInt(draftId, "draft note id")}`, { method: "DELETE" });

  /** `ids` (19.x) selects which drafts to publish; without it GitLab publishes ALL the user's pending drafts. */
  const bulkPublishDraftNotes = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    input: { ids?: number[]; note?: string; reviewerState?: "requested_changes" | "reviewed" } = {},
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/draft_notes/bulk_publish`, {
      method: "POST",
      body: { ids: input.ids, note: input.note, reviewer_state: input.reviewerState },
    });

  // -------------------------------------------------------------------------
  // Decision and actions
  // -------------------------------------------------------------------------

  /** `sha` makes GitLab answer 409 when the MR head moved. */
  const approveMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { sha?: string } = {},
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/approve`, { method: "POST", body: opts.sha ? { sha: opts.sha } : undefined });

  const unapproveMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
  ): Promise<any> => data(c, t, `${mrPath(projectId, iid)}/unapprove`, { method: "POST" });

  /**
   * `PUT …/merge`. `autoMerge: true` sends the parameter named by `autoMergeParam` (`auto_merge` from 17.11,
   * `merge_when_pipeline_succeeds` before: take it from the connection's capabilities).
   */
  const mergeMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: {
      sha?: string;
      squash?: boolean;
      shouldRemoveSourceBranch?: boolean;
      autoMerge?: boolean;
      autoMergeParam?: "auto_merge" | "merge_when_pipeline_succeeds";
      mergeCommitMessage?: string;
      squashCommitMessage?: string;
    } = {},
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/merge`, {
      method: "PUT",
      body: {
        sha: opts.sha,
        squash: opts.squash,
        should_remove_source_branch: opts.shouldRemoveSourceBranch,
        merge_commit_message: opts.mergeCommitMessage,
        squash_commit_message: opts.squashCommitMessage,
        ...(opts.autoMerge ? { [opts.autoMergeParam ?? "merge_when_pipeline_succeeds"]: true } : {}),
      },
    });

  /** `cancel_auto_merge` (from 19.5) or the legacy `cancel_merge_when_pipeline_succeeds`. */
  const cancelAutoMerge = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    variant: "cancel_auto_merge" | "legacy",
  ): Promise<any> =>
    data(
      c,
      t,
      `${mrPath(projectId, iid)}/${variant === "cancel_auto_merge" ? "cancel_auto_merge" : "cancel_merge_when_pipeline_succeeds"}`,
      { method: "POST" },
    );

  /** `PUT` on the MR itself: close / reopen (`stateEvent`) and the title (draft is a title prefix: unverified as an API switch). */
  const updateMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    fields: {
      stateEvent?: "close" | "reopen";
      title?: string;
      description?: string;
      reviewerIds?: number[];
      assigneeIds?: number[];
      labels?: string[];
    },
  ): Promise<any> =>
    data(c, t, mrPath(projectId, iid), {
      method: "PUT",
      body: {
        state_event: fields.stateEvent,
        title: fields.title,
        description: fields.description,
        reviewer_ids: fields.reviewerIds?.length === 0 ? [0] : fields.reviewerIds,
        assignee_ids: fields.assigneeIds?.length === 0 ? [0] : fields.assigneeIds,
        labels: fields.labels?.length ? fields.labels.join(",") : undefined,
      },
    });

  const rebaseMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { skipCi?: boolean } = {},
  ): Promise<any> =>
    data(c, t, `${mrPath(projectId, iid)}/rebase`, {
      method: "PUT",
      body: opts.skipCi ? { skip_ci: true } : undefined,
    });

  // -------------------------------------------------------------------------
  // CI
  // -------------------------------------------------------------------------

  const listMergeRequestPipelines = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
  ): Promise<PagedResult> => requestAllPages(c, t, `${mrPath(projectId, iid)}/pipelines`, { maxPages: 2 });

  const listProjectPipelines = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    opts: { ref?: string; status?: string; updatedAfter?: string; updatedBefore?: string } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/pipelines`, {
      maxPages: 2,
      query: {
        ref: opts.ref,
        status: opts.status,
        updated_after: opts.updatedAfter,
        updated_before: opts.updatedBefore,
      },
    });

  const createProjectPipeline = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    ref: string,
    inputs?: Record<string, string | boolean | number>,
  ): Promise<any> => data(c, t, `${projectPath(projectId)}/pipeline`, { method: "POST", body: { ref, inputs } });

  /** `projectId` is the PIPELINE's project (a fork MR's pipeline runs in the fork). */
  const getPipeline = async (c: GitLabApiConnection, t: string, projectId: number, pipelineId: number): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/pipelines/${positiveInt(pipelineId, "pipeline id")}`);

  const listPipelineJobs = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    pipelineId: number,
    opts: { includeRetried?: boolean; maxPages?: number } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/pipelines/${positiveInt(pipelineId, "pipeline id")}/jobs`, {
      maxPages: opts.maxPages,
      query: { include_retried: opts.includeRetried ?? true },
    });

  const getJob = async (c: GitLabApiConnection, t: string, projectId: number, jobId: number): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/jobs/${positiveInt(jobId, "job id")}`);

  const retryJob = async (c: GitLabApiConnection, t: string, projectId: number, jobId: number): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/jobs/${positiveInt(jobId, "job id")}/retry`, { method: "POST" });

  const cancelJob = async (c: GitLabApiConnection, t: string, projectId: number, jobId: number): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/jobs/${positiveInt(jobId, "job id")}/cancel`, { method: "POST" });

  /** Retries the failed / canceled jobs of the pipeline. */
  const retryPipeline = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    pipelineId: number,
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/pipelines/${positiveInt(pipelineId, "pipeline id")}/retry`, {
      method: "POST",
    });

  /** Cancels the running jobs of the pipeline. */
  const cancelPipeline = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    pipelineId: number,
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/pipelines/${positiveInt(pipelineId, "pipeline id")}/cancel`, {
      method: "POST",
    });

  /** External CI statuses of a commit. */
  const listCommitStatuses = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    sha: string,
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/repository/commits/${segment(sha, "commit sha")}/statuses`, {
      maxPages: 2,
    });

  /**
   * Streams `GET jobs/:id/trace` and keeps only the last `maxBytes` (a `Range` request is unverified, so the log
   * is read through). Redirects are followed by hand: the token goes only to the API origin, never to an object
   * store the log is redirected to. `signal` and `timeoutMs` abort the read; a log over 128 MiB is refused.
   * The result is plain text (ANSI/OSC removed) and is never audited, logged or broadcast by this module.
   */
  async function readJobTrace(
    connection: GitLabApiConnection,
    token: string,
    projectId: number,
    jobId: number,
    opts: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number; partialOnTimeout?: boolean } = {},
  ): Promise<GitLabJobTrace> {
    if (!token)
      throw new GitLabRequestError({
        status: 401,
        kind: "auth",
        message: "No GitLab token is configured for this connection.",
      });
    const key = scopeKeyOf(connection);
    const maxBytes = Math.min(
      Math.max(Math.floor(opts.maxBytes ?? GITLAB_JOB_LOG_DEFAULT_MAX_BYTES), MIN_TRACE_BYTES),
      MAX_TRACE_BYTES,
    );
    const apiUrl = `${apiBase(connection)}/projects/${positiveInt(projectId, "project id")}/jobs/${positiveInt(jobId, "job id")}/trace`;
    if (opts.signal?.aborted) throw opts.signal.reason ?? abortError();
    await pace(key, opts.signal);

    const controller = new AbortController();
    const onAbort = () => controller.abort(opts.signal?.reason ?? abortError());
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(abortError("timed out"));
    }, opts.timeoutMs ?? TRACE_TIMEOUT_MS);
    const startedAt = now();
    let statusCode = 0;
    let requestId: string | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let total = 0;
    /** The tail of what has been read so far (also used for a read cut short by the time limit). */
    const buildResult = (cut: boolean): GitLabJobTrace => {
      const joined = Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
      );
      const truncated = cut || total > maxBytes;
      const tail = joined.length > maxBytes ? joined.subarray(joined.length - maxBytes) : joined;
      let text = new TextDecoder("utf-8", { fatal: false }).decode(tail).replace(/^�{1,3}/, "");
      if (truncated) {
        // The cut usually lands mid-line (and maybe mid-escape-sequence): drop that fragment.
        const newline = text.indexOf("\n");
        if (newline >= 0 && newline < 4096) text = text.slice(newline + 1);
      }
      return { text: stripTerminalControl(text), truncated, totalBytes: total, ...(cut ? { timedOut: true } : {}) };
    };
    // A body stream that never ends (a stalled server) must not outlive the abort: race every read against it.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason ?? abortError()), {
        once: true,
      });
    });
    aborted.catch(() => {});
    try {
      let url = apiUrl;
      let response: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const sameOrigin = isSameOrigin(url, apiUrl);
        response = await fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          // Off the API origin the request carries no credentials at all.
          headers: sameOrigin ? { Accept: "text/plain", "PRIVATE-TOKEN": token } : { Accept: "text/plain" },
        });
        if (hop === 0) {
          statusCode = response.status;
          requestId = response.headers.get("x-request-id") || undefined;
          recordRateLimit(key, response.headers, response.status);
        }
        if (response.status < 300 || response.status >= 400) break;
        const location = response.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          throw new GitLabRequestError({
            status: response.status,
            kind: "unknown",
            message: "GitLab redirected the job log too many times.",
          });
        }
        const next = new URL(location, url);
        if (next.protocol === "http:" && new URL(apiUrl).protocol === "https:") {
          throw new GitLabRequestError({
            status: response.status,
            kind: "unknown",
            message: "The job log redirect downgrades to http; refused.",
          });
        }
        url = next.toString();
      }
      if (!response || (response.status >= 300 && response.status < 400)) {
        throw new GitLabRequestError({
          status: response?.status ?? 0,
          kind: "unknown",
          message: "GitLab redirected the job log too many times.",
        });
      }
      if (response.status === 404) {
        return { text: "", truncated: false, totalBytes: 0, expired: true };
      }
      if (!response.ok) {
        const message = await response.text().then(
          (text) => {
            try {
              return extractGitLabErrorMessage(JSON.parse(text), text.slice(0, 300));
            } catch {
              return text.slice(0, 300);
            }
          },
          () => response!.statusText,
        );
        if (response.status === 429) {
          throw rateLimitError(parseRetryAfterMs(response.headers, now()) ?? DEFAULT_RATE_LIMIT_BACKOFF_MS, requestId);
        }
        throw new GitLabRequestError({
          status: response.status,
          message: `GitLab request failed (${response.status}): ${message}`,
          requestId,
        });
      }

      if (response.body && typeof response.body.getReader === "function") {
        reader = response.body.getReader();
        while (true) {
          const { done, value } = await Promise.race([reader.read(), aborted]);
          if (done) break;
          total += value.byteLength;
          if (total > TRACE_HARD_CAP_BYTES) {
            throw new GitLabRequestError({
              status: 200,
              kind: "unknown",
              message: "The job log is larger than 128 MiB; open it on GitLab instead.",
            });
          }
          chunks.push(value);
          kept += value.byteLength;
          while (chunks.length > 1 && kept - chunks[0].byteLength >= maxBytes) kept -= chunks.shift()!.byteLength;
        }
      } else {
        const whole = new Uint8Array(await Promise.race([response.arrayBuffer(), aborted]));
        total = whole.byteLength;
        chunks.push(whole);
        kept = total;
      }
      return buildResult(false);
    } catch (error) {
      if (controller.signal.aborted) {
        if (timedOut && opts.partialOnTimeout && chunks.length) return buildResult(true);
        throw controller.signal.reason ?? abortError();
      }
      throw toGitLabError(error);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      void reader?.cancel().catch(() => {});
      if (auditLogger) {
        const success = statusCode >= 200 && statusCode < 300;
        try {
          auditLogger({
            method: "GET",
            url: apiUrl,
            statusCode,
            success,
            durationMs: now() - startedAt,
            errorMessage: success ? undefined : auditSafeMessage(statusCode),
            requestId,
          });
        } catch {}
      }
    }
  }

  // -------------------------------------------------------------------------
  // Repositories and MR creation
  // -------------------------------------------------------------------------

  /** Projects the user can push to by default (`min_access_level=30`). `simple=true` is not used: its fields are unverified. */
  const listProjects = async (
    c: GitLabApiConnection,
    t: string,
    opts: { search?: string; membership?: boolean; minAccessLevel?: number; maxPages?: number } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, "/projects", {
      maxPages: opts.maxPages ?? 5,
      query: {
        membership: opts.membership ?? true,
        min_access_level: opts.minAccessLevel ?? 30,
        search: opts.search,
        // A search by path (`group/sub/project`) only matches the namespace when this is set.
        ...(opts.search?.includes("/") ? { search_namespaces: true } : {}),
        order_by: "last_activity_at",
      },
    });

  /** By numeric id or by path (`group/sub/project`), which is URL-encoded as one segment (`%2F`). */
  const getProject = async (c: GitLabApiConnection, t: string, idOrPath: number | string): Promise<any> => {
    const ref =
      typeof idOrPath === "number" || /^\d+$/.test(String(idOrPath))
        ? String(positiveInt(idOrPath, "project id"))
        : segment(String(idOrPath).replace(/^\/+|\/+$/g, ""), "project path");
    return data(c, t, `/projects/${ref}`);
  };

  const listBranches = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    opts: { search?: string; maxPages?: number } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/repository/branches`, {
      maxPages: opts.maxPages ?? 3,
      query: { search: opts.search },
    });

  const listTags = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    opts: { search?: string; maxPages?: number } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/repository/tags`, {
      maxPages: opts.maxPages ?? 2,
      query: { search: opts.search },
    });

  const listProjectIssues = (
    c: GitLabApiConnection,
    t: string,
    projectId: number | undefined,
    opts: {
      search?: string;
      state?: "opened" | "closed" | "all";
      labels?: string[];
      assigneeId?: number;
      confidential?: boolean;
      updatedAfter?: string;
      page?: number;
      maxPages?: number;
    } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, projectId === undefined ? "/issues" : `${projectPath(projectId)}/issues`, {
      maxPages: opts.maxPages ?? 5,
      query: {
        order_by: "updated_at",
        sort: "desc",
        per_page: projectId === undefined ? 30 : 100,
        scope: projectId === undefined ? "all" : undefined,
        page: opts.page,
        search: opts.search,
        state: opts.state === "all" ? "all" : opts.state,
        labels: opts.labels?.length ? opts.labels.join(",") : undefined,
        assignee_id: opts.assigneeId,
        confidential: opts.confidential,
        updated_after: opts.updatedAfter,
      },
    });

  const listProjectMembers = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    opts: { search?: string; maxPages?: number } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/members/all`, {
      maxPages: opts.maxPages ?? 3,
      query: { query: opts.search, per_page: 100 },
    });

  const getProjectIssue = (c: GitLabApiConnection, t: string, projectId: number, iid: number): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/issues/${positiveInt(iid, "issue iid")}`);

  const createProjectIssue = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    input: { title: string; description?: string; labels?: string[]; assigneeIds?: number[]; confidential?: boolean },
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/issues`, {
      method: "POST",
      body: {
        title: input.title,
        description: input.description,
        labels: input.labels?.length ? input.labels.join(",") : undefined,
        assignee_ids: input.assigneeIds?.length ? input.assigneeIds : undefined,
        confidential: input.confidential,
      },
    });

  const uploadProjectMarkdownFile = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    fileName: string,
    mediaType: string,
    bytes: Uint8Array,
  ): Promise<any> => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1)
      throw new Error("GitLab issue attachment must contain file data.");
    const form = new FormData();
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    form.append("file", new Blob([buffer], { type: mediaType }), fileName);
    return data(c, t, `${projectPath(projectId)}/uploads`, {
      method: "POST",
      body: form,
      bodyType: "form-data",
    });
  };

  async function downloadProjectMarkdownFile(
    connection: GitLabApiConnection,
    token: string,
    projectId: number,
    upload: GitLabIssueUpload,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    if (!token)
      throw new GitLabRequestError({
        status: 401,
        kind: "auth",
        message: "No GitLab token is configured for this connection.",
      });
    if (!/^[a-f0-9]{32}$/iu.test(upload.secret) || !validGitLabIssueUploadName(upload.fileName)) {
      throw new Error("The GitLab upload reference is invalid.");
    }
    const base = apiBase(connection);
    const path = `${projectPath(projectId)}/uploads/${upload.secret}/${encodeURIComponent(upload.fileName)}`;
    const signal = AbortSignal.timeout(15_000);
    const key = scopeKeyOf(connection);
    await pace(key, signal);
    const response = await fetchImpl(`${base}${path}`, {
      headers: { Accept: "application/octet-stream", "PRIVATE-TOKEN": token },
      // The upload route is scoped to the verified project. Do not follow an externally hosted redirect.
      redirect: "manual",
      signal,
    });
    recordRateLimit(key, response.headers, response.status);
    if (response.status !== 200 || Number(response.headers.get("content-length")) > gitLabIssueAttachmentMaxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("The GitLab upload is unavailable or exceeds the size limit.");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("The GitLab upload was empty.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > gitLabIssueAttachmentMaxBytes) throw new Error("The GitLab upload exceeds the size limit.");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const bytes = Buffer.concat(chunks);
    const type = sniffGitHubAttachmentType(bytes);
    const contentType = type
      ? githubAttachmentTypeInfo[type].mime
      : response.headers.get("content-type")?.split(";", 1)[0].toLowerCase() || "application/octet-stream";
    return { bytes, contentType };
  }

  const updateProjectIssue = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    input: {
      title?: string;
      description?: string;
      labels?: string[];
      assigneeIds?: number[];
      confidential?: boolean;
      stateEvent?: "close" | "reopen";
      lockVersion?: number;
    },
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/issues/${positiveInt(iid, "issue iid")}`, {
      method: "PUT",
      body: {
        title: input.title,
        description: input.description,
        labels: input.labels?.join(","),
        assignee_ids: input.assigneeIds,
        confidential: input.confidential,
        state_event: input.stateEvent,
        lock_version: input.lockVersion,
      },
    });

  const listIssueNotes = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    opts: { maxPages?: number; sort?: "asc" | "desc" } = {},
  ): Promise<PagedResult> =>
    requestAllPages(c, t, `${projectPath(projectId)}/issues/${positiveInt(iid, "issue iid")}/notes`, {
      maxPages: opts.maxPages ?? 5,
      query: { order_by: "created_at", sort: opts.sort ?? "asc" },
    });

  const createIssueNote = (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    iid: number,
    input: { body: string; internal?: boolean },
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/issues/${positiveInt(iid, "issue iid")}/notes`, {
      method: "POST",
      body: { body: input.body, internal: input.internal },
    });

  const getBranch = async (c: GitLabApiConnection, t: string, projectId: number, ref: string): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/repository/branches/${segment(ref, "branch ref")}`);

  const getTag = async (c: GitLabApiConnection, t: string, projectId: number, ref: string): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/repository/tags/${segment(ref, "tag ref")}`);

  const createMergeRequest = async (
    c: GitLabApiConnection,
    t: string,
    projectId: number,
    input: {
      sourceBranch: string;
      targetBranch: string;
      /** Include the `Draft: ` prefix yourself. */
      title: string;
      description?: string;
      targetProjectId?: number;
      removeSourceBranch?: boolean;
      reviewerIds?: number[];
      assigneeIds?: number[];
      labels?: string[];
    },
  ): Promise<any> =>
    data(c, t, `${projectPath(projectId)}/merge_requests`, {
      method: "POST",
      body: {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.description,
        target_project_id: input.targetProjectId,
        remove_source_branch: input.removeSourceBranch,
        reviewer_ids: input.reviewerIds?.length ? input.reviewerIds : undefined,
        assignee_ids: input.assigneeIds?.length ? input.assigneeIds : undefined,
        labels: input.labels?.length ? input.labels.join(",") : undefined,
      },
    });

  return {
    requestJson,
    requestAllPages,
    getRateLimitState: (connection: GitLabApiConnection): GitLabRateLimitState | null => {
      const state = pacing.get(scopeKeyOf(connection));
      return state ? { ...state } : null;
    },
    resetRateLimit: (connection: GitLabApiConnection): void => {
      pacing.delete(scopeKeyOf(connection));
    },
    getCurrentUser,
    getTokenSelf,
    getMetadata,
    listMergeRequests,
    getMergeRequest,
    listReviewers,
    getApprovals,
    getApprovalState,
    probeApprovalState,
    listCommits,
    listVersions,
    getVersion,
    getRepositoryMergeBase,
    listDiffs,
    listDiscussions,
    createDiscussion,
    replyToDiscussion,
    setDiscussionResolved,
    updateNote,
    deleteNote,
    createDraftNote,
    listDraftNotes,
    deleteDraftNote,
    bulkPublishDraftNotes,
    approveMergeRequest,
    unapproveMergeRequest,
    mergeMergeRequest,
    cancelAutoMerge,
    updateMergeRequest,
    rebaseMergeRequest,
    listMergeRequestPipelines,
    listProjectPipelines,
    createProjectPipeline,
    getPipeline,
    listPipelineJobs,
    getJob,
    retryJob,
    cancelJob,
    retryPipeline,
    cancelPipeline,
    listCommitStatuses,
    readJobTrace,
    listProjects,
    getProject,
    listBranches,
    listTags,
    listProjectIssues,
    listProjectMembers,
    getProjectIssue,
    createProjectIssue,
    uploadProjectMarkdownFile,
    downloadProjectMarkdownFile,
    updateProjectIssue,
    listIssueNotes,
    createIssueNote,
    getBranch,
    getTag,
    createMergeRequest,
  };
}

export type GitLabApi = ReturnType<typeof createGitLabApi>;

function abortError(message = "aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
