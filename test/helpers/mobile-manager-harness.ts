/**
 * Shared set-up for the `mobile-manager*.test.ts` files: the fake runtime, the manager fixture, device pairing and command envelope builders.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { afterEach, vi } from "vitest";
import { MobileManager } from "../../electron/backend/mobile/mobile-manager.js";
import { createMobilePairing } from "../../electron/backend/mobile/mobile-pairing.js";
import { createMobileDeviceStore } from "../../electron/backend/mobile/mobile-device-store.js";
import { createMobileAuditLogStore } from "../../electron/backend/mobile/mobile-audit-log-store.js";
import { createMobileIdempotencyStore } from "../../electron/backend/mobile/mobile-idempotency-store.js";
import {
  createMobileCommandDispatcher,
  type MobileCommandRuntime,
} from "../../electron/backend/mobile/mobile-command-dispatch.js";
import { createMobileWebSessionTicketStore } from "../../electron/backend/mobile/mobile-web-session-ticket-store.js";
import { createMobileNotificationOriginStore } from "../../electron/backend/mobile/mobile-notification-origin-store.js";
import { createInMemoryMobileFirebaseTransport } from "../../electron/backend/mobile/mobile-firebase-transport.js";
import {
  deriveSessionKey,
  exportRawPublicKey,
  generateX25519KeyPair,
  buildRoutingAad,
  sealEnvelope,
} from "../../electron/backend/mobile/mobile-crypto.js";
import { SESSION_KEY_HKDF_INFO } from "../../electron/backend/mobile/mobile-schemas.js";
import type {
  Capability,
  Command,
  EncryptedEnvelope,
  MobileDeviceRecord,
} from "../../electron/backend/mobile/mobile-schemas.js";
import type { AppState } from "../../electron/shared/types/state.js";

export const OWN_DEVICE_ID = "desktop-1";
export const PROTOCOL_INFO = Buffer.from(SESSION_KEY_HKDF_INFO);

export const tempDirs: string[] = [];
export const openStores: Array<{ close(): void }> = [];

/** Call once at the top level of every test file of this suite. */
export function registerMobileManagerHooks(): void {
  afterEach(async () => {
    for (const store of openStores.splice(0)) store.close();
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });
}

export async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export function makeFakeRuntime(): MobileCommandRuntime & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    pauseTask(workspaceId) {
      calls.push(`pauseTask:${workspaceId}`);
      return { ok: true };
    },
    async resumeTask(workspaceId) {
      calls.push(`resumeTask:${workspaceId}`);
      return { ok: true };
    },
    stopTask(workspaceId) {
      calls.push(`stopTask:${workspaceId}`);
      return { ok: true };
    },
    async resetTask(workspaceId) {
      calls.push(`resetTask:${workspaceId}`);
      return { ok: true };
    },
    async updateTaskDescription(workspaceId, description) {
      calls.push(`updateTaskDescription:${workspaceId}:${description}`);
      return { ok: true };
    },
    async resendTaskInstruction(workspaceId, role) {
      calls.push(`resendTaskInstruction:${workspaceId}:${role}`);
      return { ok: true };
    },
    async createCloudflareTunnel() {
      calls.push("createCloudflareTunnel");
    },
    getPayload() {
      return { remoteAccess: { enabled: true, host: "0.0.0.0", tunnel: { status: "connected", publicUrl: "" } } };
    },
    clearAlertForSession(sessionId) {
      calls.push(`clearAlertForSession:${sessionId}`);
      return true;
    },
  };
}

export async function createFixture(
  overrides: {
    now?: () => number;
    ownDeviceId?: string;
    getProfileIds?: () => string[];
    getCatalogSignature?: (allowedProfileIds: string[]) => string;
  } = {},
) {
  // The desktop installation this manager IS. Defaults to the one every existing test uses; a
  // test that needs a second computer passes its own, because the installation (data dir) is the
  // security principal — not the process and not a window (review 2 §Multiwindow).
  const ownDeviceId = overrides.ownDeviceId ?? OWN_DEVICE_ID;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-manager-"));
  tempDirs.push(dir);
  const auditLogStore = createMobileAuditLogStore(path.join(dir, "audit.db"));
  const idempotencyStore = createMobileIdempotencyStore(path.join(dir, "idempotency.db"));
  openStores.push(auditLogStore, idempotencyStore);

  let devices: MobileDeviceRecord[] = [];
  const mutateDevices = async (fn: (current: MobileDeviceRecord[]) => MobileDeviceRecord[]) => {
    devices = fn(devices);
    return devices;
  };
  const deviceStore = createMobileDeviceStore({ getDevices: () => devices, mutateDevices });

  const desktopKeyPair = generateX25519KeyPair();
  const desktopPublicKeyBase64 = exportRawPublicKey(desktopKeyPair.publicKey).toString("base64");

  const transport = createInMemoryMobileFirebaseTransport();
  await transport.connect();

  const state: AppState = {
    activeWorkspaceId: "",
    settings: {
      remoteAccess: {
        enabled: true,
        host: "0.0.0.0",
        port: 4756,
        token: "x",
        customPublicUrl: "",
        cloudflaredPath: "",
        autoTunnel: true,
      },
    } as AppState["settings"],
    tabTemplates: [],
    profiles: [],
    workspaces: [
      { id: "ws-1", profileId: "default", kind: "task", task: { taskId: "task-1", state: "paused" } },
      // A second workspace so a test can issue two genuinely distinct commands and tell their
      // effects apart (the out-of-order delivery test).
      { id: "ws-2", profileId: "default", kind: "task", task: { taskId: "task-2", state: "paused" } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] as any,
    ssh: {} as AppState["ssh"],
    windowSlots: [],
  };
  const runtime = makeFakeRuntime();
  const ticketStore = createMobileWebSessionTicketStore();
  const commandDispatcher = createMobileCommandDispatcher({
    getState: () => state,
    runtime,
    idempotencyStore,
    auditLogStore,
    ticketIssuer: ticketStore,
  });

  const pairing = createMobilePairing({
    transport,
    deviceStore,
    auditLogStore,
    identity: { deviceId: ownDeviceId, label: "My Desktop", publicKeyBase64: desktopPublicKeyBase64 },
    // Adoption is not what this file tests — mobile-pairing.test.ts and
    // mobile-manager.activation.test.ts own the three checks a claim must pass (review 3 §P0.1),
    // including the real HMAC recomputation. Here a claim that reaches the watcher is meant to be
    // adopted, so the proof step is a constant.
    verifyKeyProof: () => true,
  });

  const revokeRemoteSessions = vi.fn();
  const revokeRelayE2eSession = vi.fn();
  const endRemoteUiStreams = vi.fn();
  const externalNotificationEvents = new EventEmitter();
  const notificationOrigins = createMobileNotificationOriginStore();
  const manager = new MobileManager({
    transport,
    pairing,
    deviceStore,
    auditLogStore,
    commandDispatcher,
    externalNotificationEvents,
    ownDeviceId,
    ownPrivateKey: desktopKeyPair.privateKey,
    ticketStore,
    notificationOrigins,
    revokeRemoteSessions,
    revokeRelayE2eSession,
    endRemoteUiStreams,
    now: overrides.now,
    getProfileIds: overrides.getProfileIds,
    getCatalogSignature: overrides.getCatalogSignature,
  });

  return {
    ownDeviceId,
    manager,
    transport,
    deviceStore,
    // The same seam runtime.ts wires to `store.mutate`. Exposed so a test can put the persisted
    // device list into a state the store's own API deliberately has no method for — there is no
    // in-place device-key rotation in the product (a re-paired phone claims as a NEW device id),
    // so the only way to exercise the receiver's behaviour when a record's sessionKeyVersion moves is to
    // write it directly.
    mutateDevices,
    auditLogStore,
    runtime,
    externalNotificationEvents,
    desktopKeyPair,
    state,
    ticketStore,
    notificationOrigins,
    revokeRemoteSessions,
    revokeRelayE2eSession,
    endRemoteUiStreams,
  };
}

/** Adds a device directly (bypassing the pairing flow) with a real X25519 keypair, so tests can build valid envelopes "as if sent by the mobile app". */
export async function addMobileDevice(
  deviceStore: ReturnType<typeof createMobileDeviceStore>,
  overrides: {
    deviceId?: string;
    /** The desktop installation this device is paired WITH. Defaults to the usual one. */
    pairId?: string;
    capabilities?: Capability[];
    profileAllowlist?: string[];
    minPriority?: "high" | "normal" | "low";
    mutedKinds?: string[];
    /**
     * Devices are marked verified by default so the many tests about *delivery* aren't all
     * really testing the pairing handshake. The handshake itself has its own describe block,
     * which passes `verified: false` and drives the round trip for real.
     */
    verified?: boolean;
    /**
     * Reuses an existing keypair instead of generating one. The two-computer tests need ONE phone
     * present in two desktops' device stores — same physical device, same public key, two pair
     * records — which is exactly the case review 2 asks the semantics to be explicit about.
     */
    keyPair?: ReturnType<typeof generateX25519KeyPair>;
  } = {},
) {
  const keyPair = overrides.keyPair ?? generateX25519KeyPair();
  const deviceId = overrides.deviceId || "mobile-1";
  await deviceStore.addDevice({
    deviceId,
    uid: `uid-${deviceId}`,
    pairId: overrides.pairId ?? OWN_DEVICE_ID,
    platform: "android",
    label: "Pixel 8",
    fingerprint: "AB:CD",
    pairingId: "pairing-1",
    grantCommitment: "grant-commitment",
    keyProof: "k".repeat(43),
    state: "keyProven",
    publicKey: exportRawPublicKey(keyPair.publicKey).toString("base64"),
    sessionKeyVersion: 1,
    // Every grant by default: this fixture backs the tests about delivery, dispatch and the
    // handshake, none of which are about authorization. The tests that ARE about it pass an
    // explicit, narrower list.
    capabilities:
      overrides.capabilities ??
      ([
        "notifications",
        "status.read",
        "task.control",
        "task.destructive",
        "remote.request",
        "remote.webSession",
      ] as Capability[]),
    profileAllowlist: overrides.profileAllowlist || ["default"],
    now: 1000,
  });
  if (overrides.minPriority || overrides.mutedKinds) {
    await deviceStore.updateNotificationFilter(deviceId, {
      minPriority: overrides.minPriority || "low",
      mutedKinds: overrides.mutedKinds || [],
    });
  }
  // `verified` now means "activated": a human compared the pairing code and the cloud committed it
  // (review 3 §P0.1). The option keeps its name because what it means to a test has not changed —
  // "is this device usable" — but the mechanism has: nothing automatic reaches `active` any more.
  if (overrides.verified !== false) {
    await deviceStore.markActive(deviceId, 1000);
  }
  return { deviceId, keyPair };
}

export function sessionKeyFor(
  mobilePrivateKey: Parameters<typeof deriveSessionKey>[0],
  desktopPublicKey: Parameters<typeof deriveSessionKey>[1],
  // The salt is the pairId, so one phone paired with two desktops holds two different session
  // keys even though its own keypair never changes — see the two-computer block below.
  pairId = OWN_DEVICE_ID,
) {
  return deriveSessionKey(mobilePrivateKey, desktopPublicKey, Buffer.from(pairId), PROTOCOL_INFO);
}

/**
 * Seals `command` into an envelope addressed to this desktop.
 *
 * `messageId` also becomes the inner command's `commandId`, because the receiver now requires the
 * two to be equal before it will claim anything (review 2 §P0.2) — and because the RTDB node key,
 * the AAD and the result path are all bound to the outer id while the claim and the idempotency
 * ledger key off the inner one, so a fixture where they differ describes a message no honest client
 * can produce. A test that wants them to differ says so explicitly with `innerCommandId`.
 */
export function buildCommandEnvelope(params: {
  messageId: string;
  senderDeviceId: string;
  sessionKey: Buffer;
  command: Command;
  /** Defaults to this desktop. A test that names something else exercises review 2 §P0.2. */
  targetDeviceId?: string;
  pairId?: string;
  /** Deliberately breaks the inner/outer id equality. */
  innerCommandId?: string;
  /** Deliberately breaks the inner/outer TIMESTAMP equality, or puts the envelope outside its window. */
  createdAtOverride?: number;
  expiresAtOverride?: number;
}): EncryptedEnvelope {
  const pairId = params.pairId ?? OWN_DEVICE_ID;
  const targetDeviceId = params.targetDeviceId ?? OWN_DEVICE_ID;
  const command = { ...params.command, commandId: params.innerCommandId ?? params.messageId } as Command;
  // The envelope carries the COMMAND's own timestamps, because the receiver requires them to be equal
  // (review 3 §P0.4) and additionally checks the outer pair against its own clock. The fixed
  // `createdAt: 1000, expiresAt: 2000` these fixtures used to carry is 1970, so every envelope built
  // that way now reads as long expired — which is the new behaviour working, not a fixture detail.
  const createdAt = params.createdAtOverride ?? command.createdAt;
  const expiresAt = params.expiresAtOverride ?? command.expiresAt;
  const aad = buildRoutingAad({
    protocolVersion: 2,
    pairId,
    sourceDeviceId: params.senderDeviceId,
    targetDeviceId,
    messageId: params.messageId,
    messageType: "command",
    sessionKeyVersion: 1,
    createdAt,
    expiresAt,
  });
  const sealed = sealEnvelope(Buffer.from(JSON.stringify(command)), params.sessionKey, aad);
  return {
    protocolVersion: 2,
    pairId,
    senderDeviceId: params.senderDeviceId,
    targetDeviceId,
    messageId: params.messageId,
    messageType: "command",
    nonce: sealed.nonce.toString("base64"),
    createdAt,
    expiresAt,
    ciphertext: sealed.ciphertext.toString("base64"),
    aad: aad.toString("base64"),
    sessionKeyVersion: 1,
  };
}

export function makePauseCommand(overrides: Partial<Command> = {}): Command {
  // A one-minute lifetime, not a billion — COMMAND_POLICY bounds `expiresAt - createdAt` per type
  // now (review 2 §P0.3), and a fixture that quietly declared a 12-day TTL would be exercising the
  // rejection path rather than the behaviour each test is actually about.
  const createdAt = Date.now();
  return {
    commandId: "cmd-1",
    idempotencyKey: "idem-1",
    createdAt,
    expiresAt: createdAt + 60_000,
    profileId: "default",
    targetDeviceId: OWN_DEVICE_ID,
    status: "queued",
    type: "task.pause",
    payload: { workspaceId: "ws-1", taskId: "task-1" },
    ...overrides,
  } as Command;
}
