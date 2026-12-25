import path from "node:path";
import { createMobileIdempotencyStore } from "./mobile/mobile-idempotency-store.js";
import { createAuditLogger } from "./logger.js";
import { createMobileAuditLogStore } from "./mobile/mobile-audit-log-store.js";
import { createMobileDeviceStore } from "./mobile/mobile-device-store.js";
import type { AppState } from "../shared/types/state.js";
import { type MobileCommandRuntime, createMobileCommandDispatcher } from "./mobile/mobile-command-dispatch.js";
import { recordInteraction as adaptiveRecordInteraction } from "./notifications/adaptive.js";
import { createMobileWebSessionTicketStore } from "./mobile/mobile-web-session-ticket-store.js";
import { createRemoteBrowserTicketStore } from "./remote-browser-ticket-store.js";
import { createRelayE2eOfferStore } from "./mobile/mobile-relay-e2e-offer-store.js";
import { createRelayE2eSessionStore } from "./mobile/mobile-relay-e2e-session-store.js";
import { createMobileNotificationOriginStore } from "./mobile/mobile-notification-origin-store.js";
import type { MobileRelayStatus } from "./mobile/mobile-relay-manager.js";
import {
  type MobileConnectedDevice,
  type MobileSessionStarted,
  MOBILE_SESSION_STARTED_CHANNEL,
} from "../shared/mobile-session-events.js";
import type { X25519KeyPair } from "./mobile/mobile-crypto.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";

// --- Which phones hold a live session right now ---
//
// remote-server.ts pushes the live mobile sessions every time that set changes. There can be two
// servers (direct and relay-origin), each reporting only its own sessions, so they are kept per
// source and merged here. The merged list is what the desktop shows as "a phone is connected".
export type LiveMobileSession = {
  deviceId: string;
  profileId: string;
  startedAt: number;
  remoteUiConnected: boolean;
  lastForegroundAt: number | null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeMobileIdentityLate {
  readonly clearAlertSession: (sessionId: string, expectedAlertId?: string) => boolean;
}

export interface RuntimeMobileIdentityCtx {
  late: RuntimeMobileIdentityLate;
  reviewBridgeRoot: string;
  getState: () => AppState;
  store: Untyped;
  shared: RuntimeSharedState;
  broadcastState: () => void;
  dependencies: RuntimeDependencies;
  mobileOwnKeyPair: X25519KeyPair;
  desktopProfileFocusOrder: () => string[];
}

export function createRuntimeMobileIdentity(ctx: RuntimeMobileIdentityCtx) {
  const {
    late,
    reviewBridgeRoot,
    getState,
    store,
    shared,
    broadcastState,
    dependencies,
    mobileOwnKeyPair,
    desktopProfileFocusOrder,
  } = ctx;
  const mobileIdempotencyDbPath = path.join(reviewBridgeRoot, "mobile-idempotency.db");
  const mobileIdempotencyStore = createMobileIdempotencyStore(mobileIdempotencyDbPath);
  const mobileAuditLogDbPath = path.join(reviewBridgeRoot, "mobile-audit-log.db");
  // Every row is mirrored to <logs dir>/mobile-audit.log so a monitoring agent can tail it.
  const mobileAuditFileLogger = createAuditLogger("mobile-audit");
  const mobileAuditLogStore = createMobileAuditLogStore(mobileAuditLogDbPath, { fileLogger: mobileAuditFileLogger });
  const mobileDeviceStore = createMobileDeviceStore({
    getDevices: () => getState().settings.integrations.mobile.devices,
    mutateDevices: async (fn) => {
      await store.mutate("mobile:devices", (draft: AppState) => {
        draft.settings.integrations.mobile.devices = fn(draft.settings.integrations.mobile.devices);
      });
      return getState().settings.integrations.mobile.devices;
    },
  });
  // Runtime business methods MobileCommandDispatcher calls — the exact same
  // methods Telegram/IPC/remote-server already call (runtime-task-handlers.ts,
  // createCloudflareTunnel/getPayload below). Resolved lazily via _rt (not yet
  // assigned to the final runtime object at this point in createRuntime) —
  // same forward-reference pattern createTelegramDispatch's getRt() uses.
  const mobileRuntimeAdapter: MobileCommandRuntime = {
    pauseTask: (workspaceId) => shared._rt.pauseTask(workspaceId),
    resumeTask: (workspaceId) => shared._rt.resumeTask(workspaceId),
    stopTask: (workspaceId) => shared._rt.stopTask(workspaceId),
    resetTask: (workspaceId) => shared._rt.resetTask(workspaceId),
    updateTaskDescription: (workspaceId, description) => shared._rt.updateTaskDescription(workspaceId, description),
    resendTaskInstruction: (workspaceId, role) => shared._rt.resendTaskInstruction(workspaceId, role),
    createCloudflareTunnel: () => shared._rt.createCloudflareTunnel(),
    getPayload: () => shared._rt.getPayload(),
    clearAlertForSession(sessionId, { expectedAlertId }) {
      if (!expectedAlertId || !late.clearAlertSession(sessionId, expectedAlertId)) return false;
      adaptiveRecordInteraction(sessionId);
      broadcastState();
      return true;
    },
  };
  // Single shared instance (plan §9.2/§10.6): the dispatcher issues tickets
  // from it below; remote-server.ts consumes/revokes from the SAME instance
  // via runtime.consumeMobileWebSessionTicket / MobileManager's revoke hook —
  // never a separate store, or an issued ticket would never be found.
  const mobileWebSessionTicketStore = createMobileWebSessionTicketStore();
  const remoteBrowserTicketStore = createRemoteBrowserTicketStore();
  // Relay end-to-end encryption (plan 2026-09-23, decision 1): the offer store is written by
  // remote.endpoint.request and read by remote.webSession.issue below, the session-key store is
  // written there and read by the relay connector (mobile-relay-connector.ts) as it wraps/unwraps
  // e2e.* frames, keyed by mobileDeviceId — passed to it below via createMobileRelayManager's
  // e2eSessionStore option. Both are single shared instances for the same reason the ticket store is
  // one.
  const mobileRelayE2eOfferStore = createRelayE2eOfferStore();
  const mobileRelayE2eSessionStore = createRelayE2eSessionStore();
  // Single shared instance for the same reason the ticket store is one: MobileManager records an
  // event's origin as it sends it and the dispatcher reads that record when the acknowledgement
  // comes back, so two instances would mean every ack finding nothing to clear.
  const mobileNotificationOrigins = createMobileNotificationOriginStore();
  const RELAY_OFF: MobileRelayStatus = {
    enabled: false,
    state: "off",
    relayOrigin: "",
    internalPort: 0,
    lastError: "",
  };
  const liveMobileSessionsBySource = new Map<string, LiveMobileSession[]>();
  function mobileDeviceDisplayName(deviceId: string): string {
    const label = mobileDeviceStore.getDevice(deviceId)?.label?.trim();
    return label || `Phone ${deviceId.slice(0, 8)}`;
  }
  function mergeLiveMobileSessions(): MobileConnectedDevice[] {
    // One entry per device, however many sessions it holds; the oldest session is when it "connected".
    const byDevice = new Map<string, LiveMobileSession>();
    for (const sessions of liveMobileSessionsBySource.values()) {
      for (const session of sessions) {
        const known = byDevice.get(session.deviceId);
        if (!known) {
          byDevice.set(session.deviceId, session);
          continue;
        }
        byDevice.set(session.deviceId, {
          ...(session.startedAt < known.startedAt ? session : known),
          startedAt: Math.min(known.startedAt, session.startedAt),
          remoteUiConnected: known.remoteUiConnected || session.remoteUiConnected,
          lastForegroundAt:
            known.lastForegroundAt === null
              ? session.lastForegroundAt
              : session.lastForegroundAt === null
                ? known.lastForegroundAt
                : Math.max(known.lastForegroundAt, session.lastForegroundAt),
        });
      }
    }
    return [...byDevice.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((session) => ({
        deviceId: session.deviceId,
        name: mobileDeviceDisplayName(session.deviceId),
        profileId: session.profileId,
        startedAt: session.startedAt,
        remoteUiConnected: session.remoteUiConnected,
        lastForegroundAt: session.lastForegroundAt,
      }));
  }
  function setLiveMobileSessions(source: string, sessions: ReadonlyArray<LiveMobileSession>): void {
    liveMobileSessionsBySource.set(
      source,
      sessions.map(({ deviceId, profileId, startedAt, remoteUiConnected, lastForegroundAt }) => ({
        deviceId,
        profileId,
        startedAt,
        remoteUiConnected,
        lastForegroundAt,
      })),
    );
    const previousIds = new Set(shared.mobileConnectedDevices.map((device) => device.deviceId));
    shared.mobileConnectedDevices = mergeLiveMobileSessions();
    shared.events.emit("mobile:status", { connectedDevices: shared.mobileConnectedDevices });
    // The edge, not the level: a device already connected (a second session, a reconnect through the
    // other server) is not a new phone appearing.
    for (const device of shared.mobileConnectedDevices) {
      if (previousIds.has(device.deviceId)) continue;
      const profileName = getState().profiles?.find((profile) => profile.id === device.profileId)?.name;
      const started: MobileSessionStarted = { ...device, profileName: profileName || device.profileId };
      shared.events.emit(MOBILE_SESSION_STARTED_CHANNEL, started);
    }
  }
  const mobileCommandDispatcher = createMobileCommandDispatcher({
    getState,
    getUiPackageDescriptor: dependencies.getUiPackageDescriptor,
    runtime: mobileRuntimeAdapter,
    idempotencyStore: mobileIdempotencyStore,
    auditLogStore: mobileAuditLogStore,
    ticketIssuer: mobileWebSessionTicketStore,
    notificationOrigins: mobileNotificationOrigins,
    relay: {
      status: () => shared.mobileRelayManager?.status() ?? RELAY_OFF,
      // ADR 0041: what the control plane last said about relay session idleness, read at mint time.
      mobileSessionIdleTtlMs: () => shared.mobileRelayManager?.mobileSessionIdleTtlMs() ?? null,
    },
    ownPrivateKey: mobileOwnKeyPair.privateKey,
    e2eOfferStore: mobileRelayE2eOfferStore,
    e2eSessionStore: mobileRelayE2eSessionStore,
    // Read at mint time, not at dispatch time: a ticket outlives the authorisation that produced it
    // by a minute, so the record is re-read immediately before it is issued (production hardening §5
    // "Ticket" 5).
    currentDevice: (deviceId: string) => mobileDeviceStore.getDevice(deviceId),
    // The relay end-to-end latch (`MobileDeviceRecord.relayE2eSeenAt`), written once a device has
    // completed an encrypted relay session.
    markRelayE2eSeen: (deviceId: string) => mobileDeviceStore.markRelayE2eSeen(deviceId),
    setNotificationFeatures: (deviceId, features) => mobileDeviceStore.updateNotificationFeatures(deviceId, features),
    desktopProfileFocusOrder,
  });

  return {
    remoteBrowserTicketStore,
    mobileDeviceStore,
    mobileRelayE2eSessionStore,
    mobileAuditLogStore,
    mobileCommandDispatcher,
    mobileWebSessionTicketStore,
    mobileNotificationOrigins,
    setLiveMobileSessions,
    RELAY_OFF,
    mobileAuditFileLogger,
    mobileIdempotencyStore,
  };
}
