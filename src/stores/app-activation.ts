import type { ComputedRef, Ref, ShallowRef } from "vue";
import { tabSessionId } from "../app/selectors.js";
import { isCompanionPrimaryViewId, type CompanionPrimaryBinding } from "../../electron/shared/companion-primary.js";
import { jiraViewIdFromTab } from "../app/jira-view-tabs.js";
import {
  isGitViewId,
  isDockerViewId,
  isReviewProviderViewId,
  isJiraViewId,
  isReviewViewId,
  isBrowserViewId,
  isFilesViewId,
  isSftpViewId,
  isTaskDashboardViewId,
  isAutomationDashboardViewId,
} from "../app/helpers.js";
import { maybeApplyMockFromUrl } from "./dev-mocks.js";
import { useGitUiStore } from "./git-ui.js";
import type { useNotificationStore } from "./notifications.js";
import type { StatePayload } from "../../electron/shared/types/state.js";
import type { Transport, CallableTransport } from "../transport.js";
import type { createAppLayoutState } from "./app-layout-state.js";
import type { SplitGroup } from "./app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

export interface AppActivationCtx {
  payload: ShallowRef<StatePayload | null>;
  /** The dashboard page covers the workspace; any navigation to a workspace or view leaves it. */
  dashboardOpen: Ref<boolean>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  splitGroup: Ref<SplitGroup | null>;
  hostedTerminalReveal: Ref<{ panelId: string; nonce: number } | null>;
  pendingWorkspaceActivationId: Ref<string>;
  pendingViewActivationId: Ref<string>;
  slotWindowId: string;
  myWindowSlot: ComputedRef<AnyApi>;
  myActiveWorkspaceId: ComputedRef<string>;
  myActiveProfileId: ComputedRef<string | null>;
  filteredWorkspaces: ComputedRef<AnyApi[]>;
  isGridVisible: ComputedRef<boolean>;
  workspaceTabs: ReturnType<typeof createAppLayoutState>["workspaceTabs"];
  _splitGroupCache: Map<string, SplitGroup>;
  _jiraLocalActiveViews: Map<string, string>;
  shared: { viewActivationGeneration: number };
  getApi: () => Transport;
  useNotificationStore: typeof useNotificationStore;
  rlog: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) => void;
  resolveHostedView: (viewId: string) => { hostViewId: string; panelId: string } | null;
  applyOptimisticWorkspaceActivation: (workspaceId: string) => boolean;
  applyWorkspaceUIStateFromEntry: (
    wsEntry: AnyApi,
    workspaceId: string,
    options?: { optimisticOnly?: boolean },
  ) => void;
  getWindowWorkspaceIdFromPayload: (sourcePayload: StatePayload | null) => string;
  scopePayloadToWindow: (sourcePayload: StatePayload) => StatePayload;
  _cacheCurrentWorkspace: () => void;
  getCompanionPrimaryBinding: (workspaceId: string) => CompanionPrimaryBinding | null;
  adjustGitActivationRefresh: (workspaceId: string, delta: number) => void;
  getGitWorkspaceEntry: (workspaceId: string) => AnyApi;
  adoptPayload: (nextPayload: StatePayload) => void;
}

export function createAppActivation(ctx: AppActivationCtx) {
  const {
    payload,
    dashboardOpen,
    activeViewId,
    activeSessionId,
    splitGroup,
    hostedTerminalReveal,
    pendingWorkspaceActivationId,
    pendingViewActivationId,
    slotWindowId,
    myWindowSlot,
    myActiveWorkspaceId,
    myActiveProfileId,
    filteredWorkspaces,
    isGridVisible,
    workspaceTabs,
    _splitGroupCache,
    _jiraLocalActiveViews,
    shared,
    getApi,
    useNotificationStore,
    rlog,
    resolveHostedView,
    applyOptimisticWorkspaceActivation,
    applyWorkspaceUIStateFromEntry,
    getWindowWorkspaceIdFromPayload,
    scopePayloadToWindow,
    _cacheCurrentWorkspace,
    getCompanionPrimaryBinding,
    adjustGitActivationRefresh,
    getGitWorkspaceEntry,
    adoptPayload,
  } = ctx;

  async function activateWorkspace(workspaceId: string): Promise<void> {
    // A group is a sidebar folder, never an active workspace.
    if (filteredWorkspaces.value.some((workspace) => workspace.id === workspaceId && workspace.kind === "group"))
      return;
    // Before every early return: choosing the workspace that is already active also leaves the dashboard.
    dashboardOpen.value = false;
    const prevWsId = myActiveWorkspaceId.value;
    rlog("debug", "ws-activate: entry", {
      workspaceId,
      prevWsId,
      myProfileId: myActiveProfileId.value,
      slotProfileId: myWindowSlot.value?.profileId || null,
      isGridVisible: isGridVisible.value,
    });
    if (prevWsId && splitGroup.value) {
      _splitGroupCache.set(prevWsId, splitGroup.value);
    }
    applyOptimisticWorkspaceActivation(workspaceId);
    try {
      const nextPayload = (await getApi().activateWorkspace(workspaceId)) as StatePayload;
      const nextSlots = (nextPayload as AnyApi)?.appState?.windowSlots as AnyApi[] | undefined;
      const nextMySlot = slotWindowId && nextSlots ? nextSlots.find((s: AnyApi) => s.id === slotWindowId) : null;
      const responseMyWsId = getWindowWorkspaceIdFromPayload(nextPayload);
      rlog("debug", "ws-activate: ipc response", {
        workspaceId,
        pendingId: pendingWorkspaceActivationId.value,
        globalActiveWsId: (nextPayload as AnyApi)?.appState?.activeWorkspaceId || null,
        responseMyWsId,
        slotActiveWsId: nextMySlot?.activeWorkspaceId || null,
        slotProfileId: nextMySlot?.profileId || null,
      });
      if (!pendingWorkspaceActivationId.value || responseMyWsId === pendingWorkspaceActivationId.value) {
        payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
        // Update cache with fresh server data for the newly activated workspace
        _cacheCurrentWorkspace();
        if (!(nextPayload as AnyApi)?.meta?.bootstrap) pendingWorkspaceActivationId.value = "";
        // Full restore (including special-prefix activeViewId) now that the real
        // payload is available — broadcastPayload may have already handled this, but
        // if the broadcast arrives after this await returns, the optimistic fallback
        // would otherwise stick.
        const wsEntry = ((nextPayload as AnyApi)?.appState?.workspaces || []).find(
          (ws: AnyApi) => ws.id === workspaceId,
        );
        applyWorkspaceUIStateFromEntry(wsEntry, workspaceId);
      } else {
        rlog("debug", "ws-activate: ipc response not adopted (global activeWsId !== pending)", {
          workspaceId,
          pendingId: pendingWorkspaceActivationId.value,
          globalActiveWsId: (nextPayload as AnyApi)?.appState?.activeWorkspaceId || null,
          responseMyWsId,
          note: "relies on broadcast (which is slot-aware) to update payload",
        });
      }
    } catch (err) {
      rlog("warn", "ws-activate: ipc threw", {
        workspaceId,
        err: (err as Error)?.message || String(err),
      });
      pendingWorkspaceActivationId.value = "";
      throw err;
    }
  }

  async function activateView(
    viewId: string,
    {
      focus: _focus = true,
      requireConfirmation = false,
      reviewEventId,
      activationGeneration: requestedGeneration,
      signal,
    }: {
      focus?: boolean;
      requireConfirmation?: boolean;
      reviewEventId?: string;
      activationGeneration?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (!viewId) return;
    dashboardOpen.value = false;
    const hosted = resolveHostedView(viewId);
    const requestedViewId = viewId;
    if (hosted) {
      hostedTerminalReveal.value = { panelId: hosted.panelId, nonce: (hostedTerminalReveal.value?.nonce ?? 0) + 1 };
      viewId = hosted.hostViewId;
    }
    // Only an explicit visit counts. Payload restoration and a terminal simply
    // being visible when a result arrives must leave it in Ready to review.
    const selectedTab = workspaceTabs.value.find((tab) => tab.id === viewId);
    const terminalId = hosted ? requestedViewId : selectedTab?.type === "terminal" ? tabSessionId(selectedTab) : "";
    if (reviewEventId && (!selectedTab || !terminalId)) throw new Error("Result terminal is no longer available");
    const resultId = reviewEventId ?? (terminalId && useNotificationStore().pendingResultId(terminalId));
    const reviewOpenedResult = () => {
      if (resultId && activeViewId.value === viewId && !signal?.aborted) {
        void useNotificationStore().reviewResult(terminalId, resultId);
      }
    };
    if (viewId === activeViewId.value && !requireConfirmation) {
      if (!pendingViewActivationId.value) reviewOpenedResult();
      return;
    }
    const generation = requestedGeneration ?? ++shared.viewActivationGeneration;
    const isCurrent = () => generation === shared.viewActivationGeneration && !signal?.aborted;
    if (!isCurrent()) throw new Error("View activation was superseded");

    // Borrowed Primary: activate the VIEW here, point the session at the
    // source PTY, and stop. Routing this through activateSession would send
    // the source session id to the backend, which derives the workspace from
    // its prefix and would yank the viewer over to the source workspace —
    // exactly the split-brain this relocation exists to remove.
    if (isCompanionPrimaryViewId(viewId)) {
      const workspaceId = myActiveWorkspaceId.value;
      const binding = getCompanionPrimaryBinding(workspaceId);
      if (!binding || binding.viewId !== viewId) return;
      pendingViewActivationId.value = "";
      activeViewId.value = viewId;
      activeSessionId.value = binding.sourceSessionId;
      reviewOpenedResult();
      if (workspaceId && (getApi() as CallableTransport)?.setWorkspaceUIState) {
        (getApi() as CallableTransport).setWorkspaceUIState(workspaceId, { activeViewId: viewId }).catch(() => {});
      }
      return;
    }

    activeViewId.value = viewId;
    if (
      (selectedTab && (selectedTab as AnyApi).type !== "terminal") ||
      isGitViewId(viewId) ||
      isDockerViewId(viewId) ||
      isReviewProviderViewId(viewId) ||
      isJiraViewId(viewId) ||
      isReviewViewId(viewId) ||
      isBrowserViewId(viewId) ||
      isFilesViewId(viewId) ||
      isSftpViewId(viewId) ||
      isTaskDashboardViewId(viewId) ||
      isAutomationDashboardViewId(viewId)
    ) {
      pendingViewActivationId.value = "";
      activeSessionId.value = null;
      if (hosted) reviewOpenedResult();
      const wsId = myActiveWorkspaceId.value;
      if (isJiraViewId(viewId) && wsId) {
        const jiraViewId = jiraViewIdFromTab(viewId, wsId);
        if (jiraViewId) {
          _jiraLocalActiveViews.set(wsId, jiraViewId);
          const jiraApi = getApi() as CallableTransport | null;
          if (jiraApi?.setJiraWorkspaceActiveView) {
            void jiraApi
              .setJiraWorkspaceActiveView({ workspaceId: wsId, viewId: jiraViewId })
              .then((state) => {
                if (!state || !isCurrent() || pendingWorkspaceActivationId.value) return;
                const currentPayload = payload.value as AnyApi;
                if (state.workspaceId === wsId && currentPayload) {
                  payload.value = {
                    ...currentPayload,
                    jiraWorkspaceViews: { ...(currentPayload.jiraWorkspaceViews || {}), [wsId]: state },
                  } as StatePayload;
                }
              })
              .catch((err: unknown) => {
                rlog("warn", "Jira view activation: couldn't persist active view", {
                  workspaceId: wsId,
                  err: (err as Error)?.message || String(err),
                });
              });
          }
        }
      } else if (wsId && (getApi() as CallableTransport)?.setWorkspaceUIState) {
        // Persist the non-session active view so it's restored on workspace switch/restart.
        // Sessions already persist via api.activateSession below.
        (getApi() as CallableTransport).setWorkspaceUIState(wsId, { activeViewId: viewId }).catch(() => {});
      }
      // Refresh git data on-demand when the Git tab is activated
      if (isGitViewId(viewId) && getApi()) {
        if (wsId) {
          adjustGitActivationRefresh(wsId, 1);
          const rootPath = useGitUiStore().getActiveRoot(wsId) || String(getGitWorkspaceEntry(wsId)?.primaryRoot || "");
          const refresh = (getApi() as CallableTransport).refreshGit(wsId, {
            ackOnly: true,
            ...(rootPath ? { rootPath } : {}),
          });
          refresh
            .then((nextPayload) => {
              if ((nextPayload as AnyApi)?.appState && isCurrent() && !pendingWorkspaceActivationId.value) {
                adoptPayload(nextPayload as StatePayload);
              }
            })
            .catch((err: unknown) => {
              rlog("warn", "git tab activate: refreshGit failed, showing stale git data", {
                workspaceId: wsId,
                err: (err as Error)?.message || String(err),
              });
            })
            .finally(() => adjustGitActivationRefresh(wsId, -1));
        }
      }
      return;
    }

    pendingViewActivationId.value = viewId;
    activeSessionId.value = viewId;

    try {
      const nextPayload = (await (getApi() as CallableTransport).activateSession(viewId)) as StatePayload;
      if (!isCurrent()) throw new Error("View activation was superseded");
      if (pendingViewActivationId.value === viewId && !(nextPayload as AnyApi)?.meta?.bootstrap) {
        pendingViewActivationId.value = "";
      }
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
      if (!pendingViewActivationId.value) reviewOpenedResult();
    } catch (error) {
      if (pendingViewActivationId.value === viewId && generation === shared.viewActivationGeneration) {
        pendingViewActivationId.value = "";
      }
      if (requireConfirmation) throw error;
    }
  }

  return { activateWorkspace, activateView };
}
