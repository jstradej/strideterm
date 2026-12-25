/**
 * The desktop connector, driven by a fake relay on one side and a real loopback HTTP/WebSocket
 * server on the other.
 *
 * Both halves are real sockets on real ports. A test that stubbed the transport would prove the
 * frame codec agrees with itself; what has to be proven here is that the connector reaches an
 * actual origin, rewrites exactly the headers it claims to, refuses to be pointed anywhere else,
 * and ends bounded when a stream misbehaves.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createRelayConnector, type RelayConnector } from "./mobile-relay-connector.js";
import {
  RELAY_E2E_NONCE_BYTES,
  relayE2eCounterOf,
  sealRelayE2eFrame,
  openRelayE2eFrame,
  type RelayE2eKeys,
} from "./mobile-crypto.js";
import { createRelayE2eSessionStore } from "./mobile-relay-e2e-session-store.js";
import {
  decodeRelayFrame,
  encodeRelayFrame,
  RELAY_FLOW_CREDIT_BYTES,
  RELAY_PROTOCOL_VERSION,
  type RelayFrame,
  type RelayFrameHeader,
} from "./mobile-relay-protocol.js";
import {
  makeE2eKeys,
  awaitConnectorReady,
  waitFor,
  startInternalOrigin,
  fakePhone,
  type FakePhone,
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

// ---------------------------------------------------------------------------
// Device identity and stream continuity on the e2e path (security review 2026-09-30, 3.1 and 3.4).
// ---------------------------------------------------------------------------

describe("relay end-to-end encryption: identity and continuity", () => {
  const DEVICE_ID = "mobile-device-continuity";
  const OUTER = "outer-continuity";
  const S = "x";

  /** Seals one inner frame under an EXPLICIT outer counter, so a test can skip or repeat one. */
  function sealAt(keys: RelayE2eKeys, counter: bigint, outerId: string, inner: RelayFrameHeader, payload?: Buffer) {
    const outerHeader: RelayFrameHeader = {
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.data",
      src: "viewer",
      dst: "connector",
      s: S,
      id: outerId,
      q: 0,
    };
    const aad = Buffer.from(JSON.stringify(outerHeader), "utf8");
    const sealed = sealRelayE2eFrame(Buffer.from(encodeRelayFrame(inner, payload)), keys.phoneToDesktop, counter, aad);
    return { header: outerHeader, payload: sealed };
  }

  const inner = (t: RelayFrameHeader["t"], id: string, extra: Partial<RelayFrameHeader> = {}): RelayFrameHeader => ({
    v: RELAY_PROTOCOL_VERSION,
    t,
    src: "viewer",
    dst: "connector",
    s: "inner-session",
    id,
    ...extra,
  });

  async function openE2e(outerId = OUTER) {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE_ID, keys, 60_000);
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s: S,
      id: outerId,
      d: DEVICE_ID,
    });
    return keys;
  }

  function sendAll(keys: RelayE2eKeys, outerId: string, frames: Array<[bigint, RelayFrameHeader, Buffer?]>): void {
    for (const [counter, header, payload] of frames) {
      const sealed = sealAt(keys, counter, outerId, header, payload);
      relay.send(sealed.header, sealed.payload);
    }
  }

  /** The inner header of a sealed connector frame, or null when it does not open under these keys. */
  function openInner(frame: RelayFrame, keys: RelayE2eKeys): RelayFrameHeader | null {
    try {
      const aad = Buffer.from(JSON.stringify(frame.header), "utf8");
      return decodeRelayFrame(openRelayE2eFrame(frame.payload, keys.desktopToPhone, aad)).header;
    } catch {
      return null;
    }
  }

  describe("x-strideterm-relay-device (E2E 3.1)", () => {
    test("an e2e-wrapped request carries the device the RELAY stamped as d", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [0n, inner("http.request.start", "in-1", { m: "GET", u: "/hello", h: [] })],
        [1n, inner("http.request.end", "in-1")],
      ]);
      await waitFor(() => internal.requests.length > 0, 10_000, "the internal origin to see the request");
      expect(internal.requests.at(-1)!.headers["x-strideterm-relay-device"]).toBe(DEVICE_ID);
    });

    test("a header the PHONE put inside the inner frame never reaches the desktop, whatever it says", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [
          0n,
          inner("http.request.start", "in-2", {
            m: "GET",
            u: "/hello",
            h: [["x-strideterm-relay-device", "someone-elses-device"]],
          }),
        ],
        [1n, inner("http.request.end", "in-2")],
      ]);
      await waitFor(() => internal.requests.length > 0, 10_000, "the internal origin to see the request");
      expect(internal.requests.at(-1)!.headers["x-strideterm-relay-device"]).toBe(DEVICE_ID);
    });

    test("a plaintext stream still passes through the device the Worker stamped, and none is invented", async () => {
      await awaitConnectorReady(startConnector());
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "x",
        id: "plain-1",
        m: "GET",
        u: "/hello",
        h: [["x-strideterm-relay-device", "device-the-worker-verified"]],
      });
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "x",
        id: "plain-1",
      });
      await relay.waitFor((frame) => frame.header.t === "http.response.end");
      expect(internal.requests.at(-1)!.headers["x-strideterm-relay-device"]).toBe("device-the-worker-verified");

      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.start",
        src: "viewer",
        dst: "connector",
        s: "x",
        id: "plain-2",
        m: "GET",
        u: "/hello",
        h: [],
      });
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "http.request.end",
        src: "viewer",
        dst: "connector",
        s: "x",
        id: "plain-2",
      });
      await waitFor(() => internal.requests.length >= 2, 10_000, "the second request");
      expect(internal.requests.at(-1)!.headers["x-strideterm-relay-device"]).toBeUndefined();
    });
  });

  describe("counter continuity (E2E 3.4)", () => {
    test("a frame the relay dropped ends the session: the next counter is refused and never processed", async () => {
      const keys = await openE2e();
      // Counter 0 (the request start) is "lost" by the relay and never sent.
      sendAll(keys, OUTER, [[1n, inner("http.request.end", "in-3")]]);
      const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(close.header.e).toBe("protocol-error");
      expect(internal.requests.length).toBe(0);
      // The refusal names the real cause (it used to say "auth-failed" for a plain counter gap).
      expect(connector!.stats().lastError).toBe("relay-e2e-counter-gap");
    });

    test("a frame that fails authentication is refused as such, not as a gap", async () => {
      const keys = await openE2e();
      sendAll(makeE2eKeys(), OUTER, [[0n, inner("http.request.end", "in-bad")]]);
      await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(connector!.stats().lastError).toBe("relay-e2e-aead-failed");
      expect(keys).toBeTruthy();
    });

    test("once a gap has happened every later frame is refused too, on any stream", async () => {
      const keys = await openE2e();
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: S,
        id: "outer-second",
        d: DEVICE_ID,
      });
      sendAll(keys, OUTER, [[5n, inner("http.request.start", "in-4", { m: "GET", u: "/hello", h: [] })]]);
      await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      sendAll(keys, "outer-second", [[6n, inner("http.request.start", "in-5", { m: "GET", u: "/hello", h: [] })]]);
      const close = await relay.waitFor(
        (frame) => frame.header.t === "e2e.close" && frame.header.id === "outer-second",
      );
      expect(close.header.e).toBe("protocol-error");
      expect(internal.requests.length).toBe(0);
    });

    test("a gap in an inner http.request.body sequence ends that stream", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [0n, inner("http.request.start", "in-6", { m: "POST", u: "/echo", h: [] })],
        [1n, inner("http.request.body", "in-6", { q: 0 }), Buffer.from("first")],
        [2n, inner("http.request.body", "in-6", { q: 2 }), Buffer.from("third-skipped-second")],
      ]);
      // A bad inner sequence is one stream's bug: it ends that stream with an outer close the phone does
      // not read as "the session is refused" (`protocol-error` would be), and seals nothing that could be
      // dropped.
      const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(close.header.e).toBe("normal");
      expect(
        relay.frames.some((frame) => frame.header.t === "e2e.data" && openInner(frame, keys)?.t === "http.cancel"),
      ).toBe(false);
    });

    test("the inner sequence of a well-formed body is accepted from 0 without gaps", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [0n, inner("http.request.start", "in-7", { m: "POST", u: "/echo", h: [] })],
        [1n, inner("http.request.body", "in-7", { q: 0 }), Buffer.from("a")],
        [2n, inner("http.request.body", "in-7", { q: 1 }), Buffer.from("b")],
        [3n, inner("http.request.end", "in-7")],
      ]);
      await waitFor(() => internal.requests.length > 0, 10_000, "the echo request");
      expect(internal.requests.at(-1)!.body.toString("utf8")).toBe("ab");
    });

    test("frames still in flight for a stream this side already closed are counted, so the next stream is not a gap", async () => {
      const keys = await openE2e();
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: S,
        id: "outer-next",
        d: DEVICE_ID,
      });
      // The phone closes stream 1 from its side and keeps a body frame of it in flight.
      sendAll(keys, OUTER, [[0n, inner("http.request.start", "in-8", { m: "POST", u: "/echo", h: [] })]]);
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.close",
        src: "viewer",
        dst: "connector",
        s: S,
        id: OUTER,
        e: "normal",
      });
      sendAll(keys, OUTER, [[1n, inner("http.request.body", "in-8", { q: 0 }), Buffer.from("late")]]);
      // ...and the very next frame, of another stream, carries counter 2.
      sendAll(keys, "outer-next", [
        [2n, inner("http.request.start", "in-9", { m: "GET", u: "/hello", h: [] })],
        [3n, inner("http.request.end", "in-9")],
      ]);
      await waitFor(() => internal.requests.some((r) => r.url === "/hello"), 10_000, "the second stream's request");
      expect(relay.frames.some((frame) => frame.header.t === "e2e.close" && frame.header.id === "outer-next")).toBe(
        false,
      );
    });
  });

  describe("streams that end on this side (production 2026-10-05)", () => {
    const creditsFor = (outerId: string) =>
      relay.frames.filter((frame) => frame.header.t === "flow.credit" && frame.header.id === outerId);

    test("an upload that outlives the request timeout keeps its stream and its session", async () => {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(DEVICE_ID, keys, 60_000);
      await awaitConnectorReady(startConnector({ e2eSessionStore: store, httpRequestTimeoutMs: 400 }));
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: S,
        id: OUTER,
        d: DEVICE_ID,
      });
      sendAll(keys, OUTER, [
        [0n, inner("http.request.start", "in-up", { m: "POST", u: "/echo", h: [] })],
        [1n, inner("http.request.body", "in-up", { q: 0 }), Buffer.from("a")],
      ]);
      // Each chunk lands inside the idle bound, but the whole upload takes longer than it.
      await new Promise((resolve) => setTimeout(resolve, 250));
      sendAll(keys, OUTER, [[2n, inner("http.request.body", "in-up", { q: 1 }), Buffer.from("b")]]);
      await new Promise((resolve) => setTimeout(resolve, 250));
      sendAll(keys, OUTER, [
        [3n, inner("http.request.body", "in-up", { q: 2 }), Buffer.from("c")],
        [4n, inner("http.request.end", "in-up")],
      ]);
      await waitFor(() => internal.requests.some((r) => r.url === "/echo"), 10_000, "the echo request");
      expect(internal.requests.at(-1)!.body.toString("utf8")).toBe("abc");
      expect(relay.frames.some((frame) => frame.header.t === "e2e.close")).toBe(false);
    });

    test("the idle timeout still fires, ends only that stream with a non-fatal close, and in-flight chunks are counted", async () => {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(DEVICE_ID, keys, 60_000);
      await awaitConnectorReady(startConnector({ e2eSessionStore: store, httpRequestTimeoutMs: 150 }));
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: S,
        id: OUTER,
        d: DEVICE_ID,
      });
      sendAll(keys, OUTER, [[0n, inner("http.request.start", "in-idle", { m: "POST", u: "/echo", h: [] })]]);
      const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(close.header.e).toBe("timeout");
      // The phone's next chunk was already in flight; then another stream follows with the next counter.
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: S,
        id: "outer-after",
        d: DEVICE_ID,
      });
      sendAll(keys, OUTER, [[1n, inner("http.request.body", "in-idle", { q: 0 }), Buffer.from("late")]]);
      sendAll(keys, "outer-after", [
        [2n, inner("http.request.start", "in-after", { m: "GET", u: "/hello", h: [] })],
        [3n, inner("http.request.end", "in-after")],
      ]);
      await waitFor(() => internal.requests.some((r) => r.url === "/hello"), 10_000, "the next stream's request");
      expect(relay.frames.some((frame) => frame.header.t === "e2e.close" && frame.header.id === "outer-after")).toBe(
        false,
      );
    });

    test("a body chunk for an inner stream that already ended here is credited and dropped, not refused", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [0n, inner("http.request.start", "in-early", { m: "GET", u: "/hello", h: [] })],
        [1n, inner("http.request.end", "in-early")],
      ]);
      // The desktop has answered and ended the inner stream before the phone's next chunk arrives.
      await relay.waitFor(
        (frame) => frame.header.t === "e2e.data" && openInner(frame, keys)?.t === "http.response.end",
      );
      const before = creditsFor(OUTER).length;
      const chunk = Buffer.from("late-chunk");
      sendAll(keys, OUTER, [[2n, inner("http.request.body", "in-early", { q: 0 }), chunk]]);
      await waitFor(() => creditsFor(OUTER).length > before, 10_000, "the credit for the dropped chunk");
      expect(relay.frames.some((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER)).toBe(false);
    });

    test("a body for a stream that never had a start is still refused", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [[0n, inner("http.request.body", "in-never", { q: 0 }), Buffer.from("x")]]);
      const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(close.header.e).toBe("protocol-error");
    });

    test("a desktop-side websocket that closes tells the phone with a sealed ws.close that respects the window", async () => {
      const own = await startInternalOrigin(undefined, (socket) => socket.close(1000, "done"));
      try {
        const store = createRelayE2eSessionStore();
        const keys = makeE2eKeys();
        store.put(DEVICE_ID, keys, 60_000);
        await awaitConnectorReady(
          startConnector({
            e2eSessionStore: store,
            internalOrigin: { host: own.host, port: own.port, guardToken: own.guardToken },
          }),
        );
        relay.send({
          v: RELAY_PROTOCOL_VERSION,
          t: "e2e.open",
          src: "viewer",
          dst: "connector",
          s: S,
          id: OUTER,
          d: DEVICE_ID,
        });
        sendAll(keys, OUTER, [[0n, inner("ws.open", "ws-end", { u: "/ws", h: [] })]]);
        await relay.waitFor((frame) => frame.header.t === "e2e.data" && openInner(frame, keys)?.t === "ws.opened");
        sendAll(keys, OUTER, [[1n, inner("ws.data", "ws-end", { q: 0, b: false, f: true }), Buffer.from("bye")]]);
        const closeFrame = await relay.waitFor(
          (frame) => frame.header.t === "e2e.data" && openInner(frame, keys)?.t === "ws.close",
        );
        expect(openInner(closeFrame, keys)?.x).toBe(1000);
      } finally {
        await own.close();
      }
    });

    test("a ws stream the desktop ends for a sequence error is closed toward the phone with a non-fatal outer close", async () => {
      const keys = await openE2e();
      sendAll(keys, OUTER, [
        [0n, inner("ws.open", "ws-seq", { u: "/ws", h: [] })],
        [1n, inner("ws.data", "ws-seq", { q: 5, b: false, f: true }), Buffer.from("skipped")],
      ]);
      const close = await relay.waitFor((frame) => frame.header.t === "e2e.close" && frame.header.id === OUTER);
      expect(close.header.e).toBe("normal");
    });
  });
});

describe("AEAD nonce uniqueness across connector instances", () => {
  const DEVICE = "mobile-device-restart";

  test("a second connector over the same session store continues the counters; no (key, counter) repeats", async () => {
    // Pausing and re-enabling the relay builds a new connector over the SAME process-wide store. Its
    // counters used to restart at 0 under the same desktopToPhone key: AES-GCM nonce reuse.
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE, keys, 60_000);
    const phone = fakePhone(keys);
    const counterOf = (frame: RelayFrame): bigint =>
      relayE2eCounterOf(frame.payload.subarray(0, RELAY_E2E_NONCE_BYTES));
    const requestOn = async (outerId: string, innerId: string): Promise<bigint[]> => {
      relay.send({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.open",
        src: "viewer",
        dst: "connector",
        s: "x",
        id: outerId,
        d: DEVICE,
      });
      for (const header of [
        {
          v: RELAY_PROTOCOL_VERSION,
          t: "http.request.start",
          src: "viewer",
          dst: "connector",
          s: "i",
          id: innerId,
          m: "GET",
          u: "/hello",
          h: [],
        },
        { v: RELAY_PROTOCOL_VERSION, t: "http.request.end", src: "viewer", dst: "connector", s: "i", id: innerId },
      ] as RelayFrameHeader[]) {
        const sealed = phone.sealToConnector(outerId, "x", header);
        relay.send(sealed.header, sealed.payload);
      }
      await relay.waitFor(
        (frame) =>
          frame.header.t === "e2e.data" &&
          frame.header.id === outerId &&
          phone.open(frame).header.t === "http.response.end",
      );
      return relay.frames
        .filter((frame) => frame.header.t === "e2e.data" && frame.header.id === outerId)
        .map(counterOf);
    };

    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    const first = await requestOn("outer-before-restart", "inner-before");
    expect(first.length).toBeGreaterThan(0);
    expect(first[0]).toBe(0n);

    await connector!.stop();
    const handshakes = relay.handshakes();
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    expect(relay.handshakes()).toBe(handshakes + 1);

    // The phone's own counter kept running, so the new instance must also accept its next frame
    // (a restarted inbound counter would refuse it as a gap) and must seal from where the old one stopped.
    const second = await requestOn("outer-after-restart", "inner-after");
    const all = [...first, ...second];
    expect(new Set(all.map(String)).size).toBe(all.length);
    expect(second[0]).toBe(first.at(-1)! + 1n);
  });
});

describe("withdrawing a device's keys (E2E 3.8)", () => {
  const DEVICE = "mobile-device-to-revoke";
  const OTHER = "mobile-device-that-stays";

  test("endDeviceStreams closes that device's open e2e streams with e2e.close, and only that device's", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    const otherKeys = makeE2eKeys();
    store.put(DEVICE, keys, 60_000);
    store.put(OTHER, otherKeys, 60_000);
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    for (const [id, d] of [
      ["outer-revoked-1", DEVICE],
      ["outer-revoked-2", DEVICE],
      ["outer-stays", OTHER],
    ] as const) {
      relay.send({ v: RELAY_PROTOCOL_VERSION, t: "e2e.open", src: "viewer", dst: "connector", s: "x", id, d });
    }
    // A request is in flight on one of the revoked device's streams, so there is an inner stream to end too.
    const phone = fakePhone(keys);
    const start = phone.sealToConnector("outer-revoked-1", "x", {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-revoked",
      m: "POST",
      u: "/echo",
      h: [],
    });
    relay.send(start.header, start.payload);
    await waitFor(() => connector!.stats().liveHttpStreams === 1, 10_000, "the inner stream to open");

    connector!.endDeviceStreams(DEVICE);

    const closed = new Set<string>();
    await waitFor(
      () => {
        for (const frame of relay.frames) {
          if (frame.header.t === "e2e.close" && frame.header.src === "connector") closed.add(frame.header.id as string);
        }
        return closed.has("outer-revoked-1") && closed.has("outer-revoked-2");
      },
      10_000,
      "e2e.close for both revoked streams",
    );
    expect(closed.has("outer-stays")).toBe(false);
    expect(connector!.stats().liveHttpStreams).toBe(0);
  });

  test("endRemoteUiStreams leaves the authenticated system channel alone", async () => {
    const revokeSystemChannelDevice = vi.fn();
    await awaitConnectorReady(
      startConnector({ systemChannel: { open: () => null, revokeDevice: revokeSystemChannelDevice } }),
    );
    connector!.endRemoteUiStreams(DEVICE, "unauthorized");
    expect(revokeSystemChannelDevice).not.toHaveBeenCalled();
    expect(relay.frames.some((frame) => frame.header.t === "conn.revoke" && frame.header.d === DEVICE)).toBe(false);
  });

  test("once the store no longer holds a device's keys, its next frame is refused, never decrypted", async () => {
    const store = createRelayE2eSessionStore();
    const keys = makeE2eKeys();
    store.put(DEVICE, keys, 60_000);
    await awaitConnectorReady(startConnector({ e2eSessionStore: store }));
    relay.send({
      v: RELAY_PROTOCOL_VERSION,
      t: "e2e.open",
      src: "viewer",
      dst: "connector",
      s: "x",
      id: "outer-after-delete",
      d: DEVICE,
    });
    store.delete(DEVICE);
    const phone = fakePhone(keys);
    const start = phone.sealToConnector("outer-after-delete", "x", {
      v: RELAY_PROTOCOL_VERSION,
      t: "http.request.start",
      src: "viewer",
      dst: "connector",
      s: "inner-session",
      id: "inner-after-delete",
      m: "GET",
      u: "/hello",
      h: [],
    });
    relay.send(start.header, start.payload);
    const close = await relay.waitFor(
      (frame) => frame.header.t === "e2e.close" && frame.header.id === "outer-after-delete",
    );
    expect(close.header.e).toBe("unauthorized");
    expect(internal.requests.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Flow control on the e2e path: the relay Worker charges a stream's connector->viewer window on the
// WHOLE `e2e.data` payload (sealed inner frame: length prefix + JSON header + body + nonce + tag) and
// the viewer credits back exactly that many bytes. A connector that charged its own window on the
// plaintext chunk could send a full window of frames before the first credit and overshoot what the
// Worker had left; the Worker then dropped the frame and the session's single outer counter had a
// hole in it, which the phone answers by ending the whole session.
// ---------------------------------------------------------------------------

describe("relay end-to-end encryption: flow control accounting", () => {
  const E2E_DEVICE_ID = "mobile-device-e2e-flow";
  const SESSION = "phone-flow-session";
  const WINDOW = RELAY_FLOW_CREDIT_BYTES;

  interface ViewerStream {
    outerId: string;
    innerId: string;
    window: number;
    nextOuterSeq: number;
    nextInnerSeq: number;
    unreturned: number;
    chunks: Buffer[];
    ended: boolean;
  }

  /**
   * The Worker's rule, enforced from the viewer side of the fake relay: each e2e stream has a window of
   * `RELAY_FLOW_CREDIT_BYTES` charged on the outer payload length, replenished only by credits the
   * "viewer" sends back (equal to the payload length it accepted, never more than the window). A frame
   * that does not fit is a violation; so is any gap in the session's outer counter or a stream's `q`.
   */
  function startWorkerRulesViewer(phone: FakePhone, streams: ViewerStream[]) {
    const violations: string[] = [];
    let cursor = 0;
    let expectedCounter = 0n;
    const byOuter = new Map(streams.map((stream) => [stream.outerId, stream]));
    const drain = (): void => {
      while (cursor < relay.frames.length) {
        const frame = relay.frames[cursor++] as RelayFrame;
        if (frame.header.t !== "e2e.data") continue;
        const stream = byOuter.get(frame.header.id as string);
        if (!stream) continue;
        const counter = relayE2eCounterOf(frame.payload.subarray(0, RELAY_E2E_NONCE_BYTES));
        if (counter !== expectedCounter) violations.push(`outer counter ${counter} where ${expectedCounter} was due`);
        expectedCounter = counter + 1n;
        if (frame.header.q !== stream.nextOuterSeq) {
          violations.push(`${stream.outerId}: outer q ${frame.header.q} where ${stream.nextOuterSeq} was due`);
        }
        stream.nextOuterSeq += 1;
        if (frame.payload.length > stream.window) {
          violations.push(
            `${stream.outerId}: frame of ${frame.payload.length} bytes against a window of ${stream.window}`,
          );
          continue;
        }
        stream.window -= frame.payload.length;
        stream.unreturned += frame.payload.length;
        const inner = phone.open(frame);
        if (inner.header.t === "http.response.body") {
          if (inner.header.q !== stream.nextInnerSeq) {
            violations.push(`${stream.outerId}: inner q ${inner.header.q} where ${stream.nextInnerSeq} was due`);
          }
          stream.nextInnerSeq += 1;
          stream.chunks.push(inner.payload);
        } else if (inner.header.t === "http.response.end") {
          stream.ended = true;
        }
      }
    };
    // Credits go out on a slower clock than frames are read, so a stream can burn through its whole
    // window before the first one returns - the case that exposed the overshoot.
    const reader = setInterval(drain, 1);
    const credits = setInterval(() => {
      for (const stream of streams) {
        if (stream.unreturned <= 0) continue;
        const w = Math.min(stream.unreturned, WINDOW);
        stream.unreturned -= w;
        stream.window = Math.min(WINDOW, stream.window + w);
        relay.send({
          v: RELAY_PROTOCOL_VERSION,
          t: "flow.credit",
          src: "viewer",
          dst: "connector",
          s: SESSION,
          id: stream.outerId,
          w,
        });
      }
    }, 10);
    return {
      violations,
      get nextCounter() {
        return expectedCounter;
      },
      stop() {
        clearInterval(reader);
        clearInterval(credits);
        drain();
      },
    };
  }

  function patternBytes(total: number): Buffer {
    const out = Buffer.allocUnsafe(total);
    for (let i = 0; i < total; i++) out[i] = (i * 7 + (i >>> 8)) & 0xff;
    return out;
  }

  async function streamLargeResponses(sizes: number[]): Promise<void> {
    const origin = await startInternalOrigin((request, response) => {
      const total = Number(new URL(request.url ?? "/", "http://internal").searchParams.get("n"));
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(patternBytes(total));
    });
    try {
      const store = createRelayE2eSessionStore();
      const keys = makeE2eKeys();
      store.put(E2E_DEVICE_ID, keys, 120_000);
      await awaitConnectorReady(
        startConnector({
          e2eSessionStore: store,
          internalOrigin: { host: origin.host, port: origin.port, guardToken: origin.guardToken },
        }),
      );
      const phone = fakePhone(keys);
      const streams: ViewerStream[] = sizes.map((_, index) => ({
        outerId: `outer-flow-${index}`,
        innerId: `inner-flow-${index}`,
        window: WINDOW,
        nextOuterSeq: 0,
        nextInnerSeq: 0,
        unreturned: 0,
        chunks: [],
        ended: false,
      }));
      const viewer = startWorkerRulesViewer(phone, streams);
      try {
        streams.forEach((stream, index) => {
          relay.send({
            v: RELAY_PROTOCOL_VERSION,
            t: "e2e.open",
            src: "viewer",
            dst: "connector",
            s: SESSION,
            id: stream.outerId,
            d: E2E_DEVICE_ID,
          });
          for (const inner of [
            {
              v: RELAY_PROTOCOL_VERSION,
              t: "http.request.start",
              src: "viewer",
              dst: "connector",
              s: "inner-session",
              id: stream.innerId,
              m: "GET",
              u: `/pattern?n=${sizes[index]}`,
              h: [],
            },
            {
              v: RELAY_PROTOCOL_VERSION,
              t: "http.request.end",
              src: "viewer",
              dst: "connector",
              s: "inner-session",
              id: stream.innerId,
            },
          ] as RelayFrameHeader[]) {
            const sealed = phone.sealToConnector(stream.outerId, SESSION, inner);
            relay.send(sealed.header, sealed.payload);
          }
        });
        await waitFor(
          () => streams.every((stream) => stream.ended) || viewer.violations.length > 0,
          60_000,
          "every large response to finish or the relay window rule to be broken",
        );
      } finally {
        viewer.stop();
      }
      expect(viewer.violations).toEqual([]);
      streams.forEach((stream, index) => {
        expect(Buffer.concat(stream.chunks).equals(patternBytes(sizes[index] as number))).toBe(true);
      });
      // Every e2e.data the connector sent was counted, and none was skipped.
      const sent = relay.frames.filter((frame) => frame.header.t === "e2e.data").length;
      expect(viewer.nextCounter).toBe(BigInt(sent));
    } finally {
      await origin.close();
    }
  }

  test("a 7 MB e2e response never sends a frame that exceeds the relay's remaining window", async () => {
    await streamLargeResponses([7 * 1024 * 1024]);
  }, 90_000);

  test("several concurrent large e2e responses each stay inside their own window", async () => {
    await streamLargeResponses([3 * 1024 * 1024 + 123, 2 * 1024 * 1024 + 1, 4 * 1024 * 1024 - 77, 1024 * 1024]);
  }, 90_000);
});
