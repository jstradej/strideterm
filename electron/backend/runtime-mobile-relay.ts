import { createMobileRelayManager, type MobileRelayStatus } from "./mobile/mobile-relay-manager.js";
import {
  isDeviceUsable as isMobileDeviceUsable,
  deviceHasCapability as mobileDeviceHasCapability,
  deviceAllowsProfile as mobileDeviceAllowsProfile,
} from "./mobile/mobile-device-store.js";
import type { LiveMobileSession, createRuntimeMobileIdentity } from "./runtime-mobile-identity.js";
import { withPairingEntitlementCatchUp } from "./mobile/pairing-entitlement-catch-up.js";
import type { PairingRejectionReason } from "./mobile/mobile-manager.js";
import type { MobileDeviceRecord } from "./mobile/mobile-schemas.js";
import type { AppState } from "../shared/types/state.js";
import type { createRuntimeInstallationClient } from "./runtime-installation-client.js";
import type { createRuntimeMobileManager } from "./runtime-mobile-manager.js";
import type { createRuntimeAccount } from "./runtime-account.js";
import type { X25519KeyPair } from "./mobile/mobile-crypto.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRelayE2eSessionStore } from "./mobile/mobile-relay-e2e-session-store.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeMobileRelayCtx {
  shared: RuntimeSharedState;
  dependencies: RuntimeDependencies;
  credentialStore: Untyped;
  mobileTransport: ReturnType<typeof createRuntimeMobileManager>["mobileTransport"];
  declaredEnvironment: ReturnType<typeof createRuntimeInstallationClient>["declaredEnvironment"];
  readInstallationBinding: ReturnType<typeof createRuntimeInstallationClient>["readInstallationBinding"];
  getState: () => AppState;
  mobileSecureStorageAvailable: () => boolean;
  mobileDeviceStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileDeviceStore"];
  mobileRelayE2eSessionStore: ReturnType<typeof createRelayE2eSessionStore>;
  mobileSystemChannel: ReturnType<typeof createRuntimeMobileManager>["mobileSystemChannel"];
  mobileManager: ReturnType<typeof createRuntimeMobileManager>["mobileManager"];
  ensureOnlineServicesReady: ReturnType<typeof createRuntimeAccount>["ensureOnlineServicesReady"];
  mobileAuditLogStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileAuditLogStore"];
  setLiveMobileSessions: ReturnType<typeof createRuntimeMobileIdentity>["setLiveMobileSessions"];
  mobileOwnKeyPair: X25519KeyPair;
  mobileWebSessionTicketStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileWebSessionTicketStore"];
  RELAY_OFF: MobileRelayStatus;
  accountManager: ReturnType<typeof createRuntimeAccount>["accountManager"];
  broadcastState: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE: string;
  registrationOnboarding: ReturnType<typeof createRuntimeInstallationClient>["registrationOnboarding"];
  store: Untyped;
}

export function createRuntimeMobileRelay(ctx: RuntimeMobileRelayCtx) {
  const {
    shared,
    dependencies,
    credentialStore,
    mobileTransport,
    declaredEnvironment,
    readInstallationBinding,
    getState,
    mobileSecureStorageAvailable,
    mobileDeviceStore,
    mobileRelayE2eSessionStore,
    mobileSystemChannel,
    mobileManager,
    ensureOnlineServicesReady,
    mobileAuditLogStore,
    setLiveMobileSessions,
    mobileOwnKeyPair,
    mobileWebSessionTicketStore,
    RELAY_OFF,
    accountManager,
    broadcastState,
    getPayload,
    MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE,
    registrationOnboarding,
    store,
  } = ctx;
  // The managed relay (relay plan §10). Built once, like MobileManager and for the same reason: one
  // per installation, whatever the window count. Absent when this build wired no origin starter,
  // which is what makes "no relay" the default rather than a setting that could be missed.
  shared.mobileRelayManager = dependencies.startRelayOrigin
    ? createMobileRelayManager({
        installationId: shared.mobileDeviceId,
        credentialStore,
        transport: mobileTransport,
        startOrigin: dependencies.startRelayOrigin,
        // A grant's origin is the issuer's answer; it must match the EFFECTIVE configuration (the
        // signed bootstrap's `relayOrigin` once one is adopted, hence the live read of the `let`)
        // and pass the same endpoint rules as the bootstrap payload for the declared environment.
        expectedRelayOrigin: () => shared.mobileFirebase.config?.relayOrigin,
        environment: declaredEnvironment,
        // Both flags: a relay without the mobile integration has no control plane to ask for a
        // grant, and a relay the user did not switch on must not exist at all.
        isEnabled: () =>
          !shared.mobileIdentityTransition &&
          readInstallationBinding() !== "none" &&
          getState().settings.integrations.mobile.enabled &&
          getState().settings.integrations.mobile.relay.enabled &&
          !getState().settings.remoteAccess.paused &&
          mobileSecureStorageAvailable(),
        // The relay's revocation sync reads the PERSISTENT device list, not anything the relay
        // accumulated while it happened to be running (plan §3.3). This closure is that wiring: the
        // same atomically-written state file the rest of the mobile integration reads, so a revoke
        // performed by the phone or by the cloud while this desktop was shut down is replayed to the
        // relay before the first viewer request after the next start is answered.
        listRevocations: () =>
          mobileDeviceStore
            .listDevices()
            .filter((device) => device.revoked && device.pairId === shared.mobileDeviceId)
            .map((device) => ({ deviceId: device.deviceId, revokedAt: device.revokedAt })),
        e2eSessionStore: mobileRelayE2eSessionStore,
        systemChannel: mobileSystemChannel,
      })
    : null;
  async function reconfigureMobile(state = getState()) {
    const generation = ++shared.mobileReconfigureGeneration;
    await mobileManager.stop();
    if (generation !== shared.mobileReconfigureGeneration) return;
    const wantsMobile =
      !shared.mobileIdentityTransition &&
      readInstallationBinding() !== "none" &&
      state.settings.integrations.mobile.enabled &&
      !state.settings.remoteAccess.paused &&
      mobileSecureStorageAvailable();
    const ready = wantsMobile ? await ensureOnlineServicesReady({ purpose: "refresh" }) : false;
    if (generation !== shared.mobileReconfigureGeneration) return;
    const current = getState().settings;
    if (shared.mobileIdentityTransition || readInstallationBinding() === "none") {
      await shared.mobileRelayManager?.stop();
      return;
    }
    if (!current.integrations.mobile.enabled || current.remoteAccess.paused) {
      return shared.mobileRelayManager?.reconfigure().catch(() => undefined);
    }
    if (wantsMobile && ready) {
      mobileManager.start();
      shared.replayRecentReviewStartOutcomes?.();
    }
    // AFTER the manager, not before: the relay's first act is to ask the control plane for a
    // connector grant, and the transport carrying that call is the one `start()` connects. The
    // manager retries on its own if the sign-in has not landed yet, but starting it into a
    // guaranteed failure would burn the first attempt every time. It reads the flags itself rather
    // than being told, so it and this function cannot disagree about whether a relay is wanted.
    if (wantsMobile && !ready) return;
    return shared.mobileRelayManager?.reconfigure().catch(() => undefined);
  }

  function subscribe(): void {
    // Forward MobileManager's status/pairing events onto the runtime event bus
    // so Electron IPC can pick them up via runtime.on("mobile:*", …) — same
    // generic forwarding as the SSH events loop above. Status/pairing-progress
    // ONLY (plan §10.3 "neposílat přes ně secret") — MobileManager's own emit()
    // call sites are what enforce that, not this loop.
    for (const channel of ["mobile:status", "mobile:pairing-progress", "mobile:device-revoked"]) {
      mobileManager.on(channel, (payload: unknown) => shared.events.emit(channel, payload));
    }
  }

  return {
    reconfigureMobile,
    subscribe,
    api: {
      /**
       * Called by startRemoteServer once its session registry exists, so
       * MobileManager.revokeDevice() can close a revoked device's active
       * remote HTTP/WS session(s) (plan §9.2/§10.6) without remote-server.ts
       * and mobile-manager.ts referencing each other directly.
       */
      /**
       * Whether a mobile session's device may still hold it — asked per request by remote-server.ts.
       *
       * Three conditions, all read from the persistent device store rather than from anything the
       * session remembers: the device is still usable (active and not revoked), it still holds
       * `remote.webSession`, and the profile the session is bound to is still on its allowlist. The
       * first is also covered by the revoke path closing sessions immediately; the other two are not
       * revokes, so nothing pushes them and the only way they take effect is by being asked
       * (production hardening §5 "Session" 2/4).
       */
      isMobileSessionStillAuthorized(deviceId: string, profileId: string): boolean {
        const device = mobileDeviceStore.getDevice(deviceId);
        if (!isMobileDeviceUsable(device)) return false;
        if (getState().settings.remoteAccess.paused || device.remoteUiPaused) return false;
        if (!mobileDeviceHasCapability(device, "remote.webSession")) return false;
        return mobileDeviceAllowsProfile(device, profileId);
      },
      isMobileSessionPaused(deviceId: string): boolean {
        return (
          getState().settings.remoteAccess.paused || mobileDeviceStore.getDevice(deviceId)?.remoteUiPaused === true
        );
      },
      /**
       * Records what a mobile session did once it exists (`session.*` rows) — called by remote-server.ts,
       * which decides what is worth a row. Metadata only; the store has no column for content.
       */
      recordMobileSessionAudit(entry: {
        deviceId: string;
        pairId: string;
        action: string;
        status: "success" | "failure";
        detail?: string;
      }): void {
        mobileAuditLogStore.logEntry({ ...entry, actor: "device" });
      },
      /**
       * The live mobile sessions changed (remote-server.ts pushes the whole current list). Drives the
       * desktop's "a phone is connected" indicator and its one Notification Center entry per start.
       */
      onMobileSessionsChanged(sessions: ReadonlyArray<LiveMobileSession>, source = "direct"): void {
        setLiveMobileSessions(source, sessions);
      },
      getMobileAttachmentContext(deviceId: string) {
        const device = mobileDeviceStore.getDevice(deviceId);
        return {
          desktopDeviceId: shared.mobileDeviceId,
          privateKey: mobileOwnKeyPair.privateKey,
          device: device ?? null,
        };
      },
      addMobileRemoteSessionRevoker(fn: (deviceId: string, reason?: string) => void): () => void {
        shared._mobileRemoteSessionRevokers.add(fn);
        return () => shared._mobileRemoteSessionRevokers.delete(fn);
      },
      /**
       * Single-use WebView session ticket exchange (plan §9.2): called by
       * remote-server.ts's unauthenticated bootstrap route. Delegates to the
       * SAME store instance mobile-command-dispatch.ts issues tickets from —
       * see mobileWebSessionTicketStore above. Returns null on any failure
       * (unknown/expired ticket, wrong secret) without distinguishing why.
       */
      consumeMobileWebSessionTicket(
        ticketId: string,
        secret: string,
        context: { transport: "relay" | "legacy"; origins: readonly string[] },
      ) {
        // The context comes from the SERVER, not from the request: whichever remote-server instance is
        // asking knows which kind it is and which origins it answers on, and a ticket is redeemable only
        // at the one it was minted for (production hardening §5 "Ticket" 2-4).
        return mobileWebSessionTicketStore.consumeTicket(ticketId, secret, context);
      },
      /**
       * Managed-relay diagnostics: state, counters and the origin — never a grant, a cookie or a
       * payload.
       *
       * Read by the Settings UI and by the local MVP harness. Same shape whether a relay exists or
       * not, so a caller never has to know which kind of build it is talking to.
       */
      getMobileRelayStatus() {
        return {
          ...(shared.mobileRelayManager?.status() ?? RELAY_OFF),
          stats: {
            ...(shared.mobileRelayManager?.stats() ?? {}),
            systemChannel: mobileSystemChannel.stats(),
          },
          connectedDevices: shared.mobileConnectedDevices,
        };
      },
      // --- Mobile integration handlers (plan §10.5) ---
      // Desktop-only IPC surface — remote-server.ts's sanitizeSettingsFromRemote/
      // sanitizeIntegrationsMobileFromRemote already block `settings.integrations.
      // mobile` writes from remote HTTP clients, and none of these methods are
      // routed through remote-server.ts at all. Mutating methods mirror the
      // Telegram handlers above: broadcastState() + return getPayload() so the
      // renderer picks up the fresh device list from
      // settings.integrations.mobile.devices without a separate round trip.

      /** Creates a pairing invitation (QR payload) — plan §5.2. Returned directly (not via getPayload): the invitation/secret is ephemeral and never persisted to state.json. */
      async createMobilePairingInvitation(options: { profileAllowlist: string[]; capabilities: string[] }) {
        // Right after a trial starts the overview already says "trial" while the installation token
        // still carries the old claims; see `pairing-entitlement-catch-up.ts`.
        return withPairingEntitlementCatchUp(() => mobileManager.createInvitation(options), {
          ledgerState: () => accountManager.state().entitlement?.state,
          refreshToken: async () => shared.installationRestClient?.refreshSession(),
          onRetry: (attempt) => {
            log.info("pairing refused for entitlement while the account is entitled; retrying with a fresh token", {
              attempt,
            });
          },
        });
      },
      async cancelMobilePairingInvitation() {
        await mobileManager.cancelInvitation();
      },
      listMobileDevices() {
        return mobileManager.listDevices();
      },
      async renameMobileDevice(deviceId: string, label: string) {
        await mobileManager.renameDevice(deviceId, label);
        broadcastState();
        return getPayload();
      },
      async revokeMobileDevice(deviceId: string) {
        await mobileManager.revokeDevice(deviceId);
        broadcastState();
        return getPayload();
      },
      /**
       * Removes a REVOKED device from the local list. Housekeeping, not a security action.
       *
       * Returns the outcome alongside the payload, like `approveMobileDevice` does and unlike
       * `revokeMobileDevice`: this one can legitimately refuse (an active device, or one whose cloud
       * revocation is still owed), and the dialog has to be able to say which.
       */
      async forgetMobileDevice(deviceId: string) {
        const outcome = await mobileManager.removeRevokedDevice(deviceId);
        broadcastState();
        return { ...outcome, payload: getPayload() };
      },
      /**
       * The human typed the code the phone shows (review 3 §P0.1, §3.6); the manager compares it with its
       * own derivation and refuses a mismatch.
       *
       * Returns the outcome AND the fresh payload, because both matter to the caller: the dialog has to
       * know whether the activation actually landed (the cloud can refuse, or be unreachable, and the
       * device then stays inert in `userApproved`), and the device list has to re-render.
       */
      async approveMobileDevice(deviceId: string, sas: string) {
        const outcome = await mobileManager.approveDevice(deviceId, sas);
        broadcastState();
        return { ...outcome, payload: getPayload() };
      },
      /** The human said the codes do not match, or dismissed the dialog. Runs the full revocation. */
      async rejectMobileDevice(deviceId: string, reason: PairingRejectionReason) {
        await mobileManager.rejectDevice(deviceId, reason);
        broadcastState();
        return getPayload();
      },
      /**
       * Devices waiting for that decision, each with whether a pairing code could be derived (`sasReady`).
       *
       * Recomputed rather than remembered: the code is never persisted (it is derived from both public
       * keys, both device ids, the pair and the invitation), so a desktop that restarted mid-approval can
       * still check a typed value — which is what makes review 3 §P0.1's restart case recoverable instead
       * of a pairing nobody can finish or reject. The string itself is not returned (review 3 §3.6): the
       * user types it from the phone, and a renderer that never holds it cannot display it.
       */
      listMobileDevicesAwaitingApproval() {
        return mobileManager.listDevicesAwaitingApproval().map((device: MobileDeviceRecord) => ({
          deviceId: device.deviceId,
          label: device.label,
          fingerprint: device.fingerprint,
          state: device.state,
          sasReady: mobileManager.sasForPendingDevice(device.deviceId) !== null,
        }));
      },
      async updateMobileDeviceAllowlist(
        deviceId: string,
        update: {
          capabilities?: string[];
          profileAllowlist?: string[];
          excludedProfileIds?: string[];
        },
      ) {
        await mobileManager.updateDeviceAllowlist(deviceId, update);
        broadcastState();
        return getPayload();
      },
      async setMobileDeviceRemoteUiPaused(deviceId: string, paused: boolean) {
        await mobileManager.setRemoteUiPaused(deviceId, paused);
        broadcastState();
        return getPayload();
      },
      /** Toggles the whole mobile feature — mirrors reconfigureMobile()'s existing settings:update reactivity, exposed as its own dedicated action (plan §10.5) rather than requiring a full settings payload. */
      async setMobileEnabled(enabled: boolean) {
        if (enabled && !mobileSecureStorageAvailable()) {
          throw new Error(MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE);
        }
        if (readInstallationBinding() === "bound") await registrationOnboarding.explicitlyConfigured();
        await store.mutate("mobile:enabled", (draft: AppState) => {
          draft.settings.integrations.mobile.enabled = enabled;
        });
        await reconfigureMobile(getState());
        broadcastState();
        return getPayload();
      },
      /**
       * Turns the managed relay on or off — the second, independent decision (relay plan §10).
       *
       * Its own action rather than a `settings:update`, for the same reason `setMobileEnabled` is: the
       * flag has a RUNTIME consequence (a connector, an outbound socket and a loopback origin start or
       * stop) that a generic settings write would leave to whoever remembered to call
       * `reconfigureMobile`. It goes through that same reconfigure, so the relay is running exactly
       * when both flags say it should be.
       *
       * Until this existed the flag was reachable only by hand-editing state.json, while
       * `docs/RELAY-MVP.md` §3 told the user to "turn the managed relay on in Settings → Mobile" — a
       * feature with no way in (dev-environment finding 6).
       */
      async setMobileRelayEnabled(enabled: boolean) {
        if (readInstallationBinding() === "bound") await registrationOnboarding.explicitlyConfigured();
        await store.mutate("mobile:relay:enabled", (draft: AppState) => {
          draft.settings.integrations.mobile.relay.enabled = enabled;
        });
        await reconfigureMobile(getState());
        broadcastState();
        return getPayload();
      },
      /**
       * The relay's end-to-end requirement (`relay.requireE2e`): whether a phone that does not offer
       * end-to-end encryption may still get a relay session. Desktop-only (ipc.ts registers it;
       * remote-server.ts does not). Read at ticket-mint time by `remote.webSession.issue`, so there is
       * nothing to reconfigure — the next ticket sees it.
       */
      async setMobileRelayRequireE2e(requireE2e: boolean) {
        await store.mutate("mobile:relay:require-e2e", (draft: AppState) => {
          draft.settings.integrations.mobile.relay.requireE2e = requireE2e;
        });
        broadcastState();
        return getPayload();
      },
      /** Status snapshot + best-effort reconnect attempt (plan §10.5 "refresh connection health"). Not wrapped in getPayload(): connection health/quota are runtime-only, never persisted. */
      async refreshMobileConnectionHealth() {
        const health = await mobileManager.refreshConnectionHealth();
        return { health, quota: mobileManager.getQuotaSnapshot() };
      },
      /** Same outbox path a real push uses, visibly flagged as a test, counted against the same quota (plan §10.5). */
      async sendMobileTestPush(deviceId: string) {
        if (getState().settings.remoteAccess.paused) return { ok: false, reason: "temporarily-paused" };
        return mobileManager.sendTestPush(deviceId);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      queryMobileAuditLog(filters: any = {}) {
        return mobileManager.queryAuditLog(filters);
      },
      /** Test hook: the internal Mobile manager (for spying on event routing). */
      _mobileManagerForTest() {
        return mobileManager;
      },
      /**
       * Test hook: the shared transport-neutral notification event source
       * (plan §10.1) — lets a test attach an additional listener to prove
       * adding a second (Mobile) subscriber doesn't duplicate/alter what
       * Telegram's own forwardAlert() receives.
       */
      _externalNotificationEventsForTest() {
        return shared.externalNotificationEvents;
      },
    },
  };
}
