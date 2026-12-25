/**
 * The desktop connector, driven by a fake relay on one side and a real loopback HTTP/WebSocket
 * server on the other.
 *
 * Both halves are real sockets on real ports. A test that stubbed the transport would prove the
 * frame codec agrees with itself; what has to be proven here is that the connector reaches an
 * actual origin, rewrites exactly the headers it claims to, refuses to be pointed anywhere else,
 * and ends bounded when a stream misbehaves.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import zlib from "node:zlib";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRelayConnector, type RelayConnector } from "./mobile-relay-connector.js";
import { RELAY_E2E_NONCE_BYTES, relayE2eCounterOf } from "./mobile-crypto.js";
import { createRelayE2eSessionStore, type RelayE2eSessionStore } from "./mobile-relay-e2e-session-store.js";
import {
  RELAY_FLOW_CREDIT_BYTES,
  RELAY_PROTOCOL_VERSION,
  type RelayFrame,
  type RelayFrameHeader,
} from "./mobile-relay-protocol.js";
import {
  makeE2eKeys,
  awaitConnectorReady,
  fakePhone,
  waitFor,
  startInternalOrigin,
  GUARD_TOKEN,
  type InternalOrigin,
  type FakeRelay,
  startFakeRelay,
  identity,
} from "../../../test/helpers/mobile-relay-connector-harness.js";

// ---------------------------------------------------------------------------

let internal: InternalOrigin;
let relay: FakeRelay;
let connector: RelayConnector | null = null;

beforeEach(async () => {
  internal = await startInternalOrigin();
  relay = await startFakeRelay({ expectFingerprint: () => identity.fingerprint });
});

afterEach(async () => {
  await connector?.stop();
  connector = null;
  await relay.close();
  await internal.close();
});

function startConnector(overrides: Partial<Parameters<typeof createRelayConnector>[0]> = {}): RelayConnector {
  const created = createRelayConnector({
    relayOrigin: relay.origin,
    identity,
    internalOrigin: { host: internal.host, port: internal.port, guardToken: internal.guardToken },
    getGrant: async () => "grant-token-placeholder",
    reconnectDelayMs: () => 20,
    ...overrides,
  });
  connector = created;
  created.start();
  return created;
}

describe("relay end-to-end encryption", () => {
  const DEVICE_ID = "mobile-device-e2e-under-test";

  test("a viewer-opened e2e stream reaches the real internal origin, and the response comes back sealed", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);

    const outerId = "outer-stream-1";
    const s = "phone-chosen-s-value";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });

    const start = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-stream-1",
      m: "GET",
      u: "/hello?x=1",
      h: [["accept", "text/plain"]],
    });
    relay.send(start.header, start.payload);
    const end = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-stream-1",
    });
    relay.send(end.header, end.payload);

    // The desktop's own loopback origin — same one every plaintext test in this file uses — sees a
    // completely ordinary request. It has no idea the path to it was encrypted.
    await waitFor(() => internal.requests.length > 0, 10_000, "the internal origin to see the request");
    expect(internal.requests.at(-1)!.url).toBe("/hello?x=1");

    // The response comes back as e2e.data, never as a plaintext http.response.*.
    const sealedStart = await relay.waitFor(
      (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.start",
    );
    expect(relay.frames.some((frame) => frame.header.t === "http.response.start")).toBe(false);
    const openedStart = phone.open(sealedStart);
    expect(openedStart.header.c).toBe(200);

    const sealedEnd = await relay.waitFor(
      (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.end",
    );
    expect(phone.open(sealedEnd).header.id).toBe("inner-stream-1");
  });

  // The real phone (`RelayE2eProxy`) gives an inner frame the SAME id as its outer stream. With
  // distinct ids this test passed while production overflowed the stack: the outer `e2e.close` for
  // a stale reply was looked up as an inner frame, re-wrapped, refused again, forever (2026-10-05).
  for (const idScheme of ["distinct", "phone"] as const) {
    test(`delayed replies on replaced key generations close without consuming the new generation (${idScheme} inner ids)`, async () => {
      await internal.close();
      let releaseHttp: (() => void) | null = null;
      let releaseWs: (() => void) | null = null;
      let resolveHttpSeen!: () => void;
      let resolveWsSeen!: () => void;
      const httpSeen = new Promise<void>((resolve) => (resolveHttpSeen = resolve));
      const wsSeen = new Promise<void>((resolve) => (resolveWsSeen = resolve));
      internal = await startInternalOrigin(
        (request, response) => {
          if (request.url === "/delayed-http") {
            releaseHttp = () => response.writeHead(200).end("delayed-http");
            resolveHttpSeen();
          } else {
            response.writeHead(200).end("fresh-session");
          }
        },
        (socket) => {
          releaseWs = () => socket.send("delayed-ws");
          resolveWsSeen();
        },
      );

      const store = createRelayE2eSessionStore();
      const oldKeys = makeE2eKeys();
      const newKeys = makeE2eKeys();
      store.put(DEVICE_ID, oldKeys, 60_000);
      await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
      const oldPhone = fakePhone(oldKeys);
      const newPhone = fakePhone(newKeys);
      const sessionId = "rotation-session";
      const outerHttpId = "outer-rotation-http";
      const outerWsId = "outer-rotation-ws";
      const innerHttpId = idScheme === "phone" ? outerHttpId : "inner-rotation-http";
      const innerWsId = idScheme === "phone" ? outerWsId : "inner-rotation-ws";

      for (const outerId of [outerHttpId, outerWsId]) {
        relay.send({
          v: RELAY_PROTOCOL_VERSION,
          t: "e2e.open",
          src: "viewer",
          dst: "connector",
          s: sessionId,
          id: outerId,
          d: DEVICE_ID,
        });
      }

      const requestStart = oldPhone.sealToConnector(outerHttpId, sessionId, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "old-inner-session",
        id: innerHttpId,
        m: "GET",
        u: "/delayed-http",
        h: [],
      });
      relay.send(requestStart.header, requestStart.payload);
      const requestEnd = oldPhone.sealToConnector(outerHttpId, sessionId, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "old-inner-session",
        id: innerHttpId,
      });
      relay.send(requestEnd.header, requestEnd.payload);
      await httpSeen;

      const wsOpen = oldPhone.sealToConnector(outerWsId, sessionId, {
        v: RELAY_PROTOCOL_VERSION,
        t: "ws.open",
        src: "viewer",
        dst: "connector",
        s: "old-inner-session",
        id: innerWsId,
        u: "/ws",
        h: [],
      });
      relay.send(wsOpen.header, wsOpen.payload);
      await relay.waitFor(
        (frame) =>
          frame.header.t === "e2e.data" &&
          frame.header.id === outerWsId &&
          oldPhone.open(frame).header.t === "ws.opened",
      );
      const wsData = oldPhone.sealToConnector(
        outerWsId,
        sessionId,
        {
          v: RELAY_PROTOCOL_VERSION,
          t: "ws.data",
          src: "viewer",
          dst: "connector",
          s: "old-inner-session",
          id: innerWsId,
          q: 0,
          b: false,
        },
        Buffer.from("request-ws"),
      );
      relay.send(wsData.header, wsData.payload);
      await wsSeen;

      // This is the same operation `remote.webSession.issue` performs: replacing the store entry
      // makes the connector's next lookup return a new key object while both old streams are pending.
      const rotationFrameIndex = relay.frames.length;
      store.put(DEVICE_ID, newKeys, 60_000);
      releaseHttp!();
      releaseWs!();
      const openWithNewKeys = (frame: RelayFrame): { header: RelayFrameHeader; payload: Buffer } | null => {
        try {
          return newPhone.open(frame);
        } catch {
          return null;
        }
      };

      const staleHttpClose = await relay.waitFor(
        (frame) => frame.header.t === "e2e.close" && frame.header.id === outerHttpId,
      );
      const staleWsClose = await relay.waitFor(
        (frame) => frame.header.t === "e2e.close" && frame.header.id === outerWsId,
      );
      expect(
        relay.frames.slice(rotationFrameIndex).filter((frame) => frame.header.t === "e2e.close").length,
        "one outer close per stale stream, never a loop",
      ).toBe(2);
      expect(staleHttpClose.header.e).toBe("unauthorized");
      expect(staleWsClose.header.e).toBe("unauthorized");
      expect(
        relay.frames
          .slice(rotationFrameIndex)
          .some((frame) => frame.header.t === "e2e.data" && [outerHttpId, outerWsId].includes(frame.header.id ?? "")),
      ).toBe(false);

      const outerNewId = "outer-rotation-new-session";
      const innerNewId = idScheme === "phone" ? outerNewId : "inner-rotation-new-session";
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: sessionId,
        id: outerNewId,
        d: DEVICE_ID,
      });
      const newRequestStart = newPhone.sealToConnector(outerNewId, sessionId, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "new-inner-session",
        id: innerNewId,
        m: "GET",
        u: "/fresh-session",
        h: [],
      });
      relay.send(newRequestStart.header, newRequestStart.payload);
      const newRequestEnd = newPhone.sealToConnector(outerNewId, sessionId, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "new-inner-session",
        id: innerNewId,
      });
      relay.send(newRequestEnd.header, newRequestEnd.payload);
      const newSessionReply = await relay.waitFor(
        (frame) =>
          frame.header.t === "e2e.data" &&
          frame.header.id === outerNewId &&
          openWithNewKeys(frame)?.header.t === "http.response.start",
      );

      expect(relayE2eCounterOf(newSessionReply.payload.subarray(0, RELAY_E2E_NONCE_BYTES))).toBe(0n);
    });
  }

  test("stale live and ended streams cannot advance the replacement generation's inbound counter", async () => {
    const store = createRelayE2eSessionStore();
    const oldKeys = makeE2eKeys();
    const newKeys = makeE2eKeys();
    store.put(DEVICE_ID, oldKeys, 60_000);
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    const oldPhone = fakePhone(oldKeys);
    const newPhone = fakePhone(newKeys);
    const sessionId = "rotation-inbound-session";
    const outerLiveId = "outer-rotation-live";
    const outerEndedId = "outer-rotation-ended";

    for (const outerId of [outerLiveId, outerEndedId]) {
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: sessionId,
        id: outerId,
        d: DEVICE_ID,
      });
    }
    const liveWsOpen = oldPhone.sealToConnector(outerLiveId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "ws.open",
      src: "viewer",
      dst: "connector",
      s: "old-inner-session",
      id: "inner-rotation-live-ws",
      u: "/ws",
      h: [],
    });
    relay.send(liveWsOpen.header, liveWsOpen.payload);
    await relay.waitFor(
      (frame) =>
        frame.header.t === "e2e.data" &&
        frame.header.id === outerLiveId &&
        oldPhone.open(frame).header.t === "ws.opened",
    );
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.close",
      src: "viewer",
      dst: "connector",
      s: sessionId,
      id: outerEndedId,
      e: "normal",
    });

    store.put(DEVICE_ID, newKeys, 60_000);
    const staleLiveFrame = oldPhone.sealToConnector(
      outerLiveId,
      sessionId,
      {
        v: RELAY_PROTOCOL_VERSION,
        t: "ws.data",
        src: "viewer",
        dst: "connector",
        s: "old-inner-session",
        id: "inner-rotation-live-ws",
        q: 0,
        b: false,
      },
      Buffer.from("stale-live"),
    );
    relay.send(staleLiveFrame.header, staleLiveFrame.payload);
    const staleEndedFrame = oldPhone.sealToConnector(outerEndedId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "old-inner-session",
      id: "inner-rotation-ended-http",
      m: "GET",
      u: "/must-not-reach-origin",
      h: [],
    });
    relay.send(staleEndedFrame.header, staleEndedFrame.payload);

    const liveClose = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerLiveId);
    const endedClose = await relay.waitFor(
      (frame) => frame.header.t === "e2e.close" && frame.header.id === outerEndedId,
    );
    expect(liveClose.header.e).toBe("unauthorized");
    expect(endedClose.header.e).toBe("unauthorized");
    expect(internal.requests.some((request) => request.url === "/must-not-reach-origin")).toBe(false);

    const outerNewId = "outer-rotation-inbound-new";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s: sessionId,
      id: outerNewId,
      d: DEVICE_ID,
    });
    const newStart = newPhone.sealToConnector(outerNewId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "new-inner-session",
      id: "inner-rotation-inbound-new",
      m: "GET",
      u: "/new-generation-works",
      h: [],
    });
    relay.send(newStart.header, newStart.payload);
    const newEnd = newPhone.sealToConnector(outerNewId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "new-inner-session",
      id: "inner-rotation-inbound-new",
    });
    relay.send(newEnd.header, newEnd.payload);
    const newResponse = await relay.waitFor(
      (frame) =>
        frame.header.t === "e2e.data" &&
        frame.header.id === outerNewId &&
        (() => {
          try {
            return newPhone.open(frame).header.t === "http.response.start";
          } catch {
            return false;
          }
        })(),
    );
    expect(newPhone.open(newResponse).header.c).toBe(200);
    expect(relayE2eCounterOf(newResponse.payload.subarray(0, RELAY_E2E_NONCE_BYTES))).toBe(0n);
  });

  test("rotation during queued multi-frame output never falls back to plaintext", async () => {
    await internal.close();
    const largePayload = Buffer.alloc(4 * RELAY_FLOW_CREDIT_BYTES, 0x4b);
    internal = await startInternalOrigin(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(largePayload);
      },
      (socket) => socket.send(largePayload, { binary: true }),
    );

    const store = createRelayE2eSessionStore();
    const oldKeys = makeE2eKeys();
    store.put(DEVICE_ID, oldKeys, 60_000);
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    const oldPhone = fakePhone(oldKeys);
    const outerHttpId = "outer-queued-rotation-http";
    const outerWsId = "outer-queued-rotation-ws";
    const sessionId = "queued-rotation-session";
    for (const outerId of [outerHttpId, outerWsId]) {
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: sessionId,
        id: outerId,
        d: DEVICE_ID,
      });
    }

    const requestStart = oldPhone.sealToConnector(outerHttpId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "old-inner-session",
      id: "inner-queued-rotation-http",
      m: "GET",
      u: "/large-http",
      h: [],
    });
    relay.send(requestStart.header, requestStart.payload);
    const requestEnd = oldPhone.sealToConnector(outerHttpId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "old-inner-session",
      id: "inner-queued-rotation-http",
    });
    relay.send(requestEnd.header, requestEnd.payload);
    await relay.waitFor(
      (frame) =>
        frame.header.t === "e2e.data" &&
        frame.header.id === outerHttpId &&
        (() => {
          try {
            return oldPhone.open(frame).header.t === "http.response.start";
          } catch {
            return false;
          }
        })(),
    );
    const httpBodyCount = () =>
      relay.frames.filter((frame) => {
        if (frame.header.t !== "e2e.data" || frame.header.id !== outerHttpId) return false;
        try {
          return oldPhone.open(frame).header.t === "http.response.body";
        } catch {
          return false;
        }
      }).length;
    await waitFor(() => httpBodyCount() >= 3, 10_000, "HTTP body frames to fill the initial flow window");

    const wsOpen = oldPhone.sealToConnector(outerWsId, sessionId, {
      v: RELAY_PROTOCOL_VERSION,
      t: "ws.open",
      src: "viewer",
      dst: "connector",
      s: "old-inner-session",
      id: "inner-queued-rotation-ws",
      u: "/ws",
      h: [],
    });
    relay.send(wsOpen.header, wsOpen.payload);
    await relay.waitFor(
      (frame) =>
        frame.header.t === "e2e.data" &&
        frame.header.id === outerWsId &&
        (() => {
          try {
            return oldPhone.open(frame).header.t === "ws.opened";
          } catch {
            return false;
          }
        })(),
    );
    const wsStart = oldPhone.sealToConnector(
      outerWsId,
      sessionId,
      {
        v: RELAY_PROTOCOL_VERSION,
        t: "ws.data",
        src: "viewer",
        dst: "connector",
        s: "old-inner-session",
        id: "inner-queued-rotation-ws",
        q: 0,
        b: false,
      },
      Buffer.from("start-large"),
    );
    relay.send(wsStart.header, wsStart.payload);
    const wsBodyCount = () =>
      relay.frames.filter((frame) => {
        if (frame.header.t !== "e2e.data" || frame.header.id !== outerWsId) return false;
        try {
          return oldPhone.open(frame).header.t === "ws.data";
        } catch {
          return false;
        }
      }).length;
    await waitFor(() => wsBodyCount() >= 3, 10_000, "WebSocket data frames to fill the initial flow window");

    const newKeys = makeE2eKeys();
    const rotationFrameIndex = relay.frames.length;
    store.put(DEVICE_ID, newKeys, 60_000);
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "flow.credit",
      src: "relay",
      dst: "connector",
      s: "x",
      id: outerHttpId,
      w: RELAY_FLOW_CREDIT_BYTES,
    });
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "flow.credit",
      src: "relay",
      dst: "connector",
      s: "x",
      id: outerWsId,
      w: RELAY_FLOW_CREDIT_BYTES,
    });
    const httpClose = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerHttpId);
    const wsClose = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerWsId);
    expect(httpClose.header.e).toBe("unauthorized");
    expect(wsClose.header.e).toBe("unauthorized");
    const leakedPlaintext = relay.frames
      .slice(rotationFrameIndex)
      .filter(
        (frame) =>
          ["http.response.start", "http.response.body", "http.response.end", "ws.opened", "ws.data"].includes(
            frame.header.t ?? "",
          ) && ["inner-queued-rotation-http", "inner-queued-rotation-ws"].includes(frame.header.id ?? ""),
      );
    expect(leakedPlaintext).toEqual([]);
  });

  test("multi-megabyte encrypted request bodies return exact ciphertext credit before the next chunk", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);
    const outerId = "outer-upload-credit";
    const innerId = "inner-upload-credit";
    const s = "phone-upload-session";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });

    async function sendAndExpectCredit(innerHeader: RelayFrameHeader, body?: Buffer): Promise<void> {
      const sealed = phone.sealToConnector(outerId, s, innerHeader, body);
      const previousCredits = relay.frames.filter(
        (frame) => frame.header.t === "flow.credit" && frame.header.id === outerId,
      ).length;
      relay.send(sealed.header, sealed.payload);
      await waitFor(
        () =>
          relay.frames.filter((frame) => frame.header.t === "flow.credit" && frame.header.id === outerId).length >
          previousCredits,
        10_000,
        "encrypted ingress credit",
      );
      const credits = relay.frames.filter((frame) => frame.header.t === "flow.credit" && frame.header.id === outerId);
      expect(credits.at(-1)?.header.w).toBe(sealed.payload.length);
    }

    await sendAndExpectCredit({
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: innerId,
      m: "POST",
      u: "/hello",
      h: [["content-type", "application/octet-stream"]],
    });
    const chunk = Buffer.alloc(64 * 1024, 0x42);
    for (let i = 0; i < 34; i++) {
      await sendAndExpectCredit(
        {
          v: RELAY_PROTOCOL_VERSION,
          t: "http.request.body",
          src: "viewer",
          dst: "connector",
          s: "inner-session",
          id: innerId,
          q: i,
        },
        chunk,
      );
    }
    const end = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: innerId,
    });
    relay.send(end.header, end.payload);
    await waitFor(() => internal.requests.length === 1, 10_000, "full encrypted upload at the internal origin");
    expect(internal.requests[0]!.body.length).toBe(34 * chunk.length);
    expect(internal.requests[0]!.body.subarray(-chunk.length)).toEqual(chunk);
  }, 20_000);

  test("an e2e.open for a device with no derived key is refused, never falls back to plaintext", async () => {
    const store = createRelayE2eSessionStore();
    // Deliberately no `store.put(...)` — this device has no derived key.
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);

    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s: "x",
      id: "outer-no-key",
      d: "device-with-no-key",
    });
    const close = await relay.waitFor((frame) => frame.header.t === "e2e.close");
    expect(close.header.id).toBe("outer-no-key");
    expect(close.header.e).toBe("unauthorized");
    expect(internal.requests.length).toBe(0);
  });

  test("a corrupted ciphertext ends the stream via e2e.close and never reaches the internal origin", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);

    const outerId = "outer-corrupt";
    const s = "x";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });

    const sealed = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-corrupt",
      m: "GET",
      u: "/hello",
      h: [],
    });
    // Flip one ciphertext byte after the nonce — the auth tag can no longer verify.
    const tampered = Buffer.from(sealed.payload);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    relay.send(sealed.header, tampered);

    const close = await relay.waitFor((frame) => frame.header.t === "e2e.close");
    expect(close.header.id).toBe(outerId);
    expect(close.header.e).toBe("protocol-error");
    // Never attempted as plaintext: the inner frame never reached the internal origin at all.
    expect(internal.requests.length).toBe(0);
  });

  test("RELAY_MAX_HTTP_REQUEST_BODY_BYTES is enforced over the decrypted inner body", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);

    const outerId = "outer-toolarge";
    const s = "x";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });

    const start = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-toolarge",
      m: "POST",
      u: "/echo",
      h: [["content-type", "application/octet-stream"]],
    });
    relay.send(start.header, start.payload);

    // RELAY_MAX_HTTP_REQUEST_BODY_BYTES is 4 MiB; a single outer frame may not itself exceed
    // RELAY_MAX_FRAME_BYTES (1 MiB, header included), so five 900 KiB inner chunks cross the body
    // limit over multiple frames instead of one oversized one.
    const chunk = Buffer.alloc(900_000, 0x41);
    for (let i = 0; i < 5; i++) {
      const body = phone.sealToConnector(
        outerId,
        s,
        {
          v: RELAY_PROTOCOL_VERSION,
          t: "http.request.body",
          src: "viewer",
          dst: "connector",
          s: "inner-session",
          id: "inner-toolarge",
          q: i,
        },
        chunk,
      );
      relay.send(body.header, body.payload);
    }

    // Ended with a STREAM-scoped outer close (`too-large` is not session-fatal on the phone), not a
    // sealed http.cancel that the relay could drop.
    const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerId);
    expect(close.header.e).toBe("too-large");
  });

  test("a replayed e2e.data (the same counter twice) is refused the second time", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    const created = startConnector({ e2eSessionStore: store });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);

    const outerId = "outer-replay";
    const s = "x";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });

    const start = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-replay",
      m: "GET",
      u: "/hello",
      h: [],
    });
    relay.send(start.header, start.payload);
    const end = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-replay",
    });
    relay.send(end.header, end.payload);
    await waitFor(() => internal.requests.length > 0, 10_000, "the first (legitimate) request");
    const seenAfterFirst = internal.requests.length;

    // The exact same sealed bytes again — same counter, same ciphertext.
    relay.send(start.header, start.payload);
    const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerId);
    expect(close.header.e).toBe("protocol-error");
    // The replay never produced a second request to the internal origin.
    expect(internal.requests.length).toBe(seenAfterFirst);
  });

  test("a key that disappears mid-stream ends the stream, rather than silently dropping frames", async () => {
    // security review finding (round 2): sendE2eWrapped failing (missing key, encode error, socket
    // gone) used to return `false` and stop there — most of its callers (flushHttpQueue,
    // flushWsQueue, …) never check that return value, since a plaintext send() only ever failed
    // when the whole socket was down. A vanished key is a NEW failure mode, and left unhandled it
    // meant a browser request could sit unanswered until ITS OWN timeout rather than failing
    // promptly. Fixed by ending the outer stream (an explicit e2e.close) the moment a wrap fails.
    const realStore = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    realStore.put(DEVICE_ID, keys, 60_000);
    let calls = 0;
    // Real keys for e2e.open and the two inbound request frames; gone by the time the connector
    // tries to send the FIRST outbound frame (http.response.start).
    const vanishingStore: RelayE2eSessionStore = {
      put: (deviceId, k, ttlMs) => realStore.put(deviceId, k, ttlMs),
      delete: (deviceId) => realStore.delete(deviceId),
      get: (deviceId) => {
        calls += 1;
        return calls <= 3 ? realStore.get(deviceId) : null;
      },
    };
    const created = startConnector({ e2eSessionStore: vanishingStore });
    await awaitConnectorReady(created);
    const phone = fakePhone(keys);

    const outerId = "outer-key-vanishes";
    const s = "x";
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s,
      id: outerId,
      d: DEVICE_ID,
    });
    const start = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-vanish",
      m: "GET",
      u: "/hello",
      h: [],
    });
    relay.send(start.header, start.payload);
    const end = phone.sealToConnector(outerId, s, {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.end",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-vanish",
    });
    relay.send(end.header, end.payload);

    const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === outerId);
    expect(close.header.e).toBe("protocol-error");
    // No response frame ever made it out — the key vanished before the very first send.
    expect(relay.frames.some((frame) => frame.header.t === "e2e.data" && frame.header.id === outerId)).toBe(false);
  });

  // Plan 2026-09-23, decision 4: the connector deflates a text-typed response body before sealing
  // it, so a viewer opening the (uncompressed, per `inboundHeaders`'s forced `identity`) internal
  // origin's response over an e2e session gets it back smaller, never larger.
  describe("response compression (plan decision 4)", () => {
    test("a JavaScript response is deflated, with content-length dropped rather than left stale", async () => {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(DEVICE_ID, keys, 60_000);
      const created = startConnector({ e2eSessionStore: store });
      await awaitConnectorReady(created);
      const phone = fakePhone(keys);

      const outerId = "outer-compress";
      const s = "x";
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s,
        id: outerId,
        d: DEVICE_ID,
      });
      // The shared internal origin's catch-all answers any unmatched path with `text/plain`, body
      // "ok" — see `startInternalOrigin`'s default handler.
      const start = phone.sealToConnector(outerId, s, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "inner-session",
        id: "inner-compress",
        m: "GET",
        u: "/app.js",
        h: [],
      });
      relay.send(start.header, start.payload);
      const end = phone.sealToConnector(outerId, s, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "inner-session",
        id: "inner-compress",
      });
      relay.send(end.header, end.payload);

      const sealedStart = await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.start",
      );
      const openedStart = phone.open(sealedStart);
      expect(openedStart.header.h).toContainEqual(["content-encoding", "deflate"]);
      expect((openedStart.header.h ?? []).some(([name]) => name === "content-length")).toBe(false);

      const sealedBody = await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.body",
      );
      const openedBody = phone.open(sealedBody);
      expect(zlib.inflateRawSync(openedBody.payload as Buffer).toString("utf8")).toBe("x".repeat(2048));
    });

    /** Runs one GET for `path` through a fresh e2e stream and returns the sealed response's start header. */
    async function responseHeadFor(path: string, label: string): Promise<RelayFrameHeader> {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(DEVICE_ID, keys, 60_000);
      const created = startConnector({ e2eSessionStore: store });
      await awaitConnectorReady(created);
      const phone = fakePhone(keys);
      const outerId = `outer-${label}`;
      const s = "x";
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s,
        id: outerId,
        d: DEVICE_ID,
      });
      for (const header of [
        {
          t: "http.request.start" as const,
          id: `inner-${label}`,
          m: "GET" as const,
          u: path,
          h: [] as [string, string][],
        },
        { t: "http.request.end" as const, id: `inner-${label}` },
      ]) {
        const sealed = phone.sealToConnector(outerId, s, {
          v: RELAY_PROTOCOL_VERSION,
          src: "viewer",
          dst: "connector",
          s: "inner-session",
          ...header,
        });
        relay.send(sealed.header, sealed.payload);
      }
      const sealedStart = await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.start",
      );
      return phone.open(sealedStart).header;
    }

    test.each(["/style.css", "/logo.svg", "/face.ttf"])("the static client asset %s is deflated", async (path) => {
      const head = await responseHeadFor(path, path.replace(/[^a-z0-9]/g, ""));
      expect(head.h).toContainEqual(["content-encoding", "deflate"]);
    });

    // The fixture origin above labels `/face.ttf` `font/ttf` by hand; the desktop's own server used to
    // label it `application/octet-stream`, so the 2.4 MB terminal font crossed the relay raw. This one
    // puts the REAL remote server behind the connector, exactly as MobileRelayManager does
    // (`startRemoteServer({ loopbackOrigin })`), serving a real TTF from the app's dependencies.
    test("the desktop's own server's fonts: TTF is deflated, WOFF2 is passed through as it is", async () => {
      const { startRemoteServer } = await import("../remote-server.js");
      const fsp = await import("node:fs/promises");
      const nodePath = await import("node:path");
      const os = await import("node:os");
      const staticRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "strideterm-relay-dist-"));
      const ttf = await fsp.readFile(
        nodePath.resolve(
          nodePath.dirname(fileURLToPath(import.meta.resolve("monaco-editor"))),
          "../../esm/vs/base/browser/ui/codicons/codicon/codicon.ttf",
        ),
      );
      // WOFF2 is Brotli inside: incompressible bytes stand in for it faithfully.
      const woff2 = Buffer.concat([Buffer.from("wOF2"), randomBytes(16 * 1024)]);
      await fsp.mkdir(nodePath.join(staticRoot, "assets"));
      await fsp.writeFile(
        nodePath.join(staticRoot, "index.html"),
        '<script type="module" src="./assets/index-AbCd1234.js"></script>',
      );
      await fsp.writeFile(nodePath.join(staticRoot, "assets/codicon-DF1abBS2.ttf"), ttf);
      await fsp.writeFile(nodePath.join(staticRoot, "assets/face-Q1w2E3r4.woff2"), woff2);
      const runtime = {
        getPayload: () => ({
          appState: {
            settings: { remoteAccess: { enabled: false, host: "127.0.0.1", port: 0, token: "" } },
            profiles: [{ id: "default" }],
            workspaces: [],
            windowSlots: [],
          },
        }),
        getInitialState: async () => ({}),
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        on: () => () => undefined,
        off: () => undefined,
      };
      const desktop = await startRemoteServer({
        runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot,
        loopbackOrigin: { host: "127.0.0.1", port: 0, guardToken: GUARD_TOKEN, publicOrigin: relay.origin },
      });
      try {
        const store = createRelayE2eSessionStore();
        const keys = makeE2eKeys();
        store.put(DEVICE_ID, keys, 60_000);
        await awaitConnectorReady(
          startConnector({
            e2eSessionStore: store,
            internalOrigin: { host: desktop.address!.host, port: desktop.address!.port, guardToken: GUARD_TOKEN },
          }),
        );
        const phone = fakePhone(keys);

        async function fetchThroughRelay(outerId: string, url: string) {
          relay.send({
            v: RELAY_PROTOCOL_VERSION,
            t: "e2e.open",
            src: "viewer",
            dst: "connector",
            s: "x",
            id: outerId,
            d: DEVICE_ID,
          });
          for (const header of [
            { t: "http.request.start" as const, m: "GET" as const, u: url, h: [] as [string, string][] },
            { t: "http.request.end" as const },
          ]) {
            const sealed = phone.sealToConnector(outerId, "x", {
              v: RELAY_PROTOCOL_VERSION,
              src: "viewer",
              dst: "connector",
              s: "inner-session",
              id: `inner-${outerId}`,
              ...header,
            });
            relay.send(sealed.header, sealed.payload);
          }
          const start = phone.open(
            await relay.waitFor(
              (frame) =>
                frame.header.t === "e2e.data" &&
                frame.header.id === outerId &&
                phone.open(frame).header.t === "http.response.start",
            ),
          );
          await relay.waitFor(
            (frame) =>
              frame.header.t === "e2e.data" &&
              frame.header.id === outerId &&
              phone.open(frame).header.t === "http.response.end",
          );
          const body = Buffer.concat(
            relay.frames
              .filter((frame) => frame.header.t === "e2e.data" && frame.header.id === outerId)
              .map((frame) => phone.open(frame))
              .filter((inner) => inner.header.t === "http.response.body")
              .map((inner) => inner.payload as Buffer),
          );
          return { headers: start.header.h ?? [], body };
        }

        const font = await fetchThroughRelay("outer-real-ttf", "/assets/codicon-DF1abBS2.ttf");
        expect(font.headers).toContainEqual(["content-type", "font/ttf"]);
        expect(font.headers).toContainEqual(["content-encoding", "deflate"]);
        expect(font.headers).toContainEqual(["cache-control", "private, max-age=31536000, immutable"]);
        expect(font.body.length).toBeLessThan(ttf.length);
        expect(zlib.inflateRawSync(font.body).equals(ttf)).toBe(true);

        const packed = await fetchThroughRelay("outer-real-woff2", "/assets/face-Q1w2E3r4.woff2");
        expect(packed.headers).toContainEqual(["content-type", "font/woff2"]);
        expect(packed.headers.some(([name]) => name === "content-encoding")).toBe(false);
        expect(packed.body.equals(woff2)).toBe(true);
      } finally {
        await desktop.close();
        await fsp.rm(staticRoot, { recursive: true, force: true });
      }
    });

    test.each(["/data.json", "/problem.json", "/index.html", "/note.txt"])(
      "the dynamic response %s is NEVER compressed before encryption",
      async (path) => {
        const head = await responseHeadFor(path, path.replace(/[^a-z0-9]/g, ""));
        expect((head.h ?? []).some(([name]) => name === "content-encoding")).toBe(false);
      },
    );

    test("an application/octet-stream response (e.g. an attachment) is never compressed", async () => {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(DEVICE_ID, keys, 60_000);
      const created = startConnector({ e2eSessionStore: store });
      await awaitConnectorReady(created);
      const phone = fakePhone(keys);

      const outerId = "outer-nocompress";
      const s = "x";
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s,
        id: outerId,
        d: DEVICE_ID,
      });
      // `/echo` answers `application/octet-stream`, echoing the request body verbatim.
      const start = phone.sealToConnector(outerId, s, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "inner-session",
        id: "inner-nocompress",
        m: "POST",
        u: "/echo",
        h: [["content-type", "application/octet-stream"]],
      });
      relay.send(start.header, start.payload);
      const body = phone.sealToConnector(
        outerId,
        s,
        {
          v: RELAY_PROTOCOL_VERSION,
          t: "http.request.body",
          src: "viewer",
          dst: "connector",
          s: "inner-session",
          id: "inner-nocompress",
          q: 0,
        },
        Buffer.from("binary-payload"),
      );
      relay.send(body.header, body.payload);
      const end = phone.sealToConnector(outerId, s, {
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "inner-session",
        id: "inner-nocompress",
      });
      relay.send(end.header, end.payload);

      const sealedStart = await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.start",
      );
      const openedStart = phone.open(sealedStart);
      expect((openedStart.header.h ?? []).some(([name]) => name === "content-encoding")).toBe(false);

      const sealedBody = await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && phone.open(frame).header.t === "http.response.body",
      );
      const openedBody = phone.open(sealedBody);
      expect((openedBody.payload as Buffer).toString("utf8")).toBe("binary-payload");
    });
  });
});
