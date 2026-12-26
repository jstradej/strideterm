/**
 * Shared set-up for the `mobile-command-dispatch*.test.ts` files: fixtures, fakes and the dispatcher builders.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import type { KeyObject } from "node:crypto";
import { afterEach } from "vitest";
import {
  createMobileCommandDispatcher,
  type MobileCommandDispatcherDeps,
  type MobileCommandRuntime,
} from "../../electron/backend/mobile/mobile-command-dispatch.js";
import { createMobileIdempotencyStore } from "../../electron/backend/mobile/mobile-idempotency-store.js";
import { createMobileAuditLogStore } from "../../electron/backend/mobile/mobile-audit-log-store.js";
import { createMobileWebSessionTicketStore } from "../../electron/backend/mobile/mobile-web-session-ticket-store.js";
import { createMobileNotificationOriginStore } from "../../electron/backend/mobile/mobile-notification-origin-store.js";
import { type RelayE2eOfferStore } from "../../electron/backend/mobile/mobile-relay-e2e-offer-store.js";
import { type RelayE2eSessionStore } from "../../electron/backend/mobile/mobile-relay-e2e-session-store.js";
import { type Command, type MobileDeviceRecord } from "../../electron/backend/mobile/mobile-schemas.js";
import type { AppState } from "../../electron/shared/types/state.js";

/**
 * The redeeming server's context — a ticket names the transport and the origin it may be used at, so
 * reading one back takes saying which server is asking (production hardening §5 "Ticket" 2).
 *
 * Two of them, because this suite covers both transports: the legacy tunnel and the managed relay.
 */
export const TICKET_CONTEXT = {
  transport: "legacy" as const,
  origins: ["https://example.trycloudflare.com", "https://tunnel.example.com"],
};

export const MASTER_TOKEN = "SUPER-SECRET-MASTER-REMOTE-TOKEN"; // pragma: allowlist secret

export const tempDirs: string[] = [];
export const openStores: Array<{ close(): void }> = [];

/** Call once at the top level of every test file of this suite. */
export function registerMobileCommandDispatchHooks(): void {
  afterEach(async () => {
    for (const store of openStores.splice(0)) store.close();
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });
}

export function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    activeWorkspaceId: "",
    settings: {
      remoteAccess: {
        enabled: true,
        host: "0.0.0.0",
        port: 4756,
        token: MASTER_TOKEN,
        customPublicUrl: "",
        cloudflaredPath: "",
        autoTunnel: true,
      },
    } as AppState["settings"],
    tabTemplates: [],
    profiles: [
      { id: "default", name: "Default", color: "#123456", workspaceIds: ["ws-1"] },
      { id: "other", name: "Other", color: "#654321", workspaceIds: ["ws-other-profile"] },
    ],
    workspaces: [
      {
        id: "ws-1",
        profileId: "default",
        kind: "task",
        // A name and a sequence number, because `workspace.status.get` answers with the SAME string
        // the desktop's own UI shows — `formatWorkspaceDisplayName`, which appends the number for a
        // task workspace. A fixture without them would let the two drift apart untested.
        name: "Fix the parser",
        task: { taskId: "task-1", state: "paused", sequenceNumber: 3 },
      },
      {
        id: "ws-other-profile",
        profileId: "other",
        kind: "task",
        task: { taskId: "task-2", state: "paused" },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] as any,
    ssh: {} as AppState["ssh"],
    windowSlots: [],
    ...overrides,
  };
}

export function makeDevice(overrides: Partial<MobileDeviceRecord> = {}): MobileDeviceRecord {
  return {
    deviceId: "dev-1",
    uid: "uid-1",
    pairId: "pair-1",
    platform: "android",
    label: "Pixel 8",
    fingerprint: "AB:CD",
    publicKey: "pub",
    sessionKeyVersion: 1,
    capabilities: [
      "notifications",
      "status.read",
      "task.control",
      "task.destructive",
      "remote.request",
      "remote.webSession",
    ],
    profileAllowlist: ["default"],
    createdAt: 1000,
    lastSeenAt: 1000,
    revoked: false,
    revokedAt: null,
    remoteUiPaused: false,
    pairingId: "pairing-1",
    grantCommitment: "grant-commitment",
    keyProof: "k".repeat(43),
    state: "active",
    verifiedAt: 1000,
    activatedAt: 1000,
    notificationFilter: { minPriority: "low", mutedKinds: [] },
    notificationFeatures: [],
    ...overrides,
  };
}

export function makeCommand(overrides: Partial<Command> & { type: Command["type"]; payload: unknown }): Command {
  // A one-minute lifetime, not a billion: COMMAND_POLICY bounds `expiresAt - createdAt` per type
  // (review 2 §P0.3), so a fixture declaring a 12-day TTL would exercise the rejection path rather
  // than whatever each test is actually about.
  const createdAt = Date.now();
  return {
    commandId: "cmd-1",
    idempotencyKey: "idem-1",
    createdAt,
    expiresAt: createdAt + 60_000,
    profileId: "default",
    targetDeviceId: "dev-1",
    status: "queued",
    ...overrides,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as Command;
}

export function createFakeRuntime(): MobileCommandRuntime & {
  calls: string[];
  setReviewOutcome: (outcome: import("../../electron/shared/operation-events.js").OperationFinished) => void;
  setTunnelState: (status: string, publicUrl?: string) => void;
  setResult: (
    method: "pause" | "resume" | "stop" | "reset" | "updateDescription" | "resendInstruction",
    ok: boolean,
  ) => void;
} {
  const calls: string[] = [];
  const tunnel = {
    status: "connected",
    publicUrl: "https://example.trycloudflare.com",
    mode: "quick",
  };
  const results = {
    pause: true,
    resume: true,
    stop: true,
    reset: true,
    updateDescription: true,
    resendInstruction: true,
  };
  let reviewOutcome: import("../../electron/shared/operation-events.js").OperationFinished | undefined;
  return {
    calls,
    setReviewOutcome(outcome) {
      reviewOutcome = outcome;
    },
    setTunnelState(status, publicUrl = "") {
      tunnel.status = status;
      tunnel.publicUrl = publicUrl;
    },
    setResult(method, ok) {
      results[method] = ok;
    },
    pauseTask(workspaceId) {
      calls.push(`pauseTask:${workspaceId}`);
      return { ok: results.pause };
    },
    async resumeTask(workspaceId) {
      calls.push(`resumeTask:${workspaceId}`);
      return { ok: results.resume };
    },
    stopTask(workspaceId) {
      calls.push(`stopTask:${workspaceId}`);
      return { ok: results.stop };
    },
    async resetTask(workspaceId) {
      calls.push(`resetTask:${workspaceId}`);
      return { ok: results.reset };
    },
    async updateTaskDescription(workspaceId, description) {
      calls.push(`updateTaskDescription:${workspaceId}:${description}`);
      return { ok: results.updateDescription };
    },
    async resendTaskInstruction(workspaceId, role) {
      calls.push(`resendTaskInstruction:${workspaceId}:${role}`);
      return { ok: results.resendInstruction };
    },
    async startPullRequestReview(input, _windowId, profileId) {
      calls.push(`startPullRequestReview:${input.provider}:${input.prKey}:${profileId}`);
      return {
        started: true as const,
        operationId: reviewOutcome?.operationId ?? "op-review-1",
        replayed: reviewOutcome != null,
        ...(reviewOutcome ? { outcome: reviewOutcome } : {}),
      };
    },
    async createCloudflareTunnel() {
      calls.push("createCloudflareTunnel");
      tunnel.status = "connected";
      tunnel.publicUrl = "https://example.trycloudflare.com";
    },
    getPayload() {
      return {
        remoteAccess: {
          enabled: true,
          host: "0.0.0.0",
          tunnel: { ...tunnel },
          // Deliberately include the token here too, mimicking a worst-case
          // real payload — sanitizeRemoteStatus must strip it regardless.
          token: MASTER_TOKEN,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      };
    },
    clearAlertForSession(sessionId, { expectedAlertId }) {
      calls.push(`clearAlertForSession:${sessionId}:expected=${expectedAlertId}`);
      return true;
    },
  };
}

/** What the dispatcher is told about a managed relay. `null` means this build has none at all. */
export type RelayFixture = { enabled: boolean; state: string; relayOrigin: string } | null;

export async function createFixture(
  stateOverrides: Partial<AppState> = {},
  relay: RelayFixture = null,
  e2e: { ownPrivateKey: KeyObject; offerStore: RelayE2eOfferStore; sessionStore: RelayE2eSessionStore } | null = null,
  extraDeps: Partial<MobileCommandDispatcherDeps> = {},
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-dispatch-"));
  tempDirs.push(dir);
  const idempotencyStore = createMobileIdempotencyStore(path.join(dir, "idempotency.db"));
  const auditLogStore = createMobileAuditLogStore(path.join(dir, "audit.db"));
  openStores.push(idempotencyStore, auditLogStore);
  const state = makeState(stateOverrides);
  // The dispatcher now refuses a relay ticket without an `e2e` block unless `relay.requireE2e` is an
  // explicit false (and treats a state with no setting at all as required). Most of this suite is not
  // about that and mints relay tickets with no acceptance, so the fixture starts with the requirement
  // OFF; the tests that are about it turn it on through `setRequireE2e`. The shipped default (true)
  // is pinned in default-state.test.ts, not here.
  state.settings.integrations ??= { mobile: { relay: { requireE2e: false } } } as never;
  const runtime = createFakeRuntime();
  const ticketStore = createMobileWebSessionTicketStore();
  const notificationOrigins = createMobileNotificationOriginStore();
  const dispatcher = createMobileCommandDispatcher({
    getState: () => state,
    runtime,
    idempotencyStore,
    auditLogStore,
    ticketIssuer: ticketStore,
    notificationOrigins,
    relay: relay ? { status: () => relay } : undefined,
    ownPrivateKey: e2e?.ownPrivateKey,
    e2eOfferStore: e2e?.offerStore,
    e2eSessionStore: e2e?.sessionStore,
    ...extraDeps,
  });
  return { dispatcher, runtime, idempotencyStore, auditLogStore, ticketStore, notificationOrigins, state, dir };
}
