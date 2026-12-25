import type { ComputedRef, Ref, ShallowRef } from "vue";
import { getWorkspaceTabs } from "../app/selectors.js";
import {
  companionPrimaryViewId,
  isCompanionPrimaryViewId,
  parseCompanionPrimaryViewId,
  type CompanionPrimaryBinding,
} from "../../electron/shared/companion-primary.js";
import { jiraViewTabId } from "../app/jira-view-tabs.js";
import { isContainerRunning } from "../app/helpers.js";
import { isMobileViewport } from "../composables/useIsNarrow.js";
import { maybeApplyMockFromUrl } from "./dev-mocks.js";
import { useGitUiStore } from "./git-ui.js";
import type { StatePayload, RecoveryCandidate } from "../../electron/shared/types/state.js";
import { providerFromWorkspaceKind, REVIEW_PROVIDERS } from "../../electron/shared/review-providers.js";
import type { SplitGroup, WorkspacePayloadCache } from "./app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

export interface AppBroadcastCtx {
  payload: ShallowRef<StatePayload | null>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  splitGroup: Ref<SplitGroup | null>;
  hiddenViewIds: Ref<Set<string>>;
  bootstrapError: Ref<string>;
  suppressBroadcast: Ref<boolean>;
  optimisticallyDeletedIds: Ref<Set<string>>;
  recoveryCandidates: Ref<RecoveryCandidate[]>;
  pendingWorkspaceActivationId: Ref<string>;
  pendingViewActivationId: Ref<string>;
  isRemoteTransport: Ref<boolean>;
  myWindowId: string;
  slotWindowId: string;
  myWindowSlot: ComputedRef<AnyApi>;
  myActiveWorkspaceId: ComputedRef<string>;
  myActiveProfileId: ComputedRef<string | null>;
  workspaceTabs: ComputedRef<AnyApi>;
  _workspacePayloadCache: Map<string, WorkspacePayloadCache>;
  _splitGroupCache: Map<string, SplitGroup>;
  _jiraLocalActiveViews: Map<string, string>;
  rlog: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) => void;
  acceptCoreRevision: (next: unknown) => boolean;
  resolveRemoteWorkspaceId: (sourcePayload?: StatePayload | null) => string;
  clearRemoteConnectionIssue: () => void;
  _cacheCurrentWorkspace: () => void;
  reconcileNotificationHistory: (sourcePayload: StatePayload | null) => void;
  buildWorkspacePayloadSnapshot: (workspaceId: string, sourcePayload?: StatePayload | null) => AnyApi;
  scopePayloadToWindow: (sourcePayload: StatePayload) => StatePayload;
  isSessionViewIdFor: (viewId: string, workspaceId: string) => boolean;
  getCompanionPrimaryBinding: (
    workspaceId: string,
    sourcePayload?: StatePayload | null,
  ) => CompanionPrimaryBinding | null;
}

export function createAppBroadcast(ctx: AppBroadcastCtx) {
  const {
    payload,
    activeViewId,
    activeSessionId,
    splitGroup,
    hiddenViewIds,
    bootstrapError,
    suppressBroadcast,
    optimisticallyDeletedIds,
    recoveryCandidates,
    pendingWorkspaceActivationId,
    pendingViewActivationId,
    isRemoteTransport,
    myWindowId,
    slotWindowId,
    myWindowSlot,
    myActiveWorkspaceId,
    myActiveProfileId,
    workspaceTabs,
    _workspacePayloadCache,
    _splitGroupCache,
    _jiraLocalActiveViews,
    rlog,
    acceptCoreRevision,
    resolveRemoteWorkspaceId,
    clearRemoteConnectionIssue,
    _cacheCurrentWorkspace,
    reconcileNotificationHistory,
    buildWorkspacePayloadSnapshot,
    scopePayloadToWindow,
    isSessionViewIdFor,
    getCompanionPrimaryBinding,
  } = ctx;

  /** The two system-generated split shapes of an attached task workspace. */
  function companionPrimarySystemShapes(
    workspaceEntry: AnyApi,
    workspaceId: string,
  ): { aliasViewId: string; active: SplitGroup; terminal: SplitGroup } | null {
    if (workspaceEntry?.kind !== "task" || workspaceEntry.task?.mode !== "attached") return null;
    const dashboardPanel = (workspaceEntry.panels || []).find((p: AnyApi) => p?.command === "__task-dashboard__");
    const judgePanelId = workspaceEntry.task?.judgePanelId;
    if (!dashboardPanel?.id || !judgePanelId) return null;
    const dashboardViewId = `task-dashboard:${dashboardPanel.id}`;
    const companionViewId = `${workspaceId}:${judgePanelId}`;
    const aliasViewId = companionPrimaryViewId(workspaceId);
    return {
      aliasViewId,
      active: { layout: "top-split", viewIds: [dashboardViewId, aliasViewId, companionViewId] },
      terminal: { layout: "cols", viewIds: [dashboardViewId, companionViewId] },
    };
  }

  function isSameSplitShape(a: SplitGroup | null, b: SplitGroup | null): boolean {
    if (!a || !b) return false;
    return (
      a.layout === b.layout && a.viewIds.length === b.viewIds.length && a.viewIds.every((id, i) => id === b.viewIds[i])
    );
  }

  /**
   * Which system shape a split is, or null when the user arranged it themselves
   * (only a system shape may be rewritten by a lifecycle transition).
   *
   * The hosting shape is also recognised with its alias MISSING: state written
   * before the virtual view id was persistable had it stripped by
   * normalizeState, leaving `top-split` with two panes — a shape the layout
   * picker can produce but this workspace never chose, and one that renders as
   * a split with an empty quadrant. Treating it as the hosting shape lets the
   * next activation repair it instead of preserving the damage.
   */
  function companionSplitShapeKind(
    split: SplitGroup | null,
    shapes: { aliasViewId: string; active: SplitGroup; terminal: SplitGroup },
  ): "active" | "terminal" | null {
    if (!split) return null;
    if (isSameSplitShape(split, shapes.active)) return "active";
    if (isSameSplitShape(split, shapes.terminal)) return "terminal";
    const activeWithoutAlias: SplitGroup = {
      layout: shapes.active.layout,
      viewIds: shapes.active.viewIds.filter((id) => id !== shapes.aliasViewId),
    };
    return isSameSplitShape(split, activeWithoutAlias) ? "active" : null;
  }

  /**
   * Swap the attached task workspace between its two system layouts as the
   * Primary arrives and leaves. Only ever fires when the current layout is
   * exactly the other system shape (or absent) — a layout the user arranged
   * themselves is never rewritten by a lifecycle transition.
   */
  function reconcileCompanionPrimaryLayout(workspaceId: string, tabs: AnyApi[]): void {
    if (!workspaceId) return;
    const entry = ((payload.value as AnyApi)?.appState?.workspaces || []).find((ws: AnyApi) => ws.id === workspaceId);
    const shapes = companionPrimarySystemShapes(entry, workspaceId);
    if (!shapes) return;
    const hosting = (tabs as AnyApi[]).some((tab: AnyApi) => tab.id === shapes.aliasViewId);
    const current = splitGroup.value;
    const kind = companionSplitShapeKind(current, shapes);
    if (hosting) {
      if (!current || (kind && !isSameSplitShape(current, shapes.active))) splitGroup.value = { ...shapes.active };
      return;
    }
    if (kind === "active") splitGroup.value = { ...shapes.terminal };
  }

  function resolveSplitForWorkspace(workspaceEntry: AnyApi, workspaceId: string): SplitGroup | null {
    const base = resolveBaseSplitForWorkspace(workspaceEntry, workspaceId);
    const shapes = companionPrimarySystemShapes(workspaceEntry, workspaceId);
    if (shapes) {
      const hosting = Boolean(getCompanionPrimaryBinding(workspaceId));
      const kind = companionSplitShapeKind(base, shapes);
      if (hosting && (!base || (kind && !isSameSplitShape(base, shapes.active)))) return { ...shapes.active };
      if (!hosting && kind === "active") return { ...shapes.terminal };
    }
    return base;
  }

  function resolveBaseSplitForWorkspace(workspaceEntry: AnyApi, workspaceId: string): SplitGroup | null {
    if (
      workspaceEntry?.splitLayout &&
      Array.isArray(workspaceEntry.splitViewIds) &&
      workspaceEntry.splitViewIds.length >= 2
    ) {
      return { layout: workspaceEntry.splitLayout, viewIds: [...workspaceEntry.splitViewIds] };
    }
    const cached = _splitGroupCache.get(workspaceId);
    if (cached) return cached;
    if (workspaceEntry?.kind === "task" && workspaceEntry.panels?.length >= 3) {
      const viewIds = workspaceEntry.panels.slice(0, 3).map((p: AnyApi) => {
        if (p.command === "__task-dashboard__") return `task-dashboard:${p.id}`;
        return `${workspaceId}:${p.id}`;
      });
      return { layout: "top-split", viewIds };
    }
    if (workspaceEntry?.kind === "task" && workspaceEntry.panels?.length >= 2) {
      const viewIds = workspaceEntry.panels.slice(0, 2).map((p: AnyApi) => {
        if (p.command === "__task-dashboard__") return `task-dashboard:${p.id}`;
        return `${workspaceId}:${p.id}`;
      });
      return { layout: "cols", viewIds };
    }
    return null;
  }

  function applyWorkspaceUIStateFromEntry(wsEntry: AnyApi, workspaceId: string, { optimisticOnly = false } = {}): void {
    if (!workspaceId) return;
    const gitUiState = useGitUiStore().get(workspaceId);
    gitUiState.workspaceGitViewPreferences = {
      ...((gitUiState.workspaceGitViewPreferences as Record<string, unknown> | undefined) || {}),
      ...((wsEntry?.gitViewPreferences as Record<string, unknown> | undefined) || {}),
    };
    const nextSplit = resolveSplitForWorkspace(wsEntry, workspaceId);
    splitGroup.value = nextSplit;
    if (nextSplit) _splitGroupCache.set(workspaceId, nextSplit);

    if (pendingViewActivationId.value) return;
    const storedViewId = wsEntry?.activeViewId || "";
    const fallbackViewId = wsEntry?.activePanelId ? `${workspaceId}:${wsEntry.activePanelId}` : "";
    let nextViewId = storedViewId || fallbackViewId || null;

    // Provider inbox workspaces have exactly one virtual tab — `azure:<id>`,
    // `github:<id>` or `gitlab:<id>` (see src/app/selectors.ts). The persisted `activePanelId`
    // is a terminal-panel reference that doesn't correspond to any real tab
    // in the strip; without this override the inbox renders blank until the
    // user manually clicks the only tab. Always force the canonical viewId.
    const inboxProvider = providerFromWorkspaceKind(wsEntry?.kind);
    if (inboxProvider) {
      nextViewId = `${REVIEW_PROVIDERS[inboxProvider].viewPrefix}${workspaceId}`;
    } else if (wsEntry?.kind === "jira" || wsEntry?.kind === "jira-board") {
      const jiraViews = (payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId];
      const jiraWorkspaceTabs = (workspaceTabs.value as AnyApi[]).filter((tab: AnyApi) => tab.type === "jira");
      const localViewId = _jiraLocalActiveViews.get(workspaceId);
      const localTabId = localViewId ? jiraViewTabId(workspaceId, localViewId) : "";
      const localViewIsValid = jiraWorkspaceTabs.some((tab: AnyApi) => tab.id === localTabId);
      const activeViewIdFromState = jiraViews?.activeViewId;
      const activeViewExists = jiraViews?.views?.some((view: AnyApi) => view.viewId === activeViewIdFromState);
      nextViewId = localViewIsValid
        ? localTabId
        : activeViewExists
          ? jiraViewTabId(workspaceId, activeViewIdFromState)
          : jiraWorkspaceTabs[0]?.id || `jira:${workspaceId}`;
      if (localViewId && !localViewIsValid) _jiraLocalActiveViews.delete(workspaceId);
      if (!optimisticOnly && activeViewExists && !localViewIsValid) {
        _jiraLocalActiveViews.set(workspaceId, activeViewIdFromState);
      }
    }

    // Mobile override: on a phone-width viewport, task workspaces always
    // open on the Dashboard tab regardless of the persisted active view.
    // The 3-pane split collapses to one pane (forceSoloLayout) and the
    // persisted view is often Worker/Judge terminal — Dashboard is the
    // useful entry point. Runtime-only, not pushed to setWorkspaceUIState,
    // so the desktop preference is preserved when the viewport widens.
    // Skipped during optimisticOnly because the task-dashboard tab is not
    // in the workspaceTabs list yet (selectors fill it in once the real
    // payload arrives).
    if (!optimisticOnly && isMobileViewport.value && wsEntry?.kind === "automation") {
      const dashboard = (wsEntry?.panels || []).find((panel: AnyApi) => panel?.command === "__automation-dashboard__");
      if (dashboard?.id) nextViewId = `automation-dashboard:${dashboard.id}`;
    }
    if (!optimisticOnly && isMobileViewport.value && wsEntry?.kind === "task") {
      const dashPanel = (wsEntry?.panels || []).find((p: AnyApi) => p?.command === "__task-dashboard__");
      if (dashPanel?.id) {
        nextViewId = `task-dashboard:${dashPanel.id}`;
      }
    }

    // A persisted virtual Primary view is honoured only by the task workspace
    // it names, and only while that task still hosts the Primary. Otherwise it
    // is dormant/invalid and we fall back to the workspace's own panel.
    if (isCompanionPrimaryViewId(nextViewId)) {
      const binding =
        parseCompanionPrimaryViewId(nextViewId) === workspaceId ? getCompanionPrimaryBinding(workspaceId) : null;
      if (binding) {
        activeViewId.value = binding.viewId;
        activeSessionId.value = binding.sourceSessionId;
        return;
      }
      nextViewId = fallbackViewId || null;
    }

    if (!nextViewId) return;
    // Optimistic phase: the workspace snapshot lacks git/docker/azure data, so
    // special-prefix tabs aren't yet in the tabs list and the workspaceTabs watcher
    // would stomp them. Restore only session IDs here; handleBroadcastPayload and
    // activateWorkspace's await path restore the rest once the real payload arrives.
    if (optimisticOnly && !isSessionViewIdFor(nextViewId, workspaceId)) {
      if (fallbackViewId) {
        activeViewId.value = fallbackViewId;
        activeSessionId.value = fallbackViewId;
      }
      return;
    }
    activeViewId.value = nextViewId;
    activeSessionId.value = isSessionViewIdFor(nextViewId, workspaceId) ? nextViewId : null;
  }

  function applyOptimisticWorkspaceActivation(workspaceId: string): boolean {
    const appState = payload.value?.appState;
    if (!appState || !(appState.workspaces || []).some((ws: AnyApi) => ws.id === workspaceId)) {
      rlog("debug", "ws-activate optimistic: workspace missing in payload, bailing", {
        workspaceId,
        knownWorkspaceCount: appState?.workspaces?.length || 0,
      });
      return false;
    }
    rlog("debug", "ws-activate optimistic: applying", {
      workspaceId,
      prevMyActiveWsId: myActiveWorkspaceId.value,
      prevPendingId: pendingWorkspaceActivationId.value,
      myProfileId: myActiveProfileId.value,
      slotProfileId: myWindowSlot.value?.profileId || null,
    });

    // Cache current workspace state before switching away
    _cacheCurrentWorkspace();

    pendingWorkspaceActivationId.value = workspaceId;

    const cached = _workspacePayloadCache.get(workspaceId);
    const prevGit = (payload.value as AnyApi).git;
    // In remote mode, update remoteClient context instead of windowSlots.
    // In Electron mode, optimistically update the per-window slot.
    let updatedWindowSlots = appState.windowSlots as AnyApi[] | undefined;
    let updatedRemoteClient = (payload.value as AnyApi).remoteClient;
    if (isRemoteTransport.value) {
      updatedRemoteClient = updatedRemoteClient
        ? { ...updatedRemoteClient, activeWorkspaceId: workspaceId }
        : undefined;
    } else if (myWindowId && Array.isArray(appState.windowSlots)) {
      updatedWindowSlots = (appState.windowSlots as AnyApi[]).map((s: AnyApi) =>
        s.id === myWindowId ? { ...s, activeWorkspaceId: workspaceId } : s,
      );
    }
    payload.value = {
      ...(payload.value as AnyApi),
      appState: {
        ...appState,
        activeWorkspaceId: workspaceId,
        activeProjectId: workspaceId,
        ...(updatedWindowSlots !== undefined ? { windowSlots: updatedWindowSlots } : {}),
      },
      ...(updatedRemoteClient !== undefined ? { remoteClient: updatedRemoteClient } : {}),
      workspace: buildWorkspacePayloadSnapshot(workspaceId),
      // Restore cached workspace-specific data (active git only). `attention`
      // and `docker` are deliberately NOT restored — they are global
      // resources, so the newest broadcast value is always the correct one and
      // is carried through untouched by the spread above.
      ...(cached
        ? {
            git: {
              ...prevGit,
              activeWorkspace: cached.activeWorkspaceGit ?? prevGit?.activeWorkspace,
            },
          }
        : {}),
    } as StatePayload;

    const wsEntry = (appState.workspaces || []).find((ws: AnyApi) => ws.id === workspaceId);
    applyWorkspaceUIStateFromEntry(wsEntry, workspaceId, { optimisticOnly: true });
    return true;
  }

  // --- Broadcast handler ---
  function handleBroadcastPayload(nextPayload: StatePayload): void {
    // Drop a stale/out-of-order remote snapshot before any side effect — a
    // snapshot older than what we've already applied must not drive activation
    // completion or overwrite fresher state (bootstrap→WS handoff).
    if (!acceptCoreRevision(nextPayload)) return;
    // The backend's own view, captured before the optimistic-delete strip below
    // rewrites `nextPayload`. Reconciliation must never read the stripped list:
    // a workspace we removed locally can still come back if the delete fails.
    const authoritativePayload = nextPayload;
    const pendingWsId = pendingWorkspaceActivationId.value;
    const isBootstrap = Boolean((nextPayload as AnyApi)?.meta?.bootstrap);

    // Derive the workspace ID that is active in THIS window / remote client from the incoming payload.
    const incomingSlots = (nextPayload as AnyApi)?.appState?.windowSlots as AnyApi[] | undefined;
    const incomingSlot =
      slotWindowId && incomingSlots ? incomingSlots.find((s: AnyApi) => s.id === slotWindowId) : null;
    // Remote: derive the active workspace exactly like myActiveWorkspaceId does
    // (resolveRemoteWorkspaceId), so the broadcast handler and the computed view
    // agree. Critically this no longer falls back to the global
    // appState.activeWorkspaceId — see resolveRemoteWorkspaceId for why that
    // desktop-global fallback caused the mobile workspace to flip-flop.
    const incomingMyWsId: string = isRemoteTransport.value
      ? resolveRemoteWorkspaceId(nextPayload)
      : incomingSlot?.activeWorkspaceId || (nextPayload as AnyApi)?.appState?.activeWorkspaceId || "";

    if (pendingWsId && incomingMyWsId && incomingMyWsId !== pendingWsId) {
      rlog("debug", "ws-activate broadcast: skipped, mismatched pending", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
        bootstrap: isBootstrap,
      });
      return;
    }
    const completingActivation = pendingWsId && incomingMyWsId === pendingWsId && !isBootstrap;
    if (completingActivation) {
      rlog("debug", "ws-activate broadcast: completing pending", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
      });
      pendingWorkspaceActivationId.value = "";
    }

    bootstrapError.value = "";
    clearRemoteConnectionIssue();

    const workspaceChanged = incomingMyWsId !== myActiveWorkspaceId.value;
    if (workspaceChanged || completingActivation) {
      // activateWorkspace() already cached the outgoing workspace's split
      // BEFORE optimistic activation swapped splitGroup.value. Caching here
      // would overwrite that with the NEW workspace's split under the OLD
      // workspace id — the same bug that ate the layout on every switch.
      const nextWsId = incomingMyWsId;
      const nextWsEntry = nextWsId
        ? ((nextPayload as AnyApi)?.appState?.workspaces || []).find((ws: AnyApi) => ws.id === nextWsId)
        : null;
      applyWorkspaceUIStateFromEntry(nextWsEntry, nextWsId);
    }

    if (pendingViewActivationId.value) {
      const nextWorkspace = (scopePayloadToWindow(nextPayload) as AnyApi)?.workspace;
      const nextTabs = nextWorkspace
        ? getWorkspaceTabs({
            workspace: nextWorkspace,
            payload: nextPayload,
            hiddenViewIds: hiddenViewIds.value,
            isContainerRunning,
          })
        : [];
      if (!(nextTabs as AnyApi[]).some((tab: AnyApi) => tab.id === pendingViewActivationId.value)) return;
      activeViewId.value = pendingViewActivationId.value;
      activeSessionId.value = pendingViewActivationId.value;
      if (!isBootstrap) pendingViewActivationId.value = "";
    }

    if (suppressBroadcast.value) {
      rlog("debug", "ws-activate broadcast: payload write suppressed", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
      });
      return;
    }
    // Strip out workspaces that the user just optimistically deleted but the
    // backend hasn't finished removing yet. Without this, every interim
    // broadcast would re-introduce the workspace into the sidebar until the
    // delete IPC call finally lands — visible as a "delete, flicker back,
    // then re-delete" cycle that defeats the whole optimistic UX.
    if (optimisticallyDeletedIds.value.size > 0 && (nextPayload as AnyApi)?.appState?.workspaces) {
      // Snapshot the workspace IDs the BACKEND reports BEFORE we strip,
      // because the "have I seen the delete land?" check below has to be
      // answered from the backend's view, not from our locally rewritten
      // payload. Earlier this read the stripped payload, so the very first
      // interim broadcast (where the backend was still mid-delete) would
      // clear the optimistic flag — and the next interim broadcast would
      // flicker the deleted workspace back into the sidebar. With the
      // longer backend pending window the same-cwd guard introduced, that
      // flicker became multi-frame visible.
      const incomingIds = ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).map((w: AnyApi) => w.id);
      const stripped = ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).filter(
        (w: AnyApi) => !optimisticallyDeletedIds.value.has(w.id),
      );
      if (stripped.length !== ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).length) {
        const incomingActive = incomingMyWsId;
        const nextActiveId = optimisticallyDeletedIds.value.has(incomingActive)
          ? stripped[0]?.id || ""
          : incomingActive;
        nextPayload = {
          ...(nextPayload as AnyApi),
          appState: {
            ...((nextPayload as AnyApi).appState as AnyApi),
            workspaces: stripped,
            activeWorkspaceId: nextActiveId,
          },
        } as StatePayload;
      }
      // Once the BACKEND broadcast itself has the workspace gone, the
      // deletion has landed in the source-of-truth store and we can stop
      // suppressing. Use the pre-strip snapshot — the rewritten payload
      // above is our local optimistic view, not the backend's report.
      let mutated = false;
      for (const pendingId of Array.from(optimisticallyDeletedIds.value)) {
        if (!incomingIds.includes(pendingId)) {
          optimisticallyDeletedIds.value.delete(pendingId);
          mutated = true;
        }
      }
      if (mutated) optimisticallyDeletedIds.value = new Set(optimisticallyDeletedIds.value);
    }
    payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
    // Keep workspace cache fresh on every broadcast for the active workspace
    _cacheCurrentWorkspace();
    reconcileNotificationHistory(authoritativePayload);

    // Recovery decisions are GLOBAL per task: when another window resolves a
    // candidate, the backend drops it from meta.recoveryCandidates and
    // broadcasts — reconcile our local list so this window's dialog doesn't
    // offer an already-decided task again.
    const incomingCandidates = (nextPayload as AnyApi)?.meta?.recoveryCandidates as
      Array<{ workspaceId: string }> | undefined;
    if (Array.isArray(incomingCandidates) && recoveryCandidates.value.length > 0) {
      const liveIds = new Set(incomingCandidates.map((c) => c.workspaceId));
      const reconciled = recoveryCandidates.value.filter((c) => liveIds.has(c.workspaceId));
      if (reconciled.length !== recoveryCandidates.value.length) {
        recoveryCandidates.value = reconciled;
      }
    }
  }

  // --- Actions ---
  async function withSuppressedBroadcast(fn: () => Promise<void>): Promise<void> {
    suppressBroadcast.value = true;
    try {
      return await fn();
    } finally {
      setTimeout(() => {
        suppressBroadcast.value = false;
      }, 200);
    }
  }

  return {
    reconcileCompanionPrimaryLayout,
    applyWorkspaceUIStateFromEntry,
    applyOptimisticWorkspaceActivation,
    handleBroadcastPayload,
    withSuppressedBroadcast,
  };
}
