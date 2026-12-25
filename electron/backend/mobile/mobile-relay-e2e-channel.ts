/// <reference types="node" />

import { WebSocket } from "ws";
import { getLogger } from "../logger.js";
import {
  decodeRelayFrame,
  encodeRelayFrame,
  RELAY_PROTOCOL_VERSION,
  RelayFrameError,
  type RelayFrameHeader,
  type RelayReason,
} from "./mobile-relay-protocol.js";
import { RELAY_E2E_NONCE_BYTES, openRelayE2eFrame, relayE2eCounterOf, sealRelayE2eFrame } from "./mobile-crypto.js";
import {
  E2E_AEAD_TAG_BYTES,
  E2E_OUT_COUNTER_LIMIT,
  e2eCountersFor,
  streamScopedCloseReason,
} from "./mobile-relay-connector-support.js";
import type {
  RelayConnectorShared,
  E2eDeviceSession,
  E2eStreamOwner,
  HttpStream,
  WsStream,
} from "./mobile-relay-connector-support.js";
import type { RelayConnectorOptions } from "./mobile-relay-connector.js";

const log = getLogger("mobile-relay-connector");

export interface MobileRelayE2eChannelCtx {
  options: RelayConnectorOptions;
  shared: RelayConnectorShared;
  e2eDeviceSessions: Map<string, E2eDeviceSession>;
  e2eExhaustedDevices: Set<string>;
  e2eOuterDeviceId: Map<string, E2eStreamOwner>;
  e2eEndedOuterDevice: Map<string, E2eStreamOwner>;
  e2eOuterToInner: Map<string, string>;
  e2eInnerToOuter: Map<string, E2eStreamOwner & { outerId: string }>;
  e2eOuterSeq: Map<string, number>;
  httpStreams: Map<string, HttpStream>;
  wsStreams: Map<string, WsStream>;
  stats: { lastError: string };
  send: (header: RelayFrameHeader, payload?: Buffer) => boolean;
  dispatchViewerFrame: (header: RelayFrameHeader, payload: Buffer) => void;
  writeHttpBody: (header: RelayFrameHeader, payload: Buffer, onConsumed?: () => void) => void;
  endHttpStream: (streamId: string, reason: RelayReason) => void;
  endWsStream: (streamId: string, code: number, reason: RelayReason) => void;
}

/** The end-to-end encrypted channel of one relay connector: key sessions, outer streams, sealing. */
export function createMobileRelayE2eChannel(ctx: MobileRelayE2eChannelCtx) {
  const {
    options,
    shared,
    e2eDeviceSessions,
    e2eExhaustedDevices,
    e2eOuterDeviceId,
    e2eEndedOuterDevice,
    e2eOuterToInner,
    e2eInnerToOuter,
    e2eOuterSeq,
    httpStreams,
    wsStreams,
    stats,
    send,
    dispatchViewerFrame,
    writeHttpBody,
    endHttpStream,
    endWsStream,
  } = ctx;

  const MAX_ENDED_OUTER_STREAMS = 512;

  /**
   * The device's current derived-key session, or null if none is on offer (an unpaired build, an
   * expired ticket, or a device this connector has never derived a key for). The counters here are
   * start at zero ONLY for a `RelayE2eKeys` object that has never been used (`e2eCountersFor`) —
   * `put()` in `mobile-relay-e2e-session-store.ts` replaces the whole entry on a fresh
   * `remote.webSession.issue`, so a new object reference is a new key, and only a new key may start its
   * nonce counter over. The local `generation` is per connector instance and says nothing about nonces.
   */
  let nextE2eGeneration = 1n;
  function e2eSessionFor(deviceId: string): E2eDeviceSession | null {
    const keys = options.e2eSessionStore?.get(deviceId) ?? null;
    if (!keys) {
      e2eDeviceSessions.delete(deviceId);
      return null;
    }
    const existing = e2eDeviceSessions.get(deviceId);
    if (existing && existing.keys === keys) {
      return e2eExhaustedDevices.has(deviceId) ? null : existing;
    }
    e2eExhaustedDevices.delete(deviceId);
    const fresh: E2eDeviceSession = { keys, generation: nextE2eGeneration++, counters: e2eCountersFor(keys) };
    e2eDeviceSessions.set(deviceId, fresh);
    // A key whose counter space ran out under an earlier instance stays unusable for sealing.
    if (fresh.counters.out >= E2E_OUT_COUNTER_LIMIT) {
      e2eExhaustedDevices.add(deviceId);
      return null;
    }
    return fresh;
  }

  function nextE2eOuterSeq(outerId: string): number {
    const next = e2eOuterSeq.get(outerId) ?? 0;
    e2eOuterSeq.set(outerId, next + 1);
    return next;
  }

  /** Ends one multiplexed e2e stream: forgets its wiring and, if an inner stream ever existed, ends it. */
  function endE2eOuterStream(outerId: string, reason: RelayReason): void {
    const innerId = e2eOuterToInner.get(outerId);
    e2eOuterToInner.delete(outerId);
    const endedOwner = e2eOuterDeviceId.get(outerId);
    if (endedOwner) {
      e2eEndedOuterDevice.delete(outerId);
      e2eEndedOuterDevice.set(outerId, endedOwner);
      if (e2eEndedOuterDevice.size > MAX_ENDED_OUTER_STREAMS) {
        e2eEndedOuterDevice.delete(e2eEndedOuterDevice.keys().next().value as string);
      }
    }
    e2eOuterDeviceId.delete(outerId);
    e2eOuterSeq.delete(outerId);
    if (innerId) {
      e2eInnerToOuter.delete(innerId);
      endHttpStream(innerId, reason);
      endWsStream(innerId, 1011, reason);
    }
  }

  /**
   * Same local cleanup as {@link endE2eOuterStream}, PLUS an outer `e2e.close` sent to the relay —
   * the two are separate functions because `endE2eBadFrame` (a frame that failed to authenticate)
   * has no key it could seal a WRAPPED reply under either, so it already sends its own unwrapped
   * `e2e.close` before calling the local-only cleanup. This is the sibling for the OTHER place a
   * stream can die from this side: `sendE2eWrapped` failing to deliver an outgoing frame at all.
   */
  function endE2eOuterStreamAndNotify(outerId: string, reason: RelayReason): void {
    send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.close",
      src: "connector",
      dst: "viewer",
      s: shared.sessionId,
      id: outerId,
      e: reason,
    });
    endE2eOuterStream(outerId, reason);
  }

  /**
   * Ends ONE e2e inner stream from this side and tells the phone with a stream-scoped outer
   * `e2e.close` (see {@link streamScopedCloseReason}). Returns false for a plaintext stream, which the
   * caller ends the way it always did.
   *
   * WHY NOT A SEALED `http.cancel` / `ws.close` / `flow.overflow`. Those are `e2e.data` the relay charges
   * against the stream's window; sealed while the window is spent they can be dropped, and every dropped
   * sealed frame is a counter gap that makes the phone refuse the whole session. The outer close is
   * unsealed (it consumes no counter) and costs no window. The phone ignored the inner `http.cancel`
   * anyway, so the stream used to just hang until its own timeout.
   */
  function endE2eInnerStream(streamId: string, reason: RelayReason): boolean {
    const wrapping = e2eInnerToOuter.get(streamId);
    if (!wrapping) return false;
    log.warn("relay e2e stream ended by the connector", { stream: wrapping.outerId.slice(-8), cause: reason });
    send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.close",
      src: "connector",
      dst: "viewer",
      s: shared.sessionId,
      id: wrapping.outerId,
      e: streamScopedCloseReason(reason),
    });
    endE2eOuterStream(wrapping.outerId, reason);
    return true;
  }

  /**
   * A frame that failed to authenticate, decode, or arrived out of order under its key.
   *
   * NEVER A PLAINTEXT FALLBACK (plan §P3 acceptance) — the only two things this does are tell the
   * phone the stream is over and end whatever inner stream it had reached. Nothing here inspects
   * `payload` as anything other than opaque bytes that failed to open.
   */
  function endE2eBadFrame(
    outerId: string,
    code: "protocol-error" | "unauthorized" = "protocol-error",
    cause = "relay-e2e-auth-failed",
  ): void {
    // `cause` is the REAL reason (counter gap, bad tag, malformed frame...). It used to be a hard-coded
    // "auth-failed", so a relay that dropped a frame was logged as an authentication failure right
    // after its own `relay-e2e-counter-gap` line, which sent the diagnosis the wrong way.
    stats.lastError = cause;
    log.warn("relay e2e frame refused", { code: cause });
    send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.close",
      src: "connector",
      dst: "viewer",
      s: shared.sessionId,
      id: outerId,
      e: code,
    });
    endE2eOuterStream(outerId, code);
  }

  function onE2eOpen(header: RelayFrameHeader): void {
    const outerId = header.id as string;
    const deviceId = header.d as string | undefined;
    const session = deviceId ? e2eSessionFor(deviceId) : null;
    if (!deviceId || !session) {
      log.warn("relay e2e open refused: no session key for the relay-stamped device", {
        code: deviceId ? "relay-e2e-no-session-key" : "relay-e2e-device-missing",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "unauthorized", deviceId ? "relay-e2e-no-session-key" : "relay-e2e-device-missing");
      return;
    }
    if (e2eOuterDeviceId.has(outerId)) {
      // A repeated `e2e.open` on the same outer id is either a bug or a replay; both are refused.
      log.warn("relay e2e open refused: outer stream id already open", {
        code: "relay-e2e-open-refused",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-open-refused");
      return;
    }
    e2eOuterDeviceId.set(outerId, { deviceId, generation: session.generation });
  }

  function onE2eData(header: RelayFrameHeader, payload: Buffer): void {
    const outerId = header.id as string;
    const liveOwner = e2eOuterDeviceId.get(outerId);
    const owner = liveOwner ?? e2eEndedOuterDevice.get(outerId);
    if (!owner) {
      log.warn("relay e2e frame for an unknown stream", {
        code: "relay-e2e-unknown-stream",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-unknown-stream");
      return;
    }
    const session = e2eSessionFor(owner.deviceId);
    if (!session) {
      log.warn("relay e2e frame refused: no session key for the stream's device", {
        code: "relay-e2e-no-session-key",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "unauthorized", "relay-e2e-no-session-key");
      return;
    }
    if (session.generation !== owner.generation) {
      log.warn("relay e2e frame belongs to a replaced key session", {
        code: "relay-e2e-session-replaced",
      });
      endE2eOuterStreamAndNotify(outerId, "unauthorized");
      return;
    }
    if (payload.length < RELAY_E2E_NONCE_BYTES) {
      log.warn("relay e2e frame too short to carry a nonce", {
        code: "relay-e2e-malformed-frame",
        stream: outerId.slice(-8),
        length: payload.length,
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-malformed-frame");
      return;
    }
    let counter: bigint;
    try {
      counter = relayE2eCounterOf(payload.subarray(0, RELAY_E2E_NONCE_BYTES));
    } catch {
      log.warn("relay e2e frame nonce is not a valid counter", {
        code: "relay-e2e-malformed-frame",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-malformed-frame");
      return;
    }
    // The counter must be EXACTLY the next one. The channel is FIFO end to end, so a gap is never
    // legitimate: it means a frame was dropped (a relay that edits the stream, or a transport that
    // lost one), and every later frame is then a gap too — the session is refused from here on and
    // the phone re-issues. A repeated or reordered counter is refused the same way, BEFORE decryption
    // is even attempted, whether or not the ciphertext happens to still authenticate.
    if (counter !== session.counters.in + 1n) {
      log.warn("relay e2e frame out of sequence", {
        code: "relay-e2e-counter-gap",
        stream: outerId.slice(-8),
        expected: String(session.counters.in + 1n),
        received: String(counter),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-counter-gap");
      return;
    }
    // AAD = the canonical outer header bytes, exactly as received — never reconstructed, so this
    // reproduces precisely what the sender authenticated (plan decision 2; see
    // `relay/worker`'s own note on why the relay must never rewrite `s`/`id` on this frame).
    const aad = Buffer.from(JSON.stringify(header), "utf8");
    let innerBytes: Buffer;
    try {
      innerBytes = openRelayE2eFrame(payload, session.keys.phoneToDesktop, aad);
    } catch {
      // A bad AEAD tag ends the stream. Never a plaintext fallback.
      log.warn("relay e2e frame failed to authenticate", {
        code: "relay-e2e-aead-failed",
        stream: outerId.slice(-8),
        counter: String(counter),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-aead-failed");
      return;
    }
    session.counters.in = counter;
    // A frame for a stream that already ended here is authentic and counted, and nothing else.
    if (!liveOwner) return;

    let innerFrame: { header: RelayFrameHeader; payload: Buffer };
    try {
      const decoded = decodeRelayFrame(innerBytes);
      innerFrame = { header: decoded.header, payload: Buffer.from(decoded.payload) };
    } catch {
      log.warn("relay e2e inner frame could not be decoded", {
        code: "relay-e2e-malformed-frame",
        stream: outerId.slice(-8),
      });
      endE2eBadFrame(outerId, "protocol-error", "relay-e2e-malformed-frame");
      return;
    }

    const innerId = innerFrame.header.id;
    const innerKnownBefore = e2eOuterToInner.has(outerId);
    if (innerId) {
      const knownInnerId = e2eOuterToInner.get(outerId);
      if (!knownInnerId) {
        e2eOuterToInner.set(outerId, innerId);
        e2eInnerToOuter.set(innerId, { ...owner, outerId });
      } else if (knownInnerId !== innerId) {
        // A stream may not change which inner id it multiplexes mid-flight.
        log.warn("relay e2e stream changed its inner id", {
          code: "relay-e2e-inner-id-changed",
          stream: outerId.slice(-8),
          type: innerFrame.header.t,
        });
        endE2eBadFrame(outerId, "protocol-error", "relay-e2e-inner-id-changed");
        return;
      }
    }
    // Credit the opaque ciphertext only after the inner frame has been accepted. HTTP request
    // bodies can remain in Node's writable buffer, so wait for its write callback before returning
    // that part of the relay's bounded per-stream window.
    const ingressSocket = shared.socket;
    const ingressHttpStream = innerFrame.header.t === "http.request.body" ? httpStreams.get(innerId as string) : null;
    // A body chunk for an inner stream that already ended HERE (the server answered early, the request
    // timed out, it was too large) is not a violation: the phone cannot know yet and its chunks are
    // already in flight. It is authentic, counted above, credited and dropped. Refusing it used to end
    // the whole session (`e2e.close protocol-error`, which the phone treats as session-fatal). Only a
    // body for a stream that never had a start is still refused.
    const endedHere = innerFrame.header.t === "http.request.body" && !ingressHttpStream && innerKnownBefore;
    if (innerFrame.header.t === "http.request.body" && !ingressHttpStream && !endedHere) {
      log.warn("relay e2e request body for an unknown inner http stream", {
        code: "relay-e2e-unknown-inner-stream",
        stream: outerId.slice(-8),
        type: innerFrame.header.t,
      });
      endE2eOuterStreamAndNotify(outerId, "protocol-error");
      return;
    }
    const creditIngress = (): void => {
      if (
        e2eOuterDeviceId.get(outerId)?.generation !== owner.generation ||
        (ingressHttpStream && httpStreams.get(innerId as string) !== ingressHttpStream) ||
        shared.socket !== ingressSocket ||
        !shared.socket ||
        shared.socket.readyState !== WebSocket.OPEN
      )
        return;
      try {
        shared.socket.send(
          encodeRelayFrame({
            v: RELAY_PROTOCOL_VERSION,
            t: "flow.credit",
            src: "connector",
            dst: "viewer",
            s: shared.sessionId,
            id: outerId,
            w: payload.length,
          }),
        );
      } catch {
        log.warn("relay e2e flow credit could not be sent", {
          code: "relay-e2e-credit-send-failed",
          stream: outerId.slice(-8),
        });
        endE2eOuterStreamAndNotify(outerId, "protocol-error");
      }
    };
    if (endedHere) {
      creditIngress();
    } else if (innerFrame.header.t === "http.request.body") {
      writeHttpBody(innerFrame.header, innerFrame.payload, creditIngress);
    } else {
      dispatchViewerFrame(innerFrame.header, innerFrame.payload);
      creditIngress();
    }
  }

  function onE2eClose(header: RelayFrameHeader): void {
    endE2eOuterStream(header.id as string, header.e ?? "normal");
  }

  /** The inner frame exactly as `sendE2eWrapped` encodes it before sealing. */
  function e2eInnerHeader(header: RelayFrameHeader): RelayFrameHeader {
    return { ...header, ...(header.s === undefined ? {} : { s: shared.sessionId }) };
  }

  /**
   * What sending [header] with a [payloadLength]-byte payload takes out of the stream's flow window.
   * The relay charges a plaintext stream on the payload alone, but charges an e2e stream on the whole
   * `e2e.data` payload — the sealed inner frame: its length prefix, its JSON header, the body, the
   * nonce and the AEAD tag — and the viewer credits back that same number. Charging the plaintext
   * length here let a full window of sealed frames overshoot what the relay had left; the relay then
   * dropped the frame and the single per-session counter was left with a hole.
   */
  function flowCost(streamId: string, header: RelayFrameHeader, payloadLength: number): number {
    if (!e2eInnerToOuter.has(streamId)) return payloadLength;
    return (
      4 +
      Buffer.byteLength(JSON.stringify(e2eInnerHeader(header)), "utf8") +
      payloadLength +
      RELAY_E2E_NONCE_BYTES +
      E2E_AEAD_TAG_BYTES
    );
  }

  /**
   * Wraps [header]/[payload] — an otherwise-plaintext viewer-bound frame `send()` is about to emit
   * for an e2e-multiplexed inner stream — as `e2e.data`, sealed under the key generation that opened
   * the outer stream. Called from `send()` alone, so every existing caller (the HTTP and WS bridges, `flow.credit`,
   * `http.cancel`, …) is wrapped identically without having to know it is happening.
   */
  function sendE2eWrapped(
    wrapping: E2eStreamOwner & { outerId: string },
    header: RelayFrameHeader,
    payload?: Buffer,
  ): boolean {
    if (!shared.socket || shared.socket.readyState !== WebSocket.OPEN) return false;
    const session = e2eSessionFor(wrapping.deviceId);
    if (!session) {
      stats.lastError = "relay-e2e-key-missing";
      log.warn("relay e2e session key vanished before a reply could be sealed", {
        code: "relay-e2e-key-missing",
        stream: wrapping.outerId.slice(-8),
        type: header.t,
      });
      // The caller (`send()`) is used from many sites (`flushHttpQueue`, `flushWsQueue`, …) that do
      // not all check its boolean result — most existing ones never had a reason to, since plaintext
      // `send()` only ever failed when the whole socket was down. A vanished key is a NEW failure
      // mode with no such excuse to leave silent: without ending the local stream here, a browser
      // request could sit unanswered until its own timeout instead of failing promptly.
      endE2eOuterStreamAndNotify(wrapping.outerId, "protocol-error");
      return false;
    }
    if (session.generation !== wrapping.generation) {
      // Once per stream: a body flusher retries on every credit and used to repeat this line per frame.
      if (e2eOuterDeviceId.has(wrapping.outerId)) {
        log.warn("relay e2e reply belongs to a replaced key session", {
          code: "relay-e2e-session-replaced",
          stream: wrapping.outerId.slice(-8),
        });
      }
      endE2eOuterStreamAndNotify(wrapping.outerId, "unauthorized");
      return false;
    }
    if (header.t === "flow.credit") {
      // Flow control is outer transport metadata. The relay must see credits so it can replenish
      // the ciphertext window without learning or parsing the encrypted inner frame.
      try {
        shared.socket.send(
          encodeRelayFrame({
            v: RELAY_PROTOCOL_VERSION,
            t: "flow.credit",
            src: "connector",
            dst: "viewer",
            s: shared.sessionId,
            id: wrapping.outerId,
            w: header.w ?? 0,
          }),
        );
        return true;
      } catch {
        log.warn("relay e2e outer flow credit could not be sent", {
          code: "relay-e2e-credit-send-failed",
          stream: wrapping.outerId.slice(-8),
        });
        endE2eOuterStreamAndNotify(wrapping.outerId, "protocol-error");
        return false;
      }
    }
    if (session.counters.out >= E2E_OUT_COUNTER_LIMIT) {
      log.warn("relay e2e outgoing counter exhausted; ending the device's streams", {
        code: "relay-e2e-counter-exhausted",
        stream: wrapping.outerId.slice(-8),
      });
      e2eExhaustedDevices.add(wrapping.deviceId);
      for (const [outerId, owner] of e2eOuterDeviceId) {
        if (owner.deviceId === wrapping.deviceId) endE2eOuterStreamAndNotify(outerId, "protocol-error");
      }
      return false;
    }
    const innerHeader = e2eInnerHeader(header);
    let innerBytes: Buffer;
    try {
      innerBytes = Buffer.from(encodeRelayFrame(innerHeader, payload));
    } catch (error) {
      stats.lastError = error instanceof RelayFrameError ? error.code : "encode-failed";
      log.warn("relay e2e inner frame could not be encoded", {
        code: stats.lastError,
        stream: wrapping.outerId.slice(-8),
        type: header.t,
      });
      endE2eOuterStreamAndNotify(wrapping.outerId, "protocol-error");
      return false;
    }
    const counter = session.counters.out;
    session.counters.out += 1n;
    const outerHeader: RelayFrameHeader = {
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.data",
      src: "connector",
      dst: "viewer",
      s: shared.sessionId,
      id: wrapping.outerId,
      q: nextE2eOuterSeq(wrapping.outerId),
    };
    const aad = Buffer.from(JSON.stringify(outerHeader), "utf8");
    const sealed = sealRelayE2eFrame(innerBytes, session.keys.desktopToPhone, counter, aad);
    // The relay charges its connector->viewer window for this stream on exactly `sealed.length` and the
    // viewer hands the same number back as a credit, so the local window is charged on it too. The
    // body flushers already checked that this size fits (`flowCost`); a control frame (start, end,
    // cancel, `ws.opened`) is charged here as well rather than skipped, or its credit would come back
    // for bytes that were never taken out and inflate the window past what the relay has left.
    const owner = httpStreams.get(header.id as string) ?? wsStreams.get(header.id as string);
    if (owner) owner.window -= sealed.length;
    try {
      shared.socket.send(encodeRelayFrame(outerHeader, sealed));
      return true;
    } catch (error) {
      stats.lastError = error instanceof RelayFrameError ? error.code : "send-failed";
      log.warn("relay e2e sealed frame could not be sent", {
        code: stats.lastError,
        stream: wrapping.outerId.slice(-8),
        type: header.t,
      });
      // The socket itself is what just failed to send, so a follow-up e2e.close attempt below is a
      // best-effort courtesy, not something to depend on — the local cleanup half of
      // `endE2eOuterStreamAndNotify` is what actually matters here, and always runs regardless.
      endE2eOuterStreamAndNotify(wrapping.outerId, "protocol-error");
      return false;
    }
  }

  return {
    endE2eOuterStreamAndNotify,
    endE2eInnerStream,
    onE2eOpen,
    onE2eData,
    onE2eClose,
    flowCost,
    sendE2eWrapped,
  };
}
