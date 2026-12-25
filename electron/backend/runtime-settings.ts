import type { TabTemplate, AppState } from "../shared/types/state.js";
import { rebaseTabTemplates } from "../shared/tab-templates.js";
import { REVIEW_SETTINGS_KEYS } from "../shared/review-providers.js";
import { clone } from "./runtime-utils.js";
import { setLogLevel, getLogger } from "./logger.js";
import { createAccessToken } from "./default-state.js";
import { REMOTE_ACCESS_TOKEN_REF } from "./shared/connection-secret.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimePermissions } from "./runtime-permissions.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { createRelayE2eSessionStore } from "./mobile/mobile-relay-e2e-session-store.js";
import type { createRemoteBrowserTicketStore } from "./remote-browser-ticket-store.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeSettingsLate {
  readonly mobileSecureStorageAvailable: () => boolean;
  readonly MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE: string;
  readonly sessionSignals: Untyped;
  readonly mobileDeviceStore: Untyped;
  readonly mobileRelayE2eSessionStore: ReturnType<typeof createRelayE2eSessionStore>;
  readonly remoteBrowserTicketStore: ReturnType<typeof createRemoteBrowserTicketStore>;
  readonly operations: ReturnType<typeof createOperationRegistry>;
}

export interface RuntimeSettingsCtx {
  late: RuntimeSettingsLate;
  getState: () => AppState;
  store: Untyped;
  clearProgramStatus: (signal: Untyped) => void;
  discardPermissionOffers: ReturnType<typeof createRuntimePermissions>["discardPermissionOffers"];
  tunnel: Untyped;
  shared: RuntimeSharedState;
  ensureRemoteOriginReady: (remoteConfig: { host?: string; port?: number; networkAccess?: boolean }) => Promise<string>;
  startAgentNotifyServer: () => Promise<void>;
  stopAgentNotifyServer: () => Promise<void>;
  reconfigureTelegram: (state?: AppState) => void;
  reconfigureMobile: (state?: AppState) => Promise<void>;
  docker: Untyped;
  broadcastState: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  credentialStore: Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
}

export function createRuntimeSettings(ctx: RuntimeSettingsCtx) {
  const {
    late,
    getState,
    store,
    clearProgramStatus,
    discardPermissionOffers,
    tunnel,
    shared,
    ensureRemoteOriginReady,
    startAgentNotifyServer,
    stopAgentNotifyServer,
    reconfigureTelegram,
    reconfigureMobile,
    docker,
    broadcastState,
    getPayload,
    credentialStore,
    getWindowProfileId,
  } = ctx;

  return {
    api: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async updateSettings(settings: any) {
        // The settings write is another way to switch Mobile on, and it must not be a way round the
        // secure-storage requirement that `setMobileEnabled` enforces.
        if (
          settings?.integrations?.mobile?.enabled === true &&
          getState().settings.integrations.mobile.enabled !== true &&
          !late.mobileSecureStorageAvailable()
        ) {
          throw new Error(late.MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE);
        }
        const settingsToSave = { ...settings };
        // The template base is a delta hint for autosaving settings clients, not
        // persisted settings data. Clients that only send tabTemplates retain
        // the historical full-replacement contract.
        delete settingsToSave.tabTemplatesBase;
        const tabTemplatesBaseIsValid =
          Array.isArray(settings.tabTemplatesBase) &&
          settings.tabTemplatesBase.every(
            (template: unknown) =>
              Boolean(template) && typeof template === "object" && typeof (template as TabTemplate).id === "string",
          );
        // Usage checking and history recording change only through `updateAgentUsageSettings`, so a client holding
        // a stale settings object cannot switch a user's opt-out back.
        delete settingsToSave.agentUsage;
        if (settingsToSave.git?.ui) {
          settingsToSave.git = { ...settingsToSave.git, ui: { ...settingsToSave.git.ui } };
          delete settingsToSave.git.ui.newView;
        }
        // Jira settings (connections, secret refs, polling) have their own channels and are never saved here.
        // Registry connections (and their stored secrets) likewise change only through their own desktop channels.
        const {
          jira: _ignoredJiraSettings,
          registry: _ignoredRegistrySettings,
          // Paired desktops' public keys and addresses are what the peer managers trust; own methods only.
          peers: _ignoredPeerSettings,
          ...integrationsToSave
        } = settings.integrations || {};
        const previousConfig = getState().settings.remoteAccess;
        let autoApproveDisarmed = false;
        await store.mutate((draft: AppState) => {
          if (Array.isArray(settings.tabTemplates)) {
            draft.tabTemplates = tabTemplatesBaseIsValid
              ? rebaseTabTemplates(draft.tabTemplates, settings.tabTemplatesBase, settings.tabTemplates)
              : settings.tabTemplates;
          }
          // A remote save has its review-provider `connections` stripped (they decide where a stored token is sent);
          // the rest of that provider's settings must not reset them, so merge one level deeper in that case.
          const mergedProviderSettings: Record<string, unknown> = {};
          for (const key of REVIEW_SETTINGS_KEYS) {
            const incoming = integrationsToSave[key];
            if (incoming && typeof incoming === "object" && !("connections" in incoming)) {
              mergedProviderSettings[key] = { ...draft.settings.integrations[key], ...incoming };
            }
          }
          draft.settings = {
            ...draft.settings,
            ...settingsToSave,
            remoteAccess: {
              ...draft.settings.remoteAccess,
              ...(settings.remoteAccess || {}),
            },
            // Per key: a remote save has its blocked integrations (mobile, jira) stripped, and a shallow
            // replace of the subtree would reset them, and every integration it did not mention, to defaults.
            integrations: {
              ...draft.settings.integrations,
              ...integrationsToSave,
              ...mergedProviderSettings,
            },
            notifications: {
              ...draft.settings.notifications,
              ...(settings.notifications || {}),
            },
            git: {
              ...draft.settings.git,
              ...(settingsToSave.git || {}),
              ui: {
                ...(draft.settings.git?.ui || {}),
                ...(settingsToSave.git?.ui || {}),
              },
            },
            ssh: {
              ...draft.settings.ssh,
              ...(settings.ssh || {}),
              storagePolicyMigrationNotice: settings.ssh ? false : draft.settings.ssh.storagePolicyMigrationNotice,
            },
            externalPathOpener: {
              ...draft.settings.externalPathOpener,
              ...(settings.externalPathOpener || {}),
            },
          };
          // Keep tabTemplates out of the settings object
          delete (draft.settings as any).tabTemplates; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: immer draft index signature

          // Auto-approve is armed by a deliberate act AT THE DESKTOP, and it is
          // only meaningful while the agent hook is running. Turning the hook
          // off must therefore disarm it rather than leave a `true` parked in
          // the state file: a remote client is allowed to switch `agentHook`
          // back on, and a parked `true` would make that switch silently
          // re-enable the bypass — an approval the user never gave from this
          // machine. Disarming here means re-arming always costs another
          // desktop-side tick of the box.
          const nextNotifications = draft.settings.notifications;
          if (nextNotifications && nextNotifications.agentHook === false && nextNotifications.autoApprovePermissions) {
            nextNotifications.autoApprovePermissions = false;
            autoApproveDisarmed = true;
          }
        });
        if (getState().settings.notifications.programStatus === false) {
          for (const signal of late.sessionSignals.values()) clearProgramStatus(signal);
        }
        if (autoApproveDisarmed) {
          log.info("auto-approve disarmed: the agent hook it depends on was turned off");
        }
        // Unticking the box has to take effect on the requests already in
        // flight, not just the next ones: an offer made a second ago would
        // otherwise still be committed — and audited — after the user turned the
        // bypass off.
        if (getState().settings?.notifications?.autoApprovePermissions !== true) {
          discardPermissionOffers(() => true, "auto-approve-off");
        }

        const nextConfig = getState().settings.remoteAccess;
        tunnel.setBinaryPreference?.(nextConfig.cloudflaredPath || "");
        const remoteAccessChanged = JSON.stringify(previousConfig) !== JSON.stringify(nextConfig);
        const tunnelTargetChanged = previousConfig.port !== nextConfig.port || previousConfig.host !== nextConfig.host;
        if (previousConfig.paused && !nextConfig.paused) shared.autoTunnelBootstrapped = false;
        if (!previousConfig.paused && nextConfig.paused) {
          for (const device of late.mobileDeviceStore.listDevices()) {
            for (const revoke of shared._mobileRemoteSessionRevokers) revoke(device.deviceId, "temporarily-paused");
            late.mobileRelayE2eSessionStore.delete(device.deviceId);
            shared.mobileRelayManager?.endRemoteUiStreams(device.deviceId, "unauthorized");
          }
        }
        if (remoteAccessChanged) {
          shared.events.emit("remote:config-changed", clone(nextConfig));
        }
        if (!nextConfig.enabled || nextConfig.paused) {
          await tunnel.stop({ preserveAvailability: true, quiet: true });
        } else if (["connected", "degraded"].includes(tunnel.getSnapshot().status) && tunnelTargetChanged) {
          await tunnel.startQuickTunnel(await ensureRemoteOriginReady(nextConfig));
        }
        if (
          previousConfig.cloudflaredPath !== nextConfig.cloudflaredPath &&
          tunnel.getSnapshot().status !== "connected"
        ) {
          await tunnel.refreshAvailability();
        }

        // Apply log level change at runtime
        const newLogLevel = getState().settings?.logLevel;
        if (newLogLevel) {
          setLogLevel(newLogLevel);
        }

        // Start/stop notify server based on agentHook setting
        const agentHookEnabled = getState().settings?.notifications?.agentHook !== false;
        if (agentHookEnabled && !shared.notifyServerHandle) {
          await startAgentNotifyServer();
        } else if (!agentHookEnabled && shared.notifyServerHandle) {
          await stopAgentNotifyServer();
        }

        // Reconfigure Telegram if integrations changed
        reconfigureTelegram(getState());
        await reconfigureMobile(getState());

        // Invalidate docker backend-detection cache on any settings change so that
        // future docker-related settings (or any proxy/env change affecting docker)
        // force a re-probe on the next docker refresh.
        docker.invalidateBackendDetectionCache();

        broadcastState();
        return { payload: getPayload(), remoteAccessChanged };
      },
      // Azure, GitHub, and Review Bridge handlers provided by providerHandlers (spread above)

      async regenerateRemoteToken() {
        // Credential store first: if it cannot take the new token, the old one stays valid in memory
        // and on disk instead of the two disagreeing across a restart.
        const token = createAccessToken();
        await credentialStore.setSecret(REMOTE_ACCESS_TOKEN_REF, token);
        late.remoteBrowserTicketStore.clear();
        await store.mutate((draft: AppState) => {
          draft.settings.remoteAccess.token = token;
        });

        shared.events.emit("remote:config-changed", clone(getState().settings.remoteAccess));
        broadcastState();
        return getPayload();
      },
      /**
       * Drop a finished operation that produced no workspace, freeing its idempotency key. Desktop-only
       * and explicit: a failed operation keeps its record until someone says it can go.
       */
      async discardOperation(operationId: unknown, windowId?: string): Promise<boolean> {
        const id = String(operationId || "");
        const record = late.operations.find(id);
        if (!record || record.kind.startsWith("github-actions-")) return false;
        const viewerProfileId = getWindowProfileId(windowId);
        if (viewerProfileId && viewerProfileId !== record.profileId) {
          throw new Error(`Cross-profile refused: the operation belongs to profile ${record.profileId}.`);
        }
        return late.operations.discard(id, record.profileId);
      },
    },
  };
}
