import type { MobileFirebaseConfig } from "./mobile/mobile-firebase-config.js";
import { createFirebaseMobileTransport } from "./mobile/mobile-firebase-transport-rest.js";
import type { MobileFirebaseTransport } from "./mobile/mobile-firebase-transport.js";
import { createMobilePairing } from "./mobile/mobile-pairing.js";
import os from "node:os";
import {
  deriveSessionKey,
  publicKeyFromRaw,
  decodeCanonicalPublicKey,
  computeKeyProof,
  keyProofsEqual,
  type X25519KeyPair,
} from "./mobile/mobile-crypto.js";
import { SESSION_KEY_HKDF_INFO, PROTOCOL_VERSION } from "./mobile/mobile-schemas.js";
import { MobileManager } from "./mobile/mobile-manager.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import type { RelayReason } from "./mobile/mobile-relay-protocol.js";
import { createCachedMobileSystemPayloadSource } from "./mobile/mobile-system-channel-source.js";
import { createMobileSystemChannel } from "./mobile/mobile-system-channel.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { projectMobileWorkspaces } from "./mobile/mobile-workspace-projection.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRelayE2eSessionStore } from "./mobile/mobile-relay-e2e-session-store.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeMobileManagerCtx {
  shared: RuntimeSharedState;
  ensureInstallationRestClient: Untyped;
  dependencies: RuntimeDependencies;
  mobileDeviceStore: Untyped;
  mobileAuditLogStore: Untyped;
  mobileOwnPublicKeyBase64: string;
  mobileOwnKeyPair: X25519KeyPair;
  getState: () => AppState;
  mobileCommandDispatcher: Untyped;
  mobileWebSessionTicketStore: Untyped;
  mobileNotificationOrigins: Untyped;
  mobileRelayE2eSessionStore: ReturnType<typeof createRelayE2eSessionStore>;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
}

export function createRuntimeMobileManager(ctx: RuntimeMobileManagerCtx) {
  const {
    shared,
    ensureInstallationRestClient,
    dependencies,
    mobileDeviceStore,
    mobileAuditLogStore,
    mobileOwnPublicKeyBase64,
    mobileOwnKeyPair,
    getState,
    mobileCommandDispatcher,
    mobileWebSessionTicketStore,
    mobileNotificationOrigins,
    mobileRelayE2eSessionStore,
    getPayload,
  } = ctx;
  const mobileTransportDeps = {
    config: shared.mobileFirebase.config,
    missingConfig: shared.mobileFirebase.missing,
    configRefusal: shared.mobileFirebase.refusal,
    // ONE CLIENT, WHICHEVER SIDE ASKS FIRST. The pairing transport and the account flow share a
    // single anonymous session by construction: two would be two uids for one machine.
    createClient: (config: MobileFirebaseConfig) => ensureInstallationRestClient(config),
  };
  const createMobileFirebaseTransportImpl =
    dependencies.createMobileFirebaseTransport || (() => createFirebaseMobileTransport(mobileTransportDeps));
  const mobileTransport: MobileFirebaseTransport = createMobileFirebaseTransportImpl();
  const mobilePairing = createMobilePairing({
    transport: mobileTransport,
    deviceStore: mobileDeviceStore,
    auditLogStore: mobileAuditLogStore,
    identity: {
      get deviceId() {
        return shared.mobileDeviceId;
      },
      label: os.hostname() || "strIDEterm Desktop",
      publicKeyBase64: mobileOwnPublicKeyBase64,
    },
    // The claim-time key proof, recomputed with THIS installation's private key (review 3 §P0.1).
    //
    // Wired here rather than inside mobile-pairing.ts because the private key lives with the runtime,
    // and pairing has never needed it for anything else. This is the check an attacker cannot pass: the
    // proof is an HMAC under a session key derived from this key and the record's public key, over a
    // transcript containing a challenge that only ever existed in the QR — so a device record inserted
    // straight into the database, with any public key its author likes, cannot produce one.
    verifyKeyProof: ({ device, pairingId, challengeBase64Url }) => {
      try {
        const sessionKey = deriveSessionKey(
          mobileOwnKeyPair.privateKey,
          publicKeyFromRaw(decodeCanonicalPublicKey(device.publicKey)),
          Buffer.from(device.pairId),
          Buffer.from(SESSION_KEY_HKDF_INFO),
        );
        const expected = computeKeyProof(sessionKey, {
          protocolVersion: PROTOCOL_VERSION,
          pairId: shared.mobileDeviceId,
          pairingId,
          desktopDeviceId: shared.mobileDeviceId,
          desktopPublicKeyBase64: mobileOwnPublicKeyBase64,
          mobileDeviceId: device.deviceId,
          mobilePublicKeyBase64: device.publicKey,
          challengeBase64Url,
        });
        return keyProofsEqual(expected, device.keyProof);
      } catch {
        // A malformed key or challenge is a failed proof, not a crash: the claim is refused and the
        // reason is the fixed `key-proof-failed` code.
        return false;
      }
    },
  });
  const MobileManagerImpl = dependencies.MobileManager || MobileManager;
  const mobileManager = new MobileManagerImpl({
    getProfileIds: () => (getState().profiles || []).map((profile) => profile.id),
    getCatalogSignature: (allowedProfileIds: string[]) => {
      const state = getState();
      return JSON.stringify(
        allowedProfileIds.map((id) => {
          const profile = state.profiles.find((entry) => entry.id === id);
          const workspaces = state.workspaces.filter((workspace) => (workspace.profileId || "default") === id);
          return [
            id,
            profile?.name ?? null,
            workspaces.length,
            workspaces
              .map((workspace) => formatWorkspaceDisplayName(workspace))
              .filter(Boolean)
              .slice(0, 5),
          ];
        }),
      );
    },
    transport: mobileTransport,
    pairing: mobilePairing,
    deviceStore: mobileDeviceStore,
    auditLogStore: mobileAuditLogStore,
    commandDispatcher: mobileCommandDispatcher,
    externalNotificationEvents: shared.externalNotificationEvents,
    ownDeviceId: shared.mobileDeviceId,
    ownPrivateKey: mobileOwnKeyPair.privateKey,
    ticketStore: mobileWebSessionTicketStore,
    notificationOrigins: mobileNotificationOrigins,
    // Stable wrapper closure over the mutable _mobileRemoteSessionRevoker ref
    // (set later by startRemoteServer) — same forward-reference trick as
    // mobileRuntimeAdapter's _rt calls above.
    revokeRemoteSessions: (deviceId: string, reason?: string) => {
      for (const revoke of shared._mobileRemoteSessionRevokers) revoke(deviceId, reason);
      // The relay is a second place a revoked device may still have a live session: the relay's own
      // loopback origin, and the relay's record of the device. Both end here.
      if (!reason || reason === "revoked") shared.mobileRelayManager?.revokeDevice(deviceId);
    },
    // The derived relay keys and the connector's open e2e streams for this device end with its
    // revocation, rather than at the keys' TTL.
    revokeRelayE2eSession: (deviceId: string) => {
      mobileRelayE2eSessionStore.delete(deviceId);
      shared.mobileRelayManager?.endDeviceStreams(deviceId);
    },
    endRemoteUiStreams: (deviceId: string, reason?: RelayReason) => {
      mobileRelayE2eSessionStore.delete(deviceId);
      shared.mobileRelayManager?.endRemoteUiStreams(deviceId, reason);
    },
  });
  const systemPayloadSource = createCachedMobileSystemPayloadSource({
    getPayload: () => getPayload() as Record<string, unknown>,
    subscribe: (listener: (payload: Record<string, unknown>) => void) => {
      const update = (payload: unknown) => listener(payload as Record<string, unknown>);
      shared.events.on("state:updated", update);
      return () => shared.events.off("state:updated", update);
    },
  });
  const mobileSystemChannel = createMobileSystemChannel({
    resolveDevice: (deviceId) => mobileManager.getSystemChannelDevice(deviceId),
    source: {
      getRows(profileId) {
        const payload = systemPayloadSource.getPayload();
        const appState = payload.appState as
          { profiles?: Array<{ id?: string }>; workspaces?: WorkspaceState[] } | undefined;
        if (!appState?.profiles?.some((profile) => profile.id === profileId)) return null;
        const workspaces = (appState.workspaces ?? []).filter(
          (workspace) => workspace.kind !== "group" && (workspace.profileId || "default") === profileId,
        );
        // The system catalog treats reviewProvider as an optional display string. Older phones still
        // render the row and omit the review label for values they do not recognize.
        return projectMobileWorkspaces(workspaces, payload as Parameters<typeof projectMobileWorkspaces>[1], {
          supportsGitLabProvider: true,
        });
      },
      subscribe: (listener) => systemPayloadSource.subscribe(listener),
    },
  });

  return {
    mobileManager,
    mobileTransportDeps,
    mobileTransport,
    mobileSystemChannel,
  };
}
