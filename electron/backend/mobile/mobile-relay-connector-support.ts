/// <reference types="node" />
import type http from "node:http";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";

import type { RelayFrameHeader, RelayReason } from "./mobile-relay-protocol.js";
import type { RelayE2eKeys } from "./mobile-crypto.js";

/**
 * The AEAD counters of one derived-key object, shared by EVERY connector instance in this process.
 *
 * WHY THEY LIVE HERE AND NOT IN THE CONNECTOR. The keys live in the process-wide session store for the
 * ticket's whole TTL, but the counters used to live in each connector instance. Pausing and re-enabling
 * the relay builds a new connector over the same store: its counters restarted at 0 under the SAME
 * `desktopToPhone` key, so the desktop sealed a second, different frame under nonce 0 — AES-GCM nonce
 * reuse, which leaks the XOR of the plaintexts and the GHASH key. (The same hole opened whenever
 * `endDeviceStreams` dropped the connector's entry while the store still held the keys.) Keyed by the
 * key object itself, in a WeakMap, the counters are exactly as long-lived as the key they belong to: a
 * new connector continues them, a replaced key starts fresh ones, and nothing outlives the key.
 * The inbound side is shared for the same reason: the phone keeps counting across our restart, and a
 * restarted -1 would refuse its next frame as a gap.
 */
export interface E2eKeyCounters {
  /** Next counter used to seal a desktop→phone frame under the key. */
  out: bigint;
  /** Highest counter accepted from the phone under the key; -1 (none yet). */
  in: bigint;
}
const e2eCountersByKeys = new WeakMap<RelayE2eKeys, E2eKeyCounters>();
export function e2eCountersFor(keys: RelayE2eKeys): E2eKeyCounters {
  let counters = e2eCountersByKeys.get(keys);
  if (!counters) {
    counters = { out: 0n, in: -1n };
    e2eCountersByKeys.set(keys, counters);
  }
  return counters;
}
export const E2E_OUT_COUNTER_LIMIT = 1n << 64n;

/**
 * The reason an OUTER `e2e.close` from this side may carry. The phone treats `unauthorized` and
 * `protocol-error` from the connector as "the whole session is refused" and re-keys (relay_e2e_proxy.dart),
 * which is right for a counter gap and wrong for one stream that merely ended badly here (an upload past
 * its bound, an early reply, a queue overflow). Those map to `normal`: the phone still fails that one
 * stream on ANY `e2e.close`, and the real cause is in this side's log.
 */
export function streamScopedCloseReason(reason: RelayReason): RelayReason {
  return reason === "protocol-error" || reason === "unauthorized" ? "normal" : reason;
}

/** The largest slice of a body this connector puts in one frame. */
export const BODY_CHUNK_BYTES = 256 * 1024;

/** AES-GCM authentication tag appended by `sealRelayE2eFrame` (the nonce is `RELAY_E2E_NONCE_BYTES`). */
export const E2E_AEAD_TAG_BYTES = 16;

/**
 * Whether an HTTP response's body is worth deflating before it crosses the e2e boundary (plan
 * 2026-09-23, decision 4): the static client bundle — JavaScript, CSS, SVG and fonts — which is where
 * the bytes are and which the browser will otherwise receive uncompressed, since the request into this
 * connector's own internal origin already asks for `identity` (`inboundHeaders`) and nothing upstream
 * of it compresses on the connector's behalf.
 *
 * NOT dynamic responses (`application/json`, `text/html`, `text/plain`, `+json`): compressing before
 * encrypting makes the ciphertext length depend on the content, which leaks it to anyone who can vary
 * part of a response that sits next to a secret (CRIME/BREACH). `/api/state` carries names and paths
 * a terminal user can choose. The gain on those is kilobytes against a megabyte bundle, so the trade
 * is all risk. Never a `Content-Encoding` this response already carries — this connector does not
 * re-encode an encoding it does not understand.
 */
const COMPRESSIBLE_ESSENCES = new Set([
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "text/css",
  "image/svg+xml",
  "application/vnd.ms-fontobject",
  "application/x-font-ttf",
  "application/x-font-opentype",
  "application/x-font-truetype",
  "application/font-sfnt",
]);

/**
 * Font formats that are compressed containers already — WOFF2 is Brotli inside, WOFF zlib. Deflating
 * them again spends CPU on both ends to make the body slightly larger.
 */
const PRECOMPRESSED_FONT_ESSENCES = new Set(["font/woff", "font/woff2", "application/font-woff"]);

export function isCompressibleResponse(response: IncomingMessage): boolean {
  if (response.headers["content-encoding"]) return false;
  const contentType = response.headers["content-type"];
  const essence = (Array.isArray(contentType) ? contentType[0] : contentType)?.split(";")[0]?.trim().toLowerCase();
  if (!essence) return false;
  if (PRECOMPRESSED_FONT_ESSENCES.has(essence)) return false;
  // Every other `font/*` subtype (ttf, otf, sfnt, collection): listing them one by one is how one gets
  // missed.
  return essence.startsWith("font/") || COMPRESSIBLE_ESSENCES.has(essence);
}

export type RelayConnectorState =
  | "idle"
  | "connecting"
  | "authenticating"
  /**
   * The key is proven and the relay has asked for this desktop's revocations (protocol v2, plan §3).
   *
   * A state of its own rather than a longer `authenticating`, because the two fail for different
   * reasons and a diagnostic that cannot tell them apart is a diagnostic that sends someone looking
   * at the wrong half: `authenticating` means the relay has not accepted the key, `syncing` means it
   * has and this side has not finished answering.
   */
  | "syncing"
  | "ready"
  | "draining"
  | "closed";

export interface HttpStream {
  request: http.ClientRequest;
  /** Flow-control window towards the relay, in bytes. */
  window: number;
  /** Bytes queued because the window is exhausted. */
  queue: Buffer[];
  queuedBytes: number;
  /** Next sequence number for an outbound `http.response.body`. */
  outSeq: number;
  /** Highest sequence accepted from the relay on this stream. */
  inSeq: number;
  response: IncomingMessage | null;
  bytesOut: number;
  /**
   * Cumulative request-body bytes accepted so far. The plaintext path is already bounded by the
   * Worker before a byte reaches this connector; an e2e-wrapped one is not — the Worker cannot see
   * an inner frame at all (plan 2026-09-23, §P3 acceptance) — so this is the ONLY enforcement of
   * `RELAY_MAX_HTTP_REQUEST_BODY_BYTES` for that path, and it costs the plaintext path nothing to
   * share it.
   */
  bytesIn: number;
  ended: boolean;
  timer: NodeJS.Timeout | null;
  /**
   * Non-null while this response's body is being accumulated for deflate (plan 2026-09-23,
   * decision 4) rather than relayed as it arrives — set once, at `http.response.start` time, for an
   * e2e-wrapped stream whose response is text-typed and carries no `Content-Encoding` of its own.
   * Null for every other stream: the ordinary flow-controlled pass-through this connector already
   * did before decision 4 existed, byte for byte.
   */
  pendingRawChunks: Buffer[] | null;
}

export interface WsStream {
  socket: WebSocket;
  window: number;
  /** `final` is false on every fragment but the last of one browser message. */
  queue: { data: Buffer; binary: boolean; final: boolean }[];
  queuedBytes: number;
  outSeq: number;
  inSeq: number;
  opened: boolean;
  /**
   * An e2e stream's own end (local socket closed or errored), held until the data queued before it
   * has gone out and the window can take it: sealed without that check, the relay may drop the frame
   * and the phone's single per-session counter is left with a hole.
   */
  pendingClose: RelayFrameHeader | null;
}

export function* sliceBody(chunk: Buffer): Generator<Buffer> {
  if (chunk.length <= BODY_CHUNK_BYTES) {
    yield chunk;
    return;
  }
  for (let offset = 0; offset < chunk.length; offset += BODY_CHUNK_BYTES) {
    yield chunk.subarray(offset, Math.min(offset + BODY_CHUNK_BYTES, chunk.length));
  }
}

export interface E2eDeviceSession {
  keys: RelayE2eKeys;
  /** Local, non-secret identity for this derived-key generation. Never reset on counter wrap. */
  generation: bigint;
  /** Counters of `keys`, shared with every other connector instance in this process. */
  counters: E2eKeyCounters;
}

export interface E2eStreamOwner {
  deviceId: string;
  generation: bigint;
}

/** The connector's mutable socket state, shared by reference with its extracted modules. */
export interface RelayConnectorShared {
  socket: WebSocket | null;
  sessionId: string;
}
