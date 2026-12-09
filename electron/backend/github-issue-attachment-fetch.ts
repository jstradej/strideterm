/// <reference types="node" />
import {
  GITHUB_ATTACHMENT_FETCH_MAX_BYTES,
  extractGitHubAttachmentReferences,
  parseGitHubAssetUrl,
  sniffGitHubAttachmentType,
  githubAttachmentTypeInfo,
  type GitHubIssueAttachmentResult,
} from "../shared/github-issue-attachments.js";
import { GitHubHttpError } from "./github-http-error.js";
import { getLogger } from "./logger.js";

const log = getLogger("github-attachment");

/**
 * Reads one attachment of a GitHub issue for inline display, with the CONNECTION's token.
 *
 * This is not a fetch-any-asset proxy:
 *  - the URL must be `https://<the connection's web host>/user-attachments/assets/<uuid>`;
 *  - the uuid must be referenced by that issue's body or comments, which is re-read from GitHub here (the caller's
 *    own list of loaded issues is not trusted), and the answer is kept for a minute;
 *  - the asset answers with a redirect to a signed storage URL. Redirects are followed by hand, only over https
 *    and only to GitHub's own asset hosts, and the token is sent to the first hop only. The signed URL is a
 *    five-minute bearer credential: it never leaves this function, is not logged and is not returned.
 *  - only images up to 10 MB are returned, checked by content type, by the bytes and while streaming.
 */

const TEXT_TTL_MS = 60_000;
const TEXT_CACHE_ENTRIES = 50;
const COMMENT_PAGE_LIMIT = 5;
const FETCH_TIMEOUT_MS = 20_000;
/** One deadline for the whole read (issue text, comments, download): the mobile relay cancels at 30 s. */
const OVERALL_TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 3;
export const ATTACHMENT_CACHE_ENTRIES = 20;
export const ATTACHMENT_CACHE_BYTES = 40 * 1024 * 1024;

export function isAllowedAssetRedirectHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower.endsWith(".githubusercontent.com") ||
    /^github-production-user-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(lower)
  );
}

export interface AttachmentFetchContext {
  /** The connection's web origin host, `github.com` unless the connection says otherwise. */
  webHost: string;
  token: string;
  fetchImpl: typeof globalThis.fetch;
  /** GET a REST path (`/repos/o/r/issues/1`) with the connection's token. */
  readJson: (path: string, signal?: AbortSignal) => Promise<unknown>;
  /** The caller's own signal (the relay request), combined with the overall deadline. */
  signal?: AbortSignal;
  assertCurrent?: () => void;
  now?: () => number;
}

export interface AttachmentFetchRequest {
  connectionId: string;
  repository: string;
  issueNumber: number;
  assetUrl: string;
}

function isTimeout(cause: unknown): boolean {
  const name = (cause as Error)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

export class AttachmentFetchInputError extends Error {}

export function createGitHubIssueAttachmentReader() {
  const referenced = new Map<string, { at: number; uuids: Set<string> }>();
  const images = new Map<string, { contentType: string; data: Buffer }>();
  let imageBytes = 0;

  function remember(key: string, value: { contentType: string; data: Buffer }) {
    const previous = images.get(key);
    if (previous) {
      imageBytes -= previous.data.length;
      images.delete(key);
    }
    images.set(key, value);
    imageBytes += value.data.length;
    while (images.size > ATTACHMENT_CACHE_ENTRIES || imageBytes > ATTACHMENT_CACHE_BYTES) {
      const oldest = images.keys().next().value;
      if (oldest === undefined) break;
      imageBytes -= images.get(oldest)!.data.length;
      images.delete(oldest);
    }
  }

  async function referencedUuids(
    context: AttachmentFetchContext,
    request: AttachmentFetchRequest,
    signal: AbortSignal,
  ): Promise<Set<string>> {
    const now = (context.now ?? Date.now)();
    const key = `${request.connectionId}|${request.repository.toLowerCase()}|${request.issueNumber}`;
    const cached = referenced.get(key);
    if (cached && now - cached.at < TEXT_TTL_MS) return cached.uuids;
    const [owner, name] = request.repository.split("/");
    const base = `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/issues/${request.issueNumber}`;
    const texts: string[] = [];
    const issue = (await context.readJson(base, signal)) as { body?: unknown } | null;
    if (typeof issue?.body === "string") texts.push(issue.body);
    for (let page = 1; page <= COMMENT_PAGE_LIMIT; page += 1) {
      const comments = (await context.readJson(`${base}/comments?per_page=100&page=${page}`, signal)) as unknown;
      if (!Array.isArray(comments)) break;
      for (const comment of comments) {
        const body = (comment as { body?: unknown } | null)?.body;
        if (typeof body === "string") texts.push(body);
      }
      if (comments.length < 100) break;
    }
    const uuids = new Set(
      texts.flatMap((text) => extractGitHubAttachmentReferences(text, context.webHost).map(({ uuid }) => uuid)),
    );
    referenced.set(key, { at: now, uuids });
    while (referenced.size > TEXT_CACHE_ENTRIES) {
      const oldest = referenced.keys().next().value;
      if (oldest === undefined) break;
      referenced.delete(oldest);
    }
    return uuids;
  }

  async function readCapped(response: Response): Promise<Buffer | "too-large"> {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > GITHUB_ATTACHMENT_FETCH_MAX_BYTES) return "too-large";
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > GITHUB_ATTACHMENT_FETCH_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return "too-large";
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  async function download(context: AttachmentFetchContext, assetUrl: string, signal: AbortSignal) {
    let url = assetUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await context.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal,
        // The token goes to the first hop, which is the connection's own host, and never to a redirect target.
        headers:
          hop === 0 ? { Authorization: `Bearer ${context.token}`, Accept: "image/*,*/*;q=0.5" } : { Accept: "image/*" },
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        const next = location ? URL.parse(location, url) : null;
        if (
          !next ||
          next.protocol !== "https:" ||
          next.username ||
          next.password ||
          !isAllowedAssetRedirectHost(next.hostname)
        )
          return { failure: "unavailable" as const, redirectHost: next?.hostname };
        url = next.href;
        continue;
      }
      return { response, hop };
    }
    return { failure: "unavailable" as const };
  }

  return async function fetchAttachment(
    context: AttachmentFetchContext,
    request: AttachmentFetchRequest,
  ): Promise<GitHubIssueAttachmentResult> {
    const asset = parseGitHubAssetUrl(request.assetUrl, context.webHost);
    if (!asset) throw new AttachmentFetchInputError("That is not a GitHub attachment of this account's host.");
    const error = (code: Extract<GitHubIssueAttachmentResult, { state: "error" }>["code"], message: string) =>
      ({ state: "error", code, message }) as const;
    const deadline = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
    const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
    let lastStatus: number | undefined;
    let redirectHost: string | undefined;
    const fail = (code: Extract<GitHubIssueAttachmentResult, { state: "error" }>["code"], message: string) => {
      // Never the URL or its query: the signed storage URL is a bearer credential.
      log.warn("github attachment not loaded", { code, status: lastStatus, redirectHost });
      return error(code, message);
    };
    let uuids: Set<string>;
    try {
      uuids = await referencedUuids(context, request, signal);
    } catch (cause) {
      // A 401 must reach the caller so the connection is marked as needing attention; so must a cooldown.
      if (cause instanceof GitHubHttpError && (cause.status === 401 || cause.cooldown)) throw cause;
      lastStatus = cause instanceof GitHubHttpError ? cause.status : undefined;
      if (isTimeout(cause)) return fail("unavailable", "GitHub did not answer in time.");
      return fail("unavailable", "The issue could not be read to check this attachment.");
    }
    context.assertCurrent?.();
    if (!uuids.has(asset.uuid)) return error("not-referenced", "This issue does not reference that attachment.");
    const cacheKey = `${request.connectionId}|${asset.uuid}`;
    const hit = images.get(cacheKey);
    if (hit) {
      images.delete(cacheKey);
      images.set(cacheKey, hit);
      return { state: "ok", contentType: hit.contentType, size: hit.data.length, data: hit.data.toString("base64") };
    }
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    try {
      const got = await download(context, asset.url, downloadSignal);
      if ("failure" in got) {
        redirectHost = got.redirectHost;
        return fail("unavailable", "GitHub sent the attachment from an unexpected place.");
      }
      const { response } = got;
      lastStatus = response.status;
      if (response.status === 404) return fail("not-found", "GitHub did not return this attachment to this account.");
      if (response.status === 401 || response.status === 403)
        return fail("forbidden", "This connection's token cannot read the attachment.");
      if (!response.ok) return fail("unavailable", `GitHub answered ${response.status}.`);
      const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const imageTypes = Object.values(githubAttachmentTypeInfo)
        .filter(({ kind }) => kind === "image")
        .map(({ mime }) => mime);
      if (!imageTypes.includes(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        return fail("not-image", "This attachment is not an image.");
      }
      const data = await readCapped(response);
      if (data === "too-large") return fail("too-large", "This image is too large to preview.");
      const sniffed = sniffGitHubAttachmentType(data);
      if (!sniffed || githubAttachmentTypeInfo[sniffed].mime !== contentType)
        return fail("not-image", "This attachment is not an image.");
      context.assertCurrent?.();
      remember(cacheKey, { contentType, data });
      return { state: "ok", contentType, size: data.length, data: data.toString("base64") };
    } catch (cause) {
      if (isTimeout(cause)) return fail("unavailable", "GitHub did not answer in time.");
      return fail("unavailable", "The attachment could not be loaded.");
    }
  };
}
