/// <reference types="node" />

import http from "node:http";
import zlib from "node:zlib";
import type { IncomingMessage } from "node:http";
import { getLogger } from "../logger.js";
import {
  RELAY_FLOW_CREDIT_BYTES,
  RELAY_MAX_HTTP_REQUEST_BODY_BYTES,
  RELAY_MAX_HTTP_RESPONSE_BODY_BYTES,
  RELAY_PROTOCOL_VERSION,
  RELAY_STREAM_QUEUE_BYTES,
  type RelayFrameHeader,
  type RelayHeaderList,
  type RelayReason,
} from "./mobile-relay-protocol.js";
import { isCompressibleResponse, sliceBody } from "./mobile-relay-connector-support.js";
import type { RelayConnectorShared, HttpStream } from "./mobile-relay-connector-support.js";
import type { RelayConnectorOptions } from "./mobile-relay-connector.js";

const log = getLogger("mobile-relay-connector");

export interface MobileRelayHttpStreamsCtx {
  options: RelayConnectorOptions;
  shared: RelayConnectorShared;
  agent: http.Agent;
  httpRequestTimeoutMs: number;
  httpStreams: Map<string, HttpStream>;
  e2eInnerToOuter: Map<string, { deviceId: string }>;
  stats: { lastError: string; httpStreams: number; bytesIn: number; bytesOut: number; overflows: number };
  send: (header: RelayFrameHeader, payload?: Buffer) => boolean;
  inboundHeaders: (list: RelayHeaderList, e2eDeviceId?: string) => Record<string, string | string[]>;
  outboundHeaders: (response: IncomingMessage) => RelayHeaderList;
  flowCost: (streamId: string, header: RelayFrameHeader, payloadLength: number) => number;
  endE2eInnerStream: (streamId: string, reason: RelayReason) => boolean;
}

/** The HTTP bridge of one relay connector: one local request per relayed stream. */
export function createMobileRelayHttpStreams(ctx: MobileRelayHttpStreamsCtx) {
  const {
    options,
    shared,
    agent,
    httpRequestTimeoutMs,
    httpStreams,
    e2eInnerToOuter,
    stats,
    send,
    inboundHeaders,
    outboundHeaders,
    flowCost,
    endE2eInnerStream,
  } = ctx;

  // -------------------------------------------------------------------------
  // HTTP bridge
  // -------------------------------------------------------------------------

  function startHttpStream(header: RelayFrameHeader): void {
    const streamId = header.id as string;
    if (httpStreams.has(streamId)) {
      // A repeated stream id on one session is a replay, not a retry.
      failStream(streamId, "protocol-error");
      return;
    }
    const request = http.request({
      agent,
      host: options.internalOrigin.host,
      port: options.internalOrigin.port,
      method: header.m,
      // `header.u` has already been proven origin-form by the frame decoder, and it is joined to
      // nothing: `host`/`port` come from `internalOrigin` alone.
      path: header.u,
      headers: inboundHeaders(header.h ?? [], e2eInnerToOuter.get(streamId)?.deviceId),
    });

    const stream: HttpStream = {
      request,
      window: RELAY_FLOW_CREDIT_BYTES,
      queue: [],
      queuedBytes: 0,
      outSeq: 0,
      inSeq: -1,
      response: null,
      bytesOut: 0,
      bytesIn: 0,
      ended: false,
      timer: null,
      pendingRawChunks: null,
    };
    httpStreams.set(streamId, stream);
    stats.httpStreams += 1;

    armRequestTimer(streamId, stream);

    request.on("response", (response) => {
      if (httpStreams.get(streamId) !== stream) {
        response.destroy();
        return;
      }
      stream.response = response;
      if (stream.timer) {
        clearTimeout(stream.timer);
        stream.timer = null;
      }
      // Compression only ever applies to an e2e-wrapped stream: the plaintext path is relayed to a
      // Worker that would otherwise have to preserve `Content-Encoding` byte-perfectly across two
      // hops for no gain on a loopback hop (see `inboundHeaders`), and this connector has no way to
      // ask the phone-side proxy to inflate on a build that predates decision 4.
      const compress = e2eInnerToOuter.has(streamId) && isCompressibleResponse(response);
      if (compress) stream.pendingRawChunks = [];
      const headers = outboundHeaders(response);
      let responseStartSent: boolean;
      if (compress) {
        // The compressed length is not known until the whole body has arrived (deflated as one
        // block below); a stale `Content-Length` would corrupt how the phone-side proxy — and, past
        // it, the WebView — parses the body, so it is dropped rather than corrected. Its absence is
        // exactly what tells `http.HttpServer` on the proxy's side to chunk the response instead.
        const withoutLength = headers.filter(([name]) => name !== "content-length");
        withoutLength.push(["content-encoding", "deflate"]);
        responseStartSent = send({
          v: RELAY_PROTOCOL_VERSION,
          t: "http.response.start",
          src: "connector",
          dst: "viewer",
          s: shared.sessionId,
          id: streamId,
          c: response.statusCode ?? 502,
          h: withoutLength,
        });
      } else {
        responseStartSent = send({
          v: RELAY_PROTOCOL_VERSION,
          t: "http.response.start",
          src: "connector",
          dst: "viewer",
          s: shared.sessionId,
          id: streamId,
          c: response.statusCode ?? 502,
          h: headers,
        });
      }
      if (!responseStartSent || httpStreams.get(streamId) !== stream) {
        response.destroy();
        return;
      }
      response.on("data", (chunk: Buffer) => {
        if (httpStreams.get(streamId) !== stream) return;
        stream.bytesOut += chunk.length;
        if (stream.bytesOut > RELAY_MAX_HTTP_RESPONSE_BODY_BYTES) {
          failStream(streamId, "too-large");
          return;
        }
        if (stream.pendingRawChunks) {
          stream.pendingRawChunks.push(chunk);
          return;
        }
        for (const slice of sliceBody(chunk)) enqueueResponseBody(streamId, stream, slice);
      });
      response.on("end", () => {
        if (httpStreams.get(streamId) !== stream) return;
        if (stream.pendingRawChunks) {
          const raw = stream.pendingRawChunks;
          stream.pendingRawChunks = null;
          let deflated: Buffer;
          try {
            deflated = zlib.deflateRawSync(Buffer.concat(raw));
          } catch (error) {
            // Already committed to `content-encoding: deflate` in the header frame sent above —
            // there is no correct plaintext fallback left to send, only a clean failure.
            stats.lastError = error instanceof Error ? error.message : "deflate-failed";
            failStream(streamId, "protocol-error");
            return;
          }
          for (const slice of sliceBody(deflated)) enqueueResponseBody(streamId, stream, slice);
        }
        stream.ended = true;
        flushHttpQueue(streamId, stream);
      });
      response.on("error", () => failStream(streamId, "protocol-error"));
    });
    request.on("error", (error: Error) => {
      stats.lastError = error.message;
      failStream(streamId, "protocol-error");
    });
  }

  /**
   * Whether an INNER frame's `q` is the next one of its stream. Inside an e2e-wrapped stream the
   * phone numbers its own frames from 0 and the relay cannot see them, so a gap is a frame that was
   * dropped: refused, not tolerated. A plaintext stream is numbered by the Worker, which keeps its
   * own (strictly increasing) contract — unchanged.
   */
  function isNextInnerSequence(streamId: string, sequence: number, lastSequence: number): boolean {
    return e2eInnerToOuter.has(streamId) ? sequence === lastSequence + 1 : sequence > lastSequence;
  }

  /**
   * The request's idle bound: no progress for `httpRequestTimeoutMs` before the desktop has started
   * answering. Re-armed on every received body chunk and again at the request's end, and cleared when the
   * response starts. It used to be armed once at request start, so any upload longer than 30 s was
   * killed mid-body (and, via the stream's in-flight chunks, the session with it).
   */
  function armRequestTimer(streamId: string, stream: HttpStream): void {
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = setTimeout(() => {
      if (httpStreams.get(streamId) === stream) failStream(streamId, "timeout");
    }, httpRequestTimeoutMs);
    stream.timer.unref?.();
  }

  function writeHttpBody(header: RelayFrameHeader, payload: Buffer, onConsumed?: () => void): void {
    const streamId = header.id as string;
    const stream = httpStreams.get(streamId);
    if (!stream) return;
    const sequence = header.q ?? 0;
    if (!isNextInnerSequence(streamId, sequence, stream.inSeq)) {
      failStream(streamId, "protocol-error");
      return;
    }
    stream.inSeq = sequence;
    if (!stream.response) armRequestTimer(streamId, stream);
    stream.bytesIn += payload.length;
    // The plaintext path is already bounded by the Worker before a byte reaches this connector; an
    // e2e-wrapped one is not, since the Worker never sees the inner frame at all — this is that
    // enforcement, over the INNER (decrypted) body (plan 2026-09-23, §P3 acceptance).
    if (stream.bytesIn > RELAY_MAX_HTTP_REQUEST_BODY_BYTES) {
      failStream(streamId, "too-large");
      return;
    }
    stats.bytesIn += payload.length;
    if (onConsumed) {
      stream.request.write(payload, (error?: Error | null) => {
        if (!error) onConsumed();
      });
    } else {
      stream.request.write(payload);
    }
  }

  function endHttpRequestBody(header: RelayFrameHeader): void {
    const stream = httpStreams.get(header.id as string);
    if (!stream) return;
    if (!stream.response) armRequestTimer(header.id as string, stream);
    stream.request.end();
  }

  function enqueueResponseBody(streamId: string, stream: HttpStream, chunk: Buffer): void {
    if (httpStreams.get(streamId) !== stream) return;
    stream.queue.push(chunk);
    stream.queuedBytes += chunk.length;
    if (stream.queuedBytes > RELAY_STREAM_QUEUE_BYTES) {
      // A viewer that cannot keep up. Ending the stream is the only bounded answer: the alternative
      // is holding an unbounded amount of somebody's terminal output in this process.
      stats.overflows += 1;
      // An e2e stream is ended by `failStream` with an outer close instead of a sealed `flow.overflow`,
      // which would be charged to the very window that is exhausted.
      if (!e2eInnerToOuter.has(streamId)) {
        send({
          v: RELAY_PROTOCOL_VERSION,
          t: "flow.overflow",
          src: "connector",
          dst: "viewer",
          s: shared.sessionId,
          id: streamId,
          e: "queue-overflow",
        });
      }
      failStream(streamId, "queue-overflow");
      return;
    }
    flushHttpQueue(streamId, stream);
    // Pausing the local response is what makes the bound real rather than decorative: without it
    // the desktop keeps producing into a queue that is already over its watermark.
    if (stream.queuedBytes > RELAY_STREAM_QUEUE_BYTES / 2) stream.response?.pause();
  }

  function flushHttpQueue(streamId: string, stream: HttpStream): void {
    const wrapped = e2eInnerToOuter.has(streamId);
    while (stream.queue.length > 0 && stream.window > 0) {
      if (httpStreams.get(streamId) !== stream || (wrapped && !e2eInnerToOuter.has(streamId))) return;
      const chunk = stream.queue[0] as Buffer;
      const header: RelayFrameHeader = {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.response.body",
        src: "connector",
        dst: "viewer",
        s: shared.sessionId,
        id: streamId,
        q: stream.outSeq,
      };
      const cost = flowCost(streamId, header, chunk.length);
      if (cost > stream.window) break;
      stream.queue.shift();
      stream.queuedBytes -= chunk.length;
      // An e2e frame is charged by `sendE2eWrapped`, on the size it really seals to.
      if (!wrapped) stream.window -= cost;
      stats.bytesOut += chunk.length;
      stream.outSeq += 1;
      if (!send(header, chunk) || httpStreams.get(streamId) !== stream) return;
    }
    if (httpStreams.get(streamId) !== stream) return;
    if (stream.queuedBytes <= RELAY_STREAM_QUEUE_BYTES / 2) stream.response?.resume();
    if (stream.ended && stream.queue.length === 0) {
      const endHeader: RelayFrameHeader = {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.response.end",
        src: "connector",
        dst: "viewer",
        s: shared.sessionId,
        id: streamId,
      };
      // The end frame is an `e2e.data` too and the relay charges it; when the body left too little
      // room, the next credit re-enters here.
      if (wrapped && flowCost(streamId, endHeader, 0) > stream.window) return;
      if (!send(endHeader) || httpStreams.get(streamId) !== stream) return;
      endHttpStream(streamId, "normal");
    }
  }

  function failStream(streamId: string, reason: RelayReason): void {
    if (httpStreams.has(streamId)) {
      if (endE2eInnerStream(streamId, reason)) return;
      log.warn("relay stream ended by the connector", { stream: streamId.slice(-8), cause: reason });
      send({
        v: RELAY_PROTOCOL_VERSION,
        t: "http.cancel",
        src: "connector",
        dst: "viewer",
        s: shared.sessionId,
        id: streamId,
        e: reason,
      });
      endHttpStream(streamId, reason);
    }
  }

  function endHttpStream(streamId: string, reason: RelayReason): void {
    const stream = httpStreams.get(streamId);
    if (!stream) return;
    httpStreams.delete(streamId);
    if (stream.timer) clearTimeout(stream.timer);
    if (reason !== "normal") {
      stream.request.destroy();
      stream.response?.destroy();
    }
  }

  return {
    startHttpStream,
    isNextInnerSequence,
    writeHttpBody,
    endHttpRequestBody,
    flushHttpQueue,
    endHttpStream,
  };
}
