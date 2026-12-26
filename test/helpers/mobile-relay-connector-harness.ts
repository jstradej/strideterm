/**
 * The desktop connector, driven by a fake relay on one side and a real loopback HTTP/WebSocket
 * server on the other.
 *
 * Both halves are real sockets on real ports. A test that stubbed the transport would prove the
 * frame codec agrees with itself; what has to be proven here is that the connector reaches an
 * actual origin, rewrites exactly the headers it claims to, refuses to be pointed anywhere else,
 * and ends bounded when a stream misbehaves.
 */
/**
 * Shared set-up for the `mobile-relay-connector*.test.ts` files: the fake relay, the internal origin and the connector life cycle.
 */
import http from "node:http";
import net from "node:net";
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { type RelayConnector } from "../../electron/backend/mobile/mobile-relay-connector.js";
import {
  sealRelayE2eFrame,
  openRelayE2eFrame,
  type RelayE2eKeys,
} from "../../electron/backend/mobile/mobile-crypto.js";
import type { RelayInstallationIdentity } from "../../electron/backend/mobile/mobile-relay-identity.js";
import {
  decodeRelayFrame,
  encodeRelayFrame,
  rawEd25519PublicKey,
  RELAY_CONNECTOR_SUBPROTOCOL,
  RELAY_PROTOCOL_VERSION,
  relayConnectorChallengeTranscript,
  relayKeyFingerprint,
  type RelayFrame,
  type RelayFrameHeader,
} from "../../electron/backend/mobile/mobile-relay-protocol.js";

export const GUARD_TOKEN = "guard-token-for-this-test-only"; // pragma: allowlist secret
export const INSTALLATION_ID = "installation-under-test";

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export function makeIdentity(): RelayInstallationIdentity {
  const { privateKey } = generateKeyPairSync("ed25519");
  const raw = rawEd25519PublicKey(createPublicKey(privateKey));
  return {
    installationId: INSTALLATION_ID,
    publicKeyBase64Url: raw.toString("base64url"),
    fingerprint: relayKeyFingerprint(raw),
    signChallenge: (transcript: Buffer) => sign(null, transcript, privateKey),
  };
}

// ---------------------------------------------------------------------------
// A real internal origin: whatever a desktop's remote server would be, minus the desktop.
// ---------------------------------------------------------------------------

export interface InternalOrigin {
  host: string;
  port: number;
  guardToken: string;
  /** Every request that arrived, so a test can assert on what the connector actually forwarded. */
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }[];
  close(): Promise<void>;
}

export async function startInternalOrigin(
  handler?: (_request: http.IncomingMessage, _response: http.ServerResponse, _body: Buffer) => void,
  onWsMessage?: (_socket: WebSocket, _data: Buffer, _isBinary: boolean) => void,
): Promise<InternalOrigin> {
  const requests: InternalOrigin["requests"] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
      // The guard is the whole point of the loopback origin: it answers its connector and nobody
      // else on the machine.
      if (request.headers["x-strideterm-relay-origin"] !== GUARD_TOKEN) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      if (handler) {
        handler(request, response, body);
        return;
      }
      const url = new URL(request.url ?? "/", "http://internal");
      if (url.pathname === "/echo") {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
        return;
      }
      if (url.pathname === "/cookies") {
        response
          .writeHead(200, { "content-type": "text/plain", "Set-Cookie": ["a=1; HttpOnly", "b=2; HttpOnly"] })
          .end("cookies");
        return;
      }
      const STATIC_TYPES: Record<string, string> = {
        "/app.js": "application/javascript",
        "/style.css": "text/css",
        "/logo.svg": "image/svg+xml",
        "/face.ttf": "font/ttf",
        "/data.json": "application/json",
        "/problem.json": "application/problem+json",
        "/index.html": "text/html; charset=utf-8",
        "/note.txt": "text/plain",
      };
      if (STATIC_TYPES[url.pathname]) {
        response.writeHead(200, { "content-type": STATIC_TYPES[url.pathname] }).end("x".repeat(2048));
        return;
      }
      if (url.pathname === "/big") {
        const total = Number(url.searchParams.get("n") ?? "65536");
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(Buffer.alloc(total, 0x41));
        return;
      }
      response.writeHead(200, { "content-type": "text/plain", "x-seen-host": String(request.headers.host) }).end("ok");
    });
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket, request) => {
    if (request.headers["x-strideterm-relay-origin"] !== GUARD_TOKEN) {
      socket.close(1008, "forbidden");
      return;
    }
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (onWsMessage) {
        onWsMessage(socket, data, isBinary);
      } else {
        socket.send(isBinary ? data : `echo:${data.toString("utf8")}`);
      }
    });
  });

  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    host: "127.0.0.1",
    port,
    guardToken: GUARD_TOKEN,
    requests,
    async close() {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// A fake relay: the frame protocol from the other side.
// ---------------------------------------------------------------------------

export interface FakeRelay {
  origin: string;
  /** Frames the connector sent, in order. */
  frames: RelayFrame[];
  /** How many sockets have been accepted, whether or not they finished the handshake. */
  connections(): number;
  /** Resolves once a connector has completed the handshake. */
  ready: Promise<void>;
  send(header: RelayFrameHeader, payload?: Buffer): void;
  /** Sends bytes or text the codec has no form for, to exercise the connector's refusals. */
  sendRaw(data: Buffer | string): void;
  waitFor(predicate: (frame: RelayFrame) => boolean, timeoutMs?: number): Promise<RelayFrame>;
  /** How many connectors have completed the handshake since this relay started. */
  handshakes(): number;
  /** Every `conn.revoke` this relay received during a sync phase, in arrival order. */
  syncedRevocations(): { deviceId: string; revokedAt: number | undefined }[];
  /** How many sync phases completed (`conn.sync.complete` arrived). */
  syncsCompleted(): number;
  offeredGrants(): string[];
  dropConnection(): void;
  close(): Promise<void>;
}

export async function startFakeRelay(
  options: {
    expectFingerprint: () => string;
    nonce?: string;
    /** When true, the challenge is sent and nothing follows — a handshake that stalls. */
    silentAfterChallenge?: boolean;
    /**
     * When true, the sync is requested and `conn.ready` never follows, whatever the connector answers.
     *
     * The protocol-v2 equivalent of `silentAfterChallenge`: the relay has accepted the key and then
     * stops, which is the state the connector's own sync deadline exists to end.
     */
    silentAfterSyncRequest?: boolean;
  } = { expectFingerprint: () => "" },
): Promise<FakeRelay> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = http.createServer();
  const wss = new WebSocketServer({
    server,
    path: "/__relay/connect",
    handleProtocols: () => RELAY_CONNECTOR_SUBPROTOCOL,
  });
  const frames: RelayFrame[] = [];
  const waiters: { predicate: (frame: RelayFrame) => boolean; resolve: (frame: RelayFrame) => void }[] = [];
  const grants: string[] = [];
  let live: WebSocket | null = null;
  let sessionId = "relay-session-fake-0000000001";
  let handshakeCount = 0;
  let connectionCount = 0;
  let syncsCompleted = 0;
  const syncedRevocations: { deviceId: string; revokedAt: number | undefined }[] = [];
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  wss.on("connection", (socket) => {
    live = socket;
    connectionCount += 1;
    const nonce = options.nonce ?? Buffer.alloc(32, 0x11).toString("base64url");
    socket.send(
      encodeRelayFrame({ v: RELAY_PROTOCOL_VERSION, t: "conn.challenge", src: "relay", dst: "connector", n: nonce }),
    );
    socket.on("message", (data: Buffer) => {
      const frame = decodeRelayFrame(Buffer.from(data));
      frames.push(frame);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i];
        if (waiter && waiter.predicate(frame)) {
          waiters.splice(i, 1);
          waiter.resolve(frame);
        }
      }
      if (frame.header.t === "conn.authenticate") {
        grants.push(String(frame.header.g));
        // Verify exactly what a real relay verifies: the key is the one the grant pinned, and the
        // signature is over THIS relay's nonce.
        const raw = Buffer.from(String(frame.header.k), "base64url");
        const expected = options.expectFingerprint();
        if (expected && relayKeyFingerprint(raw) !== expected) {
          socket.close(1011, "fingerprint-mismatch");
          return;
        }
        const transcript = relayConnectorChallengeTranscript({
          audience: origin,
          desktopInstallationId: INSTALLATION_ID,
          connectorKeyFingerprint: relayKeyFingerprint(raw),
          nonce,
        });
        const ok = verify(
          null,
          transcript,
          createPublicKey({
            key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
            format: "der",
            type: "spki",
          }),
          Buffer.from(String(frame.header.p), "base64url"),
        );
        if (!ok) {
          socket.close(1011, "bad-proof");
          return;
        }
        handshakeCount += 1;
        // A relay that accepts the proof and then says nothing. The connector has to give up on its
        // own rather than sit in `authenticating` forever (review 1 finding 5).
        if (options.silentAfterChallenge) return;
        // PROTOCOL V2: the proof buys the sync phase, not readiness. Mirroring the real relay here
        // rather than jumping to `conn.ready` is what makes these tests exercise the phase the
        // production Durable Object actually runs.
        socket.send(
          encodeRelayFrame({ v: RELAY_PROTOCOL_VERSION, t: "conn.sync.request", src: "relay", dst: "connector" }),
        );
        return;
      }
      if (frame.header.t === "conn.revoke" && frame.header.s === undefined) {
        // A revoke with no session id is one from the sync phase; a live one names its session and is
        // recorded in `frames` like everything else.
        syncedRevocations.push({ deviceId: String(frame.header.d), revokedAt: frame.header.r });
        return;
      }
      if (frame.header.t === "conn.sync.complete") {
        syncsCompleted += 1;
        if (options.silentAfterSyncRequest) return;
        sessionId = `relay-session-fake-${String(handshakeCount).padStart(10, "0")}`;
        socket.send(
          encodeRelayFrame({
            v: RELAY_PROTOCOL_VERSION,
            t: "conn.ready",
            src: "relay",
            dst: "connector",
            s: sessionId,
          }),
        );
        resolveReady();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    origin,
    frames,
    ready,
    send(header, payload) {
      // The real relay never rewrites `s`/`id` on an `e2e.*` frame (AAD binds the outer header end to
      // end — see relay/worker's own notes), so this fake one does not either; every other type keeps
      // the existing behaviour of stamping the CURRENT session onto anything that named one at all.
      const isE2e = typeof header.t === "string" && header.t.startsWith("e2e.");
      const outgoing = isE2e ? header : { ...header, s: header.s === undefined ? undefined : sessionId };
      live?.send(encodeRelayFrame(outgoing, payload));
    },
    sendRaw(data) {
      live?.send(data);
    },
    waitFor(predicate, timeoutMs = 10_000) {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<RelayFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for a connector frame")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
    handshakes: () => handshakeCount,
    syncedRevocations: () => [...syncedRevocations],
    syncsCompleted: () => syncsCompleted,
    connections: () => connectionCount,
    offeredGrants: () => [...grants],
    dropConnection() {
      live?.terminate();
    },
    async close() {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export const identity = makeIdentity();

/**
 * Waits for the connector's own state, not for the relay's send.
 *
 * `relay.ready` resolves the moment the fake relay puts `conn.ready` on the wire; the connector
 * has not seen it yet at that point, and every assertion about a session id depends on it having.
 */
export async function awaitConnectorReady(created: RelayConnector, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (created.state() !== "ready") {
    if (Date.now() > deadline) throw new Error(`connector never became ready (${created.state()})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Polls [condition] until it holds, so a test can wait on the fake relay's own counters. */
export async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// Relay end-to-end encryption (plan 2026-09-23, decisions 1/2, §P3 acceptance).
//
// A `FakePhone` below plays the OTHER end of the encrypted channel by hand — sealing/opening with
// the same `mobile-crypto.ts` primitives a real Dart `RelayE2eProxy` mirrors, over frames sent
// through the SAME `FakeRelay` every other test in this file uses (which, after the edit above,
// forwards `e2e.*` frames' `s`/`id` unchanged, exactly like the real relay Worker).
// ---------------------------------------------------------------------------

export interface FakePhone {
  /** Seals an inner frame as `e2e.data` src=viewer, ready to hand to `relay.send`. */
  sealToConnector(
    outerId: string,
    s: string,
    innerHeader: RelayFrameHeader,
    innerPayload?: Buffer,
  ): { header: RelayFrameHeader; payload: Buffer };
  /** Opens an `e2e.data` frame the connector sent (src=connector), recovering the inner frame. */
  open(frame: RelayFrame): { header: RelayFrameHeader; payload: Buffer };
}

export function makeE2eKeys(): RelayE2eKeys {
  return { desktopToPhone: randomBytes(32), phoneToDesktop: randomBytes(32) };
}

export function fakePhone(keys: RelayE2eKeys): FakePhone {
  let outCounter = 0n;
  return {
    sealToConnector(outerId, s, innerHeader, innerPayload) {
      const innerBytes = Buffer.from(encodeRelayFrame(innerHeader, innerPayload));
      const outerHeader: RelayFrameHeader = {
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.data",
        src: "viewer",
        dst: "connector",
        s,
        id: outerId,
        q: 0,
      };
      const aad = Buffer.from(JSON.stringify(outerHeader), "utf8");
      const sealed = sealRelayE2eFrame(innerBytes, keys.phoneToDesktop, outCounter, aad);
      outCounter += 1n;
      return { header: outerHeader, payload: sealed };
    },
    open(frame) {
      const aad = Buffer.from(JSON.stringify(frame.header), "utf8");
      const innerBytes = openRelayE2eFrame(frame.payload, keys.desktopToPhone, aad);
      return decodeRelayFrame(innerBytes);
    },
  };
}
