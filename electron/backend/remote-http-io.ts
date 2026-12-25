import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import {
  RELAY_MOBILE_SESSION_ABSOLUTE_TTL_MS,
  RELAY_MOBILE_SESSION_IDLE_TTL_MS,
} from "./mobile/mobile-relay-protocol.js";
import type { ServerResponse, IncomingMessage } from "node:http";
import { type RemoteAdaptContext, adaptRemoteResponse, JSON_COMPRESS_MIN_BYTES } from "./remote-response-adapter.js";
import { errorMessage } from "../shared/error-message.js";
import { stripSecretsForRemote } from "./remote-settings-sanitizer.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { writeHead, SESSION_COOKIE_NAME } from "./remote-server-support.js";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { isLoopbackBindHost } from "../../config/app-config.js";
import { existsSync } from "node:fs";

// Every extension `serveStatic` revalidates has a real type here. One that fell through to
// `application/octet-stream` was not only mislabelled: the relay connector compresses by type, so the
// 2.4 MB terminal font crossed the relay uncompressed.
const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

/**
 * How long a mobile (ticket-bootstrapped) session may live, and how long it may sit idle.
 *
 * From the shared protocol constants rather than spelled out here, because the relay enforces the
 * same two numbers on its own side of the same session: the relay's cookie is renewable only inside
 * the absolute window, and this is the window (production hardening §5 "Session" 1). They live in
 * `relay-limits.json` because the relay path is where they are also enforced; a legacy-transport
 * mobile session is held to the same pair on purpose — the transport is not what decides how long a
 * phone may hold a remote session.
 */
export const MOBILE_SESSION_ABSOLUTE_TTL_MS = RELAY_MOBILE_SESSION_ABSOLUTE_TTL_MS;

export const MOBILE_SESSION_IDLE_TTL_MS = RELAY_MOBILE_SESSION_IDLE_TTL_MS;

/**
 * How often the deadline sweep runs.
 *
 * A minute: the deadlines are eight hours and thirty minutes, so a minute of slack is invisible to a
 * user and the sweep costs one pass over a map that holds at most a handful of entries. Its purpose
 * is to close a socket nothing is talking on, which is precisely the case no request-path check can
 * reach.
 */
export const MOBILE_SESSION_SWEEP_MS = 60_000;

/** A mobile session's pending terminal-input audit row is flushed after this long without further input. */
export const MOBILE_TERMINAL_INPUT_FLUSH_MS = 10_000;

/** Longest client-named value (a file path) kept in a mobile session audit `detail`. */
export const MOBILE_AUDIT_VALUE_MAX = 1024;

export type ResponseWithCtx = ServerResponse & {
  __remoteCtx?: RemoteAdaptContext;
  /** The `{error}` sentence a failed API response carried, for the strideterm.log line. */
  __errorMessage?: string;
};

export function json(response: ServerResponse, statusCode: number, body: unknown): void {
  const ctx = (response as ResponseWithCtx).__remoteCtx;
  const errorMessage = (body as { error?: unknown } | null)?.error;
  if (statusCode >= 400 && typeof errorMessage === "string") {
    (response as ResponseWithCtx).__errorMessage = errorMessage.slice(0, 300);
  }
  const adapted = ctx ? adaptRemoteResponse(body, ctx) : stripSecretsForRemote(body);
  const raw = JSON.stringify(adapted);
  const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };

  // ETag/304 for idempotent GETs (bootstrap /api/state, detail refetches): a
  // client that already holds the current body sends If-None-Match and we skip
  // re-sending it. Supplementary — correctness never depends on it.
  if (ctx?.method === "GET" && statusCode === 200) {
    // sha256, not sha1: the ETag is only a cache validator, but the body it
    // digests carries workspace/session identifiers, and CodeQL's
    // weak-cryptographic-algorithm rule flags sha1 over that data as a high
    // alert. Nothing here depends on the digest being short.
    const etag = `W/"${createHash("sha256").update(raw).digest("base64")}"`;
    headers.ETag = etag;
    headers["Cache-Control"] = ctx.noStore ? "no-store" : "no-cache";
    if (Buffer.byteLength(raw, "utf8") >= JSON_COMPRESS_MIN_BYTES) headers.Vary = "Accept-Encoding";
    if (etagMatches(ctx.ifNoneMatch, etag)) {
      writeHead(response, 304, headers);
      response.end();
      return;
    }
  }

  const bodyBuf = Buffer.from(raw, "utf8");
  const encoding = pickEncoding(ctx?.acceptEncoding, bodyBuf.length);
  if (encoding) {
    const compressed = encoding === "br" ? brotliCompressSync(bodyBuf) : gzipSync(bodyBuf);
    headers["Content-Encoding"] = encoding;
    headers.Vary = "Accept-Encoding";
    writeHead(response, statusCode, headers);
    response.end(compressed);
    return;
  }
  writeHead(response, statusCode, headers);
  response.end(bodyBuf);
}

/** Choose a supported content encoding for a JSON body, or "" for none. Brotli
 *  preferred (better ratio on JSON) when the client accepts it. */
function pickEncoding(acceptEncoding: string | undefined, byteLength: number): "" | "br" | "gzip" {
  if (byteLength < JSON_COMPRESS_MIN_BYTES) return "";
  const accept = (acceptEncoding || "").toLowerCase();
  if (accept.includes("br")) return "br";
  if (accept.includes("gzip")) return "gzip";
  return "";
}

const MAX_BODY_SIZE = 5 * 1024 * 1024;

// 5 MB

// A request stream can be read once. The mobile route policy reads the body before the
// route it is guarding does, so the parse is cached per request and every later caller
// gets the same result instead of a stream that has already ended.
const parsedRequestBodies = new WeakMap<IncomingMessage, Promise<Record<string, unknown>>>();

export function readRequestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let parsed = parsedRequestBodies.get(request);
  if (!parsed) {
    parsed = readRequestBodyOnce(request);
    parsedRequestBodies.set(request, parsed);
  }
  return parsed;
}

export function readRequestBodyOnce(
  request: IncomingMessage,
  maxBytes = MAX_BODY_SIZE,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        request.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

export function getTokenFromRequest(requestUrl: string, headers: IncomingMessage["headers"]): string {
  const url = new URL(requestUrl, "http://localhost");
  const header = (headers.authorization as string) || "";
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7);
  }

  return url.searchParams.get("token") || "";
}

/**
 * Pull the session id out of the Cookie header. The header is a
 * single-line `name=value; name2=value2; …` blob; we only care about
 * our own cookie so a forgiving parser is fine.
 */
export function getSessionFromRequest(headers: IncomingMessage["headers"]): string {
  const raw = (headers.cookie as string) || "";
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${SESSION_COOKIE_NAME}=`)) continue;
    return trimmed.slice(SESSION_COOKIE_NAME.length + 1).trim();
  }
  return "";
}

export function getClientIdFromRequest(requestUrl: string, headers: IncomingMessage["headers"]): string {
  const header = headers["x-strideterm-client-id"];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const raw = fromHeader || new URL(requestUrl || "/", "http://localhost").searchParams.get("clientId") || "";
  const normalized = String(raw).trim();
  return /^[a-zA-Z0-9_-]{8,80}$/.test(normalized) ? normalized : "";
}

export function remoteSessionRef(sessionId: string): string {
  if (!sessionId) return "none";
  const kind = sessionId.startsWith("token-client:") ? "token-client" : "cookie";
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  return `${kind}:${digest}`;
}

export function remoteSessionManagementRef(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

/**
 * Constant-time string comparison for token validation. Prevents timing
 * attacks where the attacker probes the token byte-by-byte by measuring
 * how long the server takes to reject each guess.
 *
 * `timingSafeEqual` requires equal-length buffers, so we short-circuit
 * the length check before the cryptographic compare. The empty-token
 * case is handled explicitly because `Buffer.from("")` is also length 0
 * and would compare equal to itself.
 */
export function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export function listRemoteUrls(host: string, port: number, token: string): string[] {
  const urls: string[] = [];
  // Bound to loopback (network access off): no other device can use any URL, so none is advertised
  // and Settings shows only the tunnel and the relay.
  if (isLoopbackBindHost(host)) return urls;
  const interfaces = os.networkInterfaces();

  if (host === "0.0.0.0") {
    for (const addresses of Object.values(interfaces)) {
      for (const address of addresses || []) {
        if (address.family === "IPv4" && !address.internal) {
          urls.push(`http://${address.address}:${port}/?token=${token}`);
        }
      }
    }
  } else {
    urls.push(`http://${host}:${port}/?token=${token}`);
  }

  return urls;
}

const REVALIDATED_STATIC_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".ico",
]);

/**
 * Cache policy for a content-hashed production chunk (`assets/<name>-<hash>.<ext>`).
 *
 * Its bytes can never change under that name, so the WebView may keep it for good and never ask
 * again — over the relay every revalidation was a full round trip per asset on every page load.
 * `private`, not `public`: these responses do not depend on the session cookie, but nothing is gained
 * by letting a shared cache (Cloudflare's edge in front of a tunnel hostname) hold the remote UI, and
 * `immutable` is honoured by the private cache that is the only one that matters here.
 */
const IMMUTABLE_ASSET_CACHE_CONTROL = "private, max-age=31536000, immutable";

/** Vite's `[name]-[hash]` output: an 8-character base64url hash right before the extension. */
const HASHED_ASSET_NAME = /-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

/** The production entry chunk index.html loads; the watch build's is the unhashed `assets/index.js`. */
const HASHED_ENTRY_SCRIPT = /<script\b[^>]*\bsrc="[^"]*\bassets\/index-[A-Za-z0-9_-]{8}\.js"/;

const hashedBuildByRoot = new Map<string, { mtimeMs: number; hashed: boolean }>();

/**
 * Whether the build being served names its chunks by content hash.
 *
 * A file name alone cannot say so: `dev.ps1`'s watch build (`VITE_BUILD_WATCH=1`) emits UNHASHED
 * names that are rewritten in place on every rebuild, and some of those look hashed (`wsl-launcher.js`
 * ends in eight word characters). Marking one of them immutable would pin a stale chunk in a live
 * phone's cache for a year. So the deciding fact is the build's own entry point: a production
 * `index.html` loads `assets/index-<hash>.js`, a watch build loads `assets/index.js`. A watch build
 * over an old production dist rewrites index.html, so every file is revalidated again. Re-read only
 * when index.html changes.
 */
async function isContentHashedBuild(staticRoot: string): Promise<boolean> {
  const indexPath = path.join(staticRoot, "index.html");
  try {
    const { mtimeMs } = await fs.stat(indexPath);
    const cached = hashedBuildByRoot.get(staticRoot);
    if (cached && cached.mtimeMs === mtimeMs) return cached.hashed;
    const hashed = HASHED_ENTRY_SCRIPT.test(await fs.readFile(indexPath, "utf8"));
    hashedBuildByRoot.set(staticRoot, { mtimeMs, hashed });
    return hashed;
  } catch {
    return false;
  }
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  if (!raw) return false;
  return raw.split(",").some((candidate) => {
    const normalized = candidate.trim().replace(/^W\//, "");
    return normalized === "*" || normalized === etag.replace(/^W\//, "");
  });
}

export async function serveStatic(
  staticRoot: string,
  requestUrl: string,
  requestHeaders: IncomingMessage["headers"],
  response: ServerResponse,
): Promise<void> {
  const url = new URL(requestUrl, "http://localhost");
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  const resolvedPath = path.normalize(path.join(staticRoot, pathname));
  const safeRoot = path.normalize(staticRoot);
  if (!resolvedPath.startsWith(safeRoot)) {
    writeHead(response, 403, {});
    response.end("Forbidden");
    return;
  }

  let finalPath = resolvedPath;
  if (!existsSync(finalPath)) {
    // SPA fallback: route-style paths (no extension, e.g. /workspace/abc) get
    // index.html so client-side routing works on hard refresh. But hashed
    // assets (/assets/foo-XXX.js, .css, .map, etc.) must NOT fall back to
    // HTML — the browser's strict-MIME check rejects HTML for module
    // <script> tags and the page crashes with "Failed to load module
    // script". Return 404 instead so a stale chunk after a fresh build
    // surfaces as a clean error rather than a misleading HTML response.
    if (url.pathname.startsWith("/assets/") || /\.[a-zA-Z0-9]+$/.test(url.pathname)) {
      // Return 404 *with the requested file's MIME* so the browser surfaces a
      // plain "asset 404" rather than the extra-loud "Refused to apply style
      // because MIME ('text/plain') is wrong" message that fires whenever a
      // 404 carries text/plain for a <link rel=stylesheet> or module script.
      // The latter masks the real problem (stale chunk hash after rebuild) in
      // a wall of MIME-policy text.
      const ext = path.extname(url.pathname);
      const ct = CONTENT_TYPES[ext] || "text/plain; charset=utf-8";
      writeHead(response, 404, { "Content-Type": ct });
      response.end("");
      return;
    }
    finalPath = path.join(staticRoot, "index.html");
  }

  try {
    const buffer = await fs.readFile(finalPath);
    const extension = path.extname(finalPath).toLowerCase();
    const contentType = CONTENT_TYPES[extension] || "application/octet-stream";
    const headers: Record<string, string> = { "Content-Type": contentType };
    if (REVALIDATED_STATIC_EXTENSIONS.has(extension)) {
      const etag = `"${createHash("sha256").update(buffer).digest("base64")}"`;
      headers.ETag = etag;
      const immutable =
        finalPath === resolvedPath &&
        url.pathname.startsWith("/assets/") &&
        HASHED_ASSET_NAME.test(url.pathname) &&
        (await isContentHashedBuild(staticRoot));
      headers["Cache-Control"] = immutable ? IMMUTABLE_ASSET_CACHE_CONTROL : "private, no-cache";
      if (etagMatches(requestHeaders["if-none-match"], etag)) {
        writeHead(response, 304, headers);
        response.end();
        return;
      }
    }
    writeHead(response, 200, headers);
    response.end(buffer);
  } catch {
    writeHead(response, 503, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("strIDEterm remote UI is unavailable until the renderer build exists.");
  }
}
