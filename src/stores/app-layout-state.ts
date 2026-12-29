import { computed, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { getWorkspaceTabs, getVisibleTabs, summarizeAttention, hostedPanelIds } from "../app/selectors.js";
import { LAYOUTS } from "../app/layout-geometry.js";
import { isContainerRunning } from "../app/helpers.js";
import { isMobileViewport } from "../composables/useIsNarrow.js";
import type { StatePayload } from "../../electron/shared/types/state.js";
import type { ReviewProviderId, ReviewWorkspaceKind } from "../../electron/shared/review-providers.js";
import type { Transport, CallableTransport } from "../transport.js";
import type { SplitGroup } from "./app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

export interface AppLayoutStateCtx {
  payload: ShallowRef<StatePayload | null>;
  isRemoteTransport: Ref<boolean>;
  activeViewId: Ref<string | null>;
  splitGroup: Ref<SplitGroup | null>;
  hiddenViewIds: Ref<Set<string>>;
  myWindowSlot: ComputedRef<AnyApi>;
  myActiveWorkspaceId: ComputedRef<string>;
  myActiveProfileId: ComputedRef<string | null>;
  getApi: () => Transport;
  rlog: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) => void;
  activateWorkspace: (workspaceId: string) => Promise<void>;
  getGitSummary: (workspaceId: string) => AnyApi;
  dockerCounts: () => { available: boolean; total: number; running: number };
  providerInbox: (provider: ReviewProviderId | ReviewWorkspaceKind) => AnyApi;
}

export function createAppLayoutState(ctx: AppLayoutStateCtx) {
  const {
    payload,
    isRemoteTransport,
    activeViewId,
    splitGroup,
    hiddenViewIds,
    myWindowSlot,
    myActiveWorkspaceId,
    myActiveProfileId,
    getApi,
    rlog,
    activateWorkspace,
    getGitSummary,
    dockerCounts,
    providerInbox,
  } = ctx;

  // --- Workspace grid computed ---

  const workspaceGrid = computed(() => {
    // The grid is viewer-owned: each desktop window reads its own slot's
    // grid, a remote client reads the grid from its remoteClient context.
    // Two windows of the same profile therefore keep independent layouts.
    // The legacy per-profile grid (and the deprecated global) are only
    // fallbacks for pre-migration payloads where the viewer field is absent.
    if (isRemoteTransport.value) {
      const remoteGrid = (payload.value as AnyApi)?.remoteClient?.workspaceGrid;
      if (remoteGrid !== undefined) return remoteGrid;
    } else {
      const slot = myWindowSlot.value as AnyApi | null;
      if (slot && slot.workspaceGrid !== undefined) return slot.workspaceGrid;
    }
    const profile = (payload.value?.appState?.profiles as AnyApi[] | undefined)?.find(
      (p: AnyApi) => p.id === myActiveProfileId.value,
    );
    const profileGrid = (profile as AnyApi)?.workspaceGrid;
    if (profile && profileGrid !== undefined) return profileGrid;
    return (payload.value as AnyApi)?.appState?.workspaceGrid ?? null;
  });

  const isGridVisible = computed<boolean>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return false;
    const activeWsId = myActiveWorkspaceId.value;
    return activeWsId ? (grid.cellWorkspaceIds as (string | null)[]).includes(activeWsId) : false;
  });

  const gridCellWorkspaces = computed<(AnyApi | null)[]>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return [];
    const wsById = new Map(((payload.value as AnyApi)?.appState?.workspaces || []).map((ws: AnyApi) => [ws.id, ws]));
    return (grid.cellWorkspaceIds as (string | null)[]).map((id) => (id ? (wsById.get(id) ?? null) : null));
  });

  const focusedGridCellIndex = computed<number>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return -1;
    const activeWsId = myActiveWorkspaceId.value;
    return activeWsId ? (grid.cellWorkspaceIds as (string | null)[]).indexOf(activeWsId) : -1;
  });

  // --- Grid actions ---

  async function enableWorkspaceGrid(layout: string, preset?: { workspaceIds: (string | null)[] }): Promise<void> {
    const activeWsId: string | null = myActiveWorkspaceId.value || null;
    const ids: (string | null)[] = preset?.workspaceIds ?? [activeWsId, null, null, null];
    if (preset?.workspaceIds) {
      const firstNonNull = ids.find((id) => id != null);
      if (firstNonNull) await activateWorkspace(firstNonNull);
    }
    await (getApi() as CallableTransport)?.enableWorkspaceGrid?.(layout, ids);
  }

  async function disableWorkspaceGrid(): Promise<void> {
    await (getApi() as CallableTransport)?.disableWorkspaceGrid?.();
  }

  async function setGridLayout(layout: string): Promise<void> {
    // Backend setGridLayout truncates cellWorkspaceIds to the new layout's
    // slot count, taking the first N non-null entries. If the active
    // workspace lives in a cell that won't survive truncation, the active
    // would end up not-in-grid → isGridVisible flips false → entire grid
    // vanishes. Pre-empt that by reassigning activeWorkspaceId to the first
    // kept workspace before the layout change is committed, so the grid
    // stays visible across the layout swap.
    const grid = workspaceGrid.value;
    const activeWsId = myActiveWorkspaceId.value;
    if (grid && activeWsId) {
      const newSlots = LAYOUTS[layout]?.slots;
      if (newSlots) {
        const nonNull = (grid.cellWorkspaceIds as (string | null)[]).filter((id): id is string => id !== null);
        const kept = nonNull.slice(0, newSlots);
        if (kept.length > 0 && !kept.includes(activeWsId)) {
          await activateWorkspace(kept[0]);
        }
      }
    }
    await (getApi() as CallableTransport)?.setGridLayout?.(layout);
  }

  async function setGridCell(cellIndex: number, workspaceId: string | null): Promise<void> {
    await (getApi() as CallableTransport)?.setGridCell?.(cellIndex, workspaceId);
  }

  async function swapGridCells(a: number, b: number): Promise<void> {
    await (getApi() as CallableTransport)?.swapGridCells?.(a, b);
  }

  /**
   * Activate a workspace from a user-driven UI surface (sidebar click,
   * keyboard cycle). When the workspace grid is visible and the target is
   * not already in a cell, drop it into:
   *   1. the first empty cell (additive — no eviction), OR
   *   2. the currently focused cell (replace it, when grid is full).
   * This keeps the grid layout pinned. Without this wrapper, activation
   * would flip `isGridVisible` to false and the entire grid would vanish
   * into a single-pane PaneStage — surprising UX after the user spent
   * effort wiring up a split.
   *
   * Server-driven / bootstrap paths should keep calling
   * `activateWorkspace` directly so they don't reshuffle cells.
   */
  async function activateWorkspaceInGrid(workspaceId: string): Promise<void> {
    if (isGridVisible.value) {
      const ids = (workspaceGrid.value?.cellWorkspaceIds || []) as (string | null)[];
      if (!ids.includes(workspaceId)) {
        const emptyIdx = ids.indexOf(null);
        const targetIdx = emptyIdx >= 0 ? emptyIdx : Math.max(0, focusedGridCellIndex.value);
        await setGridCell(targetIdx, workspaceId);
      }
    }
    await activateWorkspace(workspaceId);
  }

  // --------------------------------

  let _prevAttention = { count: 0, waitingCount: 0 };
  const attentionSummary = computed(() => {
    // Scope to this window's active profile so the in-app badge / document
    // title don't include alerts the user can't see (workspaces in other
    // profiles). `otherProfileAttentionCount` separately exposes the
    // out-of-profile count for the ProfileBar indicator.
    const next = summarizeAttention(payload.value, myActiveProfileId.value || undefined);
    if (next.count === _prevAttention.count && next.waitingCount === _prevAttention.waitingCount) {
      return _prevAttention;
    }
    _prevAttention = next;
    return next;
  });

  // Count attention alerts whose workspace lives in a profile other than the
  // active one. Drives the small "work elsewhere" indicator on the ProfileBar
  // so background task agents in inactive profiles aren't invisible.
  const otherProfileAttentionCount = computed<number>(() => {
    const p = payload.value;
    if (!p) return 0;
    const activeId = myActiveProfileId.value;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime-only attention shape
    const byWorkspace = (p.attention as any)?.byWorkspace as Record<string, { alerts?: unknown[] }> | undefined;
    if (!byWorkspace) return 0;
    const workspaces = (p.appState?.workspaces || []) as AnyApi[];
    const profileByWs = new Map<string, string>();
    for (const ws of workspaces) profileByWs.set(ws.id, ws.profileId || "default");
    let count = 0;
    for (const [wsId, entry] of Object.entries(byWorkspace)) {
      const profileId = profileByWs.get(wsId) || "default";
      if (profileId === activeId) continue;
      count += entry?.alerts?.length || 0;
    }
    return count;
  });

  // A terminal drawn inside a Files commander has no tab; its view id resolves to the Files tab that hosts it.
  function resolveHostedView(viewId: string): { hostViewId: string; panelId: string } | null {
    const workspace = (payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    if (!activeWs || !viewId.startsWith(`${activeWs.id}:`)) return null;
    const panelId = viewId.slice(activeWs.id.length + 1);
    if (!hostedPanelIds(activeWs.panels).has(panelId)) return null;
    const panel = (activeWs.panels as AnyApi[]).find((p) => p.id === panelId);
    return panel?.hostedBy ? { hostViewId: panel.hostedBy as string, panelId } : null;
  }

  let _prevTabsKey = "";
  let _prevTabs: AnyApi[] = [];
  const workspaceTabs = computed(() => {
    const workspace = (payload.value as AnyApi)?.workspace;
    if (!workspace) return [];
    const result = getWorkspaceTabs({
      workspace,
      payload: payload.value,
      hiddenViewIds: hiddenViewIds.value,
      isContainerRunning,
      // On the remote slim core the git/docker/provider tab data lives in
      // summaries + on-demand detail, not in `payload` — route through the
      // transport-aware accessors. On desktop these read the full payload.
      accessors: {
        gitSummary: getGitSummary,
        dockerCounts,
        providerInbox,
        jiraWorkspaceViews: (workspaceId) => (payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId],
      },
    });
    // Fingerprint includes all visible fields: id, title, status, tone, the
    // revalidating spinner — plus the borrowed-Primary metadata, which changes
    // what the tab drives without changing anything it displays.
    const key = (result as AnyApi[])
      .map(
        (t: AnyApi) =>
          `${t.id}:${t.type}:${t.title}:${t.agentProvider || ""}:${t.agentIcon || ""}:${t.status}:${t.tone}:${t.isolation || ""}:${t.sessionId || ""}:${t.processRunning ? 1 : 0}:${t.borrowed ? 1 : 0}:${t.loading ? 1 : 0}:${t.revalidating ? 1 : 0}`,
      )
      .join("|");
    if (key === _prevTabsKey) return _prevTabs;
    _prevTabsKey = key;
    _prevTabs = result as AnyApi[];
    return result;
  });

  // One line per transition of the active workspace's Git tab (hidden / loading / "clean" /
  // "N dirty"), so a tab that vanishes and comes back can be traced in strideterm.log.
  watch(
    computed(() => {
      const workspaceId = String((payload.value as AnyApi)?.workspace?.workspace?.id || "");
      if (!workspaceId) return "";
      const tab = (workspaceTabs.value as AnyApi[]).find((t: AnyApi) => t.type === "git");
      return `${workspaceId}|${tab ? (tab.loading ? "loading" : tab.status) : "hidden"}`;
    }),
    (next, previous) => {
      if (!next) return;
      const [workspaceId, state] = next.split("|");
      const [previousWorkspaceId, previousState] = (previous || "").split("|");
      rlog("debug", "[git-tab] state", {
        workspaceId,
        state,
        previousState: previousWorkspaceId === workspaceId ? previousState : "(other workspace)",
      });
    },
  );

  /**
   * The split as it can actually be DRAWN right now: the authoritative
   * `splitGroup` minus any dormant (presentation-hidden) member, with the
   * layout stepped down to match the surviving pane count so a three-slot
   * layout doesn't render with an empty quadrant. `splitGroup` itself stays
   * untouched — it is the user's layout and what gets persisted.
   */
  const renderedSplitGroup = computed<SplitGroup | null>(() => {
    const group = splitGroup.value;
    if (!group) return null;
    const validIds = new Set((workspaceTabs.value as AnyApi[]).map((t: AnyApi) => t.id));
    const viewIds = group.viewIds.filter((id) => validIds.has(id));
    if (viewIds.length === group.viewIds.length) return group;
    if (viewIds.length < 2) return null;
    if ((LAYOUTS[group.layout]?.slots ?? viewIds.length) === viewIds.length) return { ...group, viewIds };
    return { layout: viewIds.length >= 4 ? "grid" : viewIds.length === 3 ? "top-split" : "cols", viewIds };
  });

  const visibleTabs = computed<AnyApi[]>(() => {
    const result = getVisibleTabs({
      tabs: workspaceTabs.value,
      activeViewId: activeViewId.value,
      splitGroup: renderedSplitGroup.value as AnyApi,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isInSplitGroup: (viewId: string | null, sg: any) => (viewId ? sg?.viewIds?.includes(viewId) : false) || false,
      // On phone-width / short viewports we collapse splits to just the active
      // tab so the user does not have to manually unsplit (the 3-pane task
      // agent layout did not fit a phone). The splitGroup state itself stays
      // intact, so resizing back to desktop restores the full layout.
      forceSoloLayout: isMobileViewport.value,
    });
    return (result as AnyApi).visibleTabs;
  });

  return {
    workspaceGrid,
    isGridVisible,
    gridCellWorkspaces,
    focusedGridCellIndex,
    enableWorkspaceGrid,
    disableWorkspaceGrid,
    setGridLayout,
    setGridCell,
    swapGridCells,
    activateWorkspaceInGrid,
    attentionSummary,
    otherProfileAttentionCount,
    resolveHostedView,
    workspaceTabs,
    renderedSplitGroup,
    visibleTabs,
  };
}
