import { watch, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { getWorkspaceTabs } from "../app/selectors.js";
import { isContainerRunning } from "../app/helpers.js";
import type { useAutomationsStore } from "./automations.js";
import type { useSshFileTransfersStore } from "./ssh-file-transfers.js";
import type { hasPeerAttachmentCopy, usePeerAttachmentCopiesStore } from "./peer-attachment-copies.js";
import { maybeApplyMockFromUrl } from "./dev-mocks.js";
import { useRemoteDetailsStore } from "./remote-details.js";
import type { useNotificationStore } from "./notifications.js";
import type { createPeerWindowSession, PeerWindowSession } from "./peer-window.js";
import { windowBackend } from "../window-backend.js";
import type { StatePayload, RecoveryCandidate } from "../../electron/shared/types/state.js";
import type { RemotePanelSelectionDetail, Transport } from "../transport.js";
import type { AppSharedState } from "./app.js";
import type { createAppLayoutState } from "./app-layout-state.js";
import type { createAppActivation } from "./app-activation.js";
import type { createWorkspaceActions } from "./app-workspace-actions.js";
import type { createDialogActions } from "./app-dialog-actions.js";
import type { createApiActions } from "./app-api-actions.js";
import type { createReviewGitOperations } from "./review-git-operations.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

let remotePanelSelectionReceiver: ((event: Event) => void) | null = null;
let remotePanelSelectionWindowListenerBound = false;

export interface AppInitCtx {
  payload: ShallowRef<StatePayload | null>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  hiddenViewIds: Ref<Set<string>>;
  bootstrapError: Ref<string>;
  peerSession: ShallowRef<PeerWindowSession | null>;
  supportsPerformanceMetrics: Ref<boolean>;
  isRemoteTransport: Ref<boolean>;
  recoveryCandidates: Ref<RecoveryCandidate[]>;
  pendingWorkspaceActivationId: Ref<string>;
  pendingViewActivationId: Ref<string>;
  mobilePairingInvitation: Ref<unknown>;
  mobilePairingSas: Ref<{ deviceId: string; label: string; state: "awaiting-approval" } | null>;
  mobilePairingClaimInFlight: Ref<boolean>;
  myActiveWorkspaceId: ComputedRef<string>;
  myActiveProfileId: ComputedRef<string | null>;
  workspaceTabs: ReturnType<typeof createAppLayoutState>["workspaceTabs"];
  shared: AppSharedState;
  setApi: (api: Transport) => void;
  useNotificationStore: typeof useNotificationStore;
  useAutomationsStore: typeof useAutomationsStore;
  useSshFileTransfersStore: typeof useSshFileTransfersStore;
  hasPeerAttachmentCopy: typeof hasPeerAttachmentCopy;
  usePeerAttachmentCopiesStore: typeof usePeerAttachmentCopiesStore;
  createPeerWindowSession: typeof createPeerWindowSession;
  acceptCoreRevision: (next: unknown) => boolean;
  resolveHostedView: ReturnType<typeof createAppLayoutState>["resolveHostedView"];
  handleBroadcastPayload: (nextPayload: StatePayload) => void;
  activateView: ReturnType<typeof createAppActivation>["activateView"];
  setRemoteConnectionIssue: (message: string, hint?: string, reconnectAt?: unknown) => void;
  clearRemoteConnectionIssue: () => void;
  _cacheCurrentWorkspace: () => void;
  reconcileNotificationHistory: (sourcePayload: StatePayload | null) => void;
  getWindowWorkspaceIdFromPayload: (sourcePayload: StatePayload | null) => string;
  scopePayloadToWindow: (sourcePayload: StatePayload) => StatePayload;
  workspaceActions: ReturnType<typeof createWorkspaceActions>;
  dialogActions: ReturnType<typeof createDialogActions>;
  reviewGit: ReturnType<typeof createReviewGitOperations>;
  apiActions: ReturnType<typeof createApiActions>;
  setMobileConnectedDevices: (devices: unknown) => void;
  refreshMobileDevices: () => Promise<unknown>;
  refreshMobileRelayStatus: () => Promise<unknown>;
  refreshMobileConnectionHealth: () => Promise<unknown>;
}

export function createAppInit(ctx: AppInitCtx) {
  const {
    payload,
    activeViewId,
    activeSessionId,
    hiddenViewIds,
    bootstrapError,
    peerSession,
    supportsPerformanceMetrics,
    isRemoteTransport,
    recoveryCandidates,
    pendingWorkspaceActivationId,
    pendingViewActivationId,
    mobilePairingInvitation,
    mobilePairingSas,
    mobilePairingClaimInFlight,
    myActiveWorkspaceId,
    myActiveProfileId,
    workspaceTabs,
    shared,
    setApi,
    useNotificationStore,
    useAutomationsStore,
    useSshFileTransfersStore,
    hasPeerAttachmentCopy,
    usePeerAttachmentCopiesStore,
    createPeerWindowSession,
    acceptCoreRevision,
    resolveHostedView,
    handleBroadcastPayload,
    activateView,
    setRemoteConnectionIssue,
    clearRemoteConnectionIssue,
    _cacheCurrentWorkspace,
    reconcileNotificationHistory,
    getWindowWorkspaceIdFromPayload,
    scopePayloadToWindow,
    workspaceActions,
    dialogActions,
    reviewGit,
    apiActions,
    setMobileConnectedDevices,
    refreshMobileDevices,
    refreshMobileRelayStatus,
    refreshMobileConnectionHealth,
  } = ctx;

  let _notificationLifecycleBound = false;

  // --- Init ---
  function init(api: Transport): void {
    setApi(api);
    isRemoteTransport.value = !!api.isRemote;
    const backend = windowBackend.value;
    if (backend.kind === "peer") {
      peerSession.value = createPeerWindowSession({
        backend,
        api,
        payload,
        myActiveProfileId,
        activateProfile: (profileId) => apiActions.activateProfile(profileId),
        setIssue: setRemoteConnectionIssue,
        clearIssue: clearRemoteConnectionIssue,
      });
      peerSession.value.watchProfile();
    }
    supportsPerformanceMetrics.value = typeof (api as AnyApi).getPerformanceSnapshot === "function";
    // Wire the slim-core detail cache (remote-only; a no-op on desktop). Must
    // run before any pane mounts so interest declarations reach the transport.
    useRemoteDetailsStore().init(api);

    // The transport hands us either a full StatePayload (desktop / legacy) or a
    // slim RemoteStateV2 core; the store adapts both through its transport-aware
    // accessors, so this single boundary cast is where the two shapes converge.
    api.onStateUpdated((nextPayload) => handleBroadcastPayload(nextPayload as StatePayload));

    if (api.isRemote) {
      remotePanelSelectionReceiver = (event: Event) => {
        const detail = (event as CustomEvent<RemotePanelSelectionDetail>).detail;
        if (!detail?.profileId || !detail.workspaceId || !detail.panelId) return;
        detail.handled = true;
        const activationGeneration = ++shared.viewActivationGeneration;
        pendingViewActivationId.value = "";
        const isCurrent = () => activationGeneration === shared.viewActivationGeneration && !detail.signal?.aborted;

        void (async () => {
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          const viewId = `${detail.workspaceId}:${detail.panelId}`;
          await new Promise<void>((resolve, reject) => {
            let timeout = 0;
            let stop = () => {};
            const finish = (complete: () => void) => {
              window.clearTimeout(timeout);
              detail.signal?.removeEventListener("abort", onAbort);
              stop();
              complete();
            };
            const onAbort = () => finish(() => reject(new Error("Panel selection was superseded")));
            const inspectTarget = () => {
              if (!isCurrent()) {
                finish(() => reject(new Error("Panel selection was superseded")));
                return;
              }
              if (myActiveProfileId.value !== detail.profileId || myActiveWorkspaceId.value !== detail.workspaceId) {
                return;
              }
              const scopedWorkspaceId = ((payload.value as AnyApi)?.workspace?.workspace as AnyApi)?.id;
              if (scopedWorkspaceId !== detail.workspaceId) return;
              const shownViewId = resolveHostedView(viewId)?.hostViewId ?? viewId;
              if (!(workspaceTabs.value as AnyApi[]).some((tab: AnyApi) => tab.id === shownViewId)) {
                finish(() => reject(new Error(`Target panel is missing: ${detail.panelId}`)));
                return;
              }
              finish(resolve);
            };
            stop = watch(
              [myActiveProfileId, myActiveWorkspaceId, payload, workspaceTabs, activeViewId],
              inspectTarget,
              {
                flush: "post",
              },
            );
            detail.signal?.addEventListener("abort", onAbort, { once: true });
            timeout = window.setTimeout(
              () => finish(() => reject(new Error("Renderer panel selection state did not become ready"))),
              5_000,
            );
            inspectTarget();
          });
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          await activateView(viewId, {
            requireConfirmation: true,
            activationGeneration,
            signal: detail.signal,
          });
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          if (activeViewId.value !== (resolveHostedView(viewId)?.hostViewId ?? viewId)) {
            throw new Error(`Target panel was not selected: ${detail.panelId}`);
          }
          detail.resolve(payload.value);
        })().catch(detail.reject);
      };
      if (!remotePanelSelectionWindowListenerBound) {
        remotePanelSelectionWindowListenerBound = true;
        window.addEventListener("strideterm:remote-select-panel", (event: Event) =>
          remotePanelSelectionReceiver?.(event),
        );
      }
      window.dispatchEvent(new Event("strideterm:remote-panel-selection-ready"));
    }

    // Authoritative "a notification target disappeared" events. The transport's
    // listener API is renderer-lifetime and has no unsubscribe contract, so the
    // registration is guarded rather than torn down — a second init() must not
    // leave two handlers purging the same history twice.
    const notifications = useNotificationStore();
    shared._notifications = notifications;
    if (!_notificationLifecycleBound) {
      _notificationLifecycleBound = true;
      api.onNotificationTargetRemoved?.((event) => {
        if (event.target === "workspace") {
          notifications.removeByWorkspaceId(event.workspaceId);
        } else {
          notifications.removeByViewId(event.workspaceId, event.viewId);
        }
      });
      // Same guard: a second init() must not register these twice. The live
      // event covers a client that is connected when a closed-PR cleanup ends;
      // the payload's `lastRuns` covers one that was not (a locked phone, a
      // reload) and a window that switches to the run's profile later. Both
      // name the run by its runId, which is what makes it one entry.
      api.onAzureClosedPrCleanupFinished?.((event) => workspaceActions.reportAzureClosedPrCleanupFinished(event));
      // The provider-neutral channel (the only one a GitLab run uses). An Azure run arrives on both and is
      // deduped by its runId.
      api.onClosedPrCleanupFinished?.((event) => workspaceActions.reportAzureClosedPrCleanupFinished(event));
      // Same two paths for review Git operations: the live event, and the
      // payload's last runs for a client that was not connected when one ended.
      api.onReviewGitOperation?.((event) => reviewGit.reportOperation(event));
      watch(
        () => [(payload.value as AnyApi)?.reviewGit, myActiveProfileId.value],
        ([state]) => reviewGit.reconcilePayload(state),
        { immediate: true },
      );
      // SSH file transfers: the same two paths (live events, and the payload's runs for a client that missed them).
      const sshFileTransfers = useSshFileTransfersStore();
      sshFileTransfers.init(api, () => myActiveProfileId.value);
      watch(
        () => [(payload.value as AnyApi)?.sshFileTransfers, myActiveProfileId.value] as const,
        ([state, profile]) => {
          sshFileTransfers.setProfile(profile);
          sshFileTransfers.reconcile(state);
        },
        { immediate: true },
      );
      // Copies of a paired desktop's attachments: the same two paths (live event, and the payload for a missed one).
      // Only a desktop window has them: a remote client is handed none, and must not announce a copy it never started.
      if (hasPeerAttachmentCopy(api)) {
        const peerAttachmentCopies = usePeerAttachmentCopiesStore();
        peerAttachmentCopies.init(
          api,
          () => myActiveProfileId.value,
          (workspaceId) => {
            const profile = myActiveProfileId.value || "default";
            const workspace = ((payload.value as AnyApi)?.appState?.workspaces || []).find(
              (candidate: { id?: string; profileId?: string }) =>
                candidate.id === workspaceId && (candidate.profileId || "default") === profile,
            );
            return typeof workspace?.cwd === "string" ? workspace.cwd : "";
          },
        );
        watch(
          () => [(payload.value as AnyApi)?.peerAttachmentCopies, myActiveProfileId.value] as const,
          ([state, profile]) => {
            peerAttachmentCopies.setProfile(profile);
            peerAttachmentCopies.reconcile(state);
          },
          { immediate: true },
        );
      }
      watch(
        () => [(payload.value as AnyApi)?.azureClosedPrCleanup?.lastRuns, myActiveProfileId.value],
        ([runs]) => workspaceActions.reportAzureClosedPrCleanupRuns(runs),
        { immediate: true },
      );
      api.onOperationFinished?.((event) => workspaceActions.reportOperationFinished(event));
      const automations = useAutomationsStore();
      api.onAutomationRunFinished?.((event) => {
        automations.acceptRun(event);
        const summary = (payload.value as AnyApi)?.automations?.byWorkspaceId?.[event.workspaceId]?.lastRun;
        const fromManualRequest = automations.consumeManualRequest(event.runId);
        const fromRunSummary = summary?.runId === event.runId && summary?.trigger?.type === "manual";
        workspaceActions.reportAutomationRun(event, { userRequested: fromManualRequest || fromRunSummary });
      });
      watch(
        () => [(payload.value as AnyApi)?.automations?.recentRuns, myActiveProfileId.value],
        ([runs]) => {
          automations.reconcileRuns(runs);
          workspaceActions.reportAutomationRuns(runs);
        },
        { immediate: true },
      );
      watch(
        () => [(payload.value as AnyApi)?.automations?.recentAgentChanges, myActiveProfileId.value],
        ([changes]) => workspaceActions.reportAutomationAgentChanges(changes, { late: true }),
        { immediate: true },
      );
      watch(
        () => [(payload.value as AnyApi)?.operations?.lastResults, myActiveProfileId.value],
        ([results]) => workspaceActions.reportOperationRuns(results),
        { immediate: true },
      );
    }

    api.onConnectionState?.((connection) => {
      if ((connection as AnyApi)?.connected) {
        if (peerSession.value) peerSession.value.onConnectionState(connection);
        else clearRemoteConnectionIssue();
        return;
      }
      // Connection dropped → forget the revision baseline. The server's
      // coreRevision counter resets to 0 on restart, so the post-reconnect
      // bootstrap/stream can carry a LOWER revision than what we last applied;
      // without this reset the gate would wrongly drop every fresh snapshot and
      // wedge the client on stale state. A fresh connection starts a new baseline.
      shared.lastAppliedCoreRevision = -1;
      if (peerSession.value) {
        peerSession.value.onConnectionState(connection);
        return;
      }
      if ((connection as AnyApi)?.message)
        setRemoteConnectionIssue(
          (connection as AnyApi).message,
          (connection as AnyApi).hint,
          (connection as AnyApi).reconnectAt,
        );
    });
    // A request the server refused while the connection is fine: same banner, same hint, but none of
    // the disconnect handling above — the revision baseline and the socket are still good.
    //
    // Inside the native app that banner is not rendered (WorkspaceHero hides it: the app has its own
    // connection status), so a refused action whose caller shows no toast of its own would end in
    // silence. There the refusal is a short toast instead — not the dock, which a caller's own error
    // toast already feeds, and once per message per window so a background route that keeps being
    // refused cannot flood the screen. The desktop logs every refused request in strideterm.log
    // (remote-server.ts, `remote API request failed`); this page cannot write there itself.
    const REFUSAL_TOAST_WINDOW_MS = 10_000;
    const refusalToastAt = new Map<string, number>();
    api.onRequestIssue?.((issue) => {
      if (!issue.message) return;
      setRemoteConnectionIssue(issue.message, issue.hint);
      if (typeof (window as AnyApi).StridetermHost?.postMessage !== "function") return;
      const now = Date.now();
      if (now - (refusalToastAt.get(issue.message) ?? -Infinity) < REFUSAL_TOAST_WINDOW_MS) return;
      refusalToastAt.set(issue.message, now);
      useNotificationStore().pushEphemeralToast({
        title: issue.message,
        body: issue.hint,
        kind: "error",
        durationMs: 6_000,
      });
    });

    // Mobile (plan §10.5/§10.3 "mobile:* runtime events pouze pro renderer
    // status/pairing UI"). Absent entirely on the remote transport (Electron-
    // only), hence the optional chaining.
    api.onMobilePairingProgress?.((progress) => {
      const claim = progress as AnyApi;
      // `claimed` IS NOT AN OUTCOME — it is "a phone scanned it and the desktop is working on it",
      // and it arrives BEFORE the key proof is verified and the record written. The QR must stay up
      // for it: the renderer covers it with a spinner, and clearing the invitation here would leave
      // an empty box to cover. Every other status does consume the invitation.
      if (claim?.status === "claimed") {
        mobilePairingClaimInFlight.value = true;
        return;
      }
      mobilePairingInvitation.value = null;
      mobilePairingClaimInFlight.value = false;
      if (claim?.status === "awaiting-approval") {
        // The short authentication string the backend never saw. MobileManager derives it from
        // both public keys, both device ids, the pair and the invitation; the phone derives the
        // same value from the same transcript and shows it (review 2 §P0.4). The renderer is NOT
        // handed it (review 3 §3.6): the user types what the phone shows and the backend compares,
        // so a code displayed beside an approve button cannot turn the comparison into a click.
        // `sasReady` is false when either key was unusable: there is then nothing to type a code
        // against, and the prompt is not raised.
        //
        // The status changed from `claimed` to `awaiting-approval` because what happens next changed
        // (review 3 §P0.1). A claim used to BE the pairing, and this code was advisory. Now the device
        // is inert until the user types the phone's code or chooses "Mismatch" in Remote Access → Mobile.
        mobilePairingSas.value =
          claim.sasReady === true ? { deviceId: claim.deviceId, label: claim.label, state: "awaiting-approval" } : null;
        // Picks up the newly-claimed device without waiting on a broadcast:
        // mobile-device-store.ts's mutateDevices (via the pairing claim path)
        // does not itself call broadcastState().
        void refreshMobileDevices();
      } else if (claim?.status === "active" || claim?.status === "rejected") {
        // The decision has been made — the prompt must go, or a user who approved would be asked again
        // and a user who rejected would still be looking at a code for a device that no longer exists.
        mobilePairingSas.value = null;
        void refreshMobileDevices();
      }
    });
    api.onMobileDeviceRevoked?.(() => {
      void refreshMobileDevices();
    });
    api.onMobileStatus?.((status) => {
      // The live "which phones are connected" list — a different signal from push-quota/health, so it
      // neither needs nor should trigger a connection-health round trip.
      if (Array.isArray((status as AnyApi)?.connectedDevices)) {
        setMobileConnectedDevices((status as AnyApi).connectedDevices);
        return;
      }
      void refreshMobileConnectionHealth();
      // Plan §7: "Desktop jednou denně ukáže souhrn Mobile push limit
      // reached" — a one-time-per-UTC-day summary toast, never a per-event
      // alert (the mobile-manager.ts side already guarantees the "once" part;
      // this just surfaces the single event it emits).
      if ((status as AnyApi)?.pushLimitReached) {
        import("./notifications.js")
          .then(({ useNotificationStore }) => {
            useNotificationStore().pushPersistentToast({
              title: "Mobile push limit reached",
              body: "Today's mobile push quota is used up. Alerts still appear on the desktop, but won't be pushed to your phone until the quota resets.",
              kind: "warning",
            });
          })
          .catch(() => {});
      }
    });

    // A renderer that loads while a phone is already connected would otherwise show nothing until the
    // next change. No-op on a transport without the getter (remote client).
    void refreshMobileRelayStatus().catch(() => {});
    // The manager may have emitted its initial status before this renderer subscribed. Seed the
    // authorization health once so the sidebar can surface a denied mobile connection immediately.
    void refreshMobileConnectionHealth().catch(() => {});

    window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const error = event.reason as AnyApi;
      if (!error?.isRemoteTransport) return;
      if (error.message) setRemoteConnectionIssue(error.message, error.hint);
      event.preventDefault();
    });

    api
      .getState()
      .then((nextPayload) => {
        const p = nextPayload as AnyApi;
        const pendingWsId = pendingWorkspaceActivationId.value;
        const incomingWsId = getWindowWorkspaceIdFromPayload(p as StatePayload);
        const isBootstrap = Boolean(p?.meta?.bootstrap);

        if (pendingWsId && incomingWsId && incomingWsId !== pendingWsId) return;
        if (pendingWsId && incomingWsId === pendingWsId && !isBootstrap) {
          pendingWorkspaceActivationId.value = "";
        }

        bootstrapError.value = "";
        clearRemoteConnectionIssue();

        if (pendingViewActivationId.value) {
          const nextWorkspace = p?.workspace;
          const nextTabs = nextWorkspace
            ? getWorkspaceTabs({
                workspace: nextWorkspace,
                payload: p as StatePayload,
                hiddenViewIds: hiddenViewIds.value,
                isContainerRunning,
              })
            : [];
          if ((nextTabs as AnyApi[]).some((tab: AnyApi) => tab.id === pendingViewActivationId.value)) {
            activeViewId.value = pendingViewActivationId.value;
            activeSessionId.value = pendingViewActivationId.value;
            if (!isBootstrap) pendingViewActivationId.value = "";
          }
        }

        // Apply the bootstrap snapshot only if a WS frame hasn't already applied
        // newer state (records the baseline revision for the handoff gate).
        if (acceptCoreRevision(p)) {
          payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(p as StatePayload) as AnyApi) as StatePayload;
          // Seed cache with the initial workspace state on bootstrap
          _cacheCurrentWorkspace();
          // Reconnect sweep: catches removals this renderer was disconnected for.
          reconcileNotificationHistory(p as StatePayload);
        }
        // Show recovery dialog if there are crash-recovery candidates.
        // The dialog is the only resume path — silent auto-resume was unreliable.
        const candidates: RecoveryCandidate[] = (p?.meta?.recoveryCandidates as RecoveryCandidate[]) ?? [];
        if (candidates.length > 0) {
          recoveryCandidates.value = candidates;
          dialogActions.openDialog("TaskRecoveryDialog", { onClose: () => dialogActions.closeDialog() });
        }
      })
      .catch((error: AnyApi) => {
        if (peerSession.value) {
          void peerSession.value.onBootstrapFailure(error);
          return;
        }
        // The STATUS, not the text. This used to sniff for "401" inside the message, which stopped
        // being true the moment the transport started mapping 401 to a sentence of its own — the
        // branch had quietly become unreachable, and a token problem fell through to whatever the
        // raw message happened to be. `createRemoteIssue` already produces both halves; read them.
        const message =
          error?.statusCode === 401
            ? "Remote token is missing or invalid. Use the token from the desktop strIDEterm state file."
            : error?.message || "Unknown startup error.";
        bootstrapError.value = message;
      });
  }

  return { init };
}
