import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { effectScope, nextTick } from "vue";
import { setActivePinia, createPinia } from "pinia";
import { useAppStore } from "../stores/app.js";
import { useTerminalStore } from "../stores/terminal.js";
import { useNotificationStore } from "../stores/notifications.js";
import { deriveAttentionSync, deriveGridSessionIds, useAttentionSync } from "./useAttentionSync.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

function makeStore(overrides: AnyRecord = {}): AnyRecord {
  return {
    isGridVisible: true,
    gridCellWorkspaces: [],
    activeViewId: null,
    activeWorkspace: null,
    ...overrides,
  };
}

describe("deriveGridSessionIds — grid-cell terminals join the remote subscription", () => {
  test("returns empty when the grid is not visible", () => {
    const store = makeStore({
      isGridVisible: false,
      gridCellWorkspaces: [{ id: "ws2", activeViewId: "ws2:shell" }],
    });
    expect(deriveGridSessionIds(store as never)).toEqual([]);
  });

  test("includes non-focused cells' persisted terminal views", () => {
    const store = makeStore({
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:shell",
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "stale-should-not-be-used" },
        { id: "ws2", activeViewId: "ws2:agent" },
        { id: "ws3", activeViewId: "ws3:shell" },
      ],
    });
    // Focused cell (ws1) uses the LIVE activeViewId; others use persisted.
    expect(deriveGridSessionIds(store as never)).toEqual(["ws1:shell", "ws2:agent", "ws3:shell"]);
  });

  test("skips empty cells and non-terminal views (git/docker/files/...)", () => {
    const store = makeStore({
      activeWorkspace: { id: "ws1" },
      activeViewId: "git:ws1", // focused cell shows the git pane → not a terminal
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ws1:shell" },
        null, // empty cell
        { id: "ws2", activeViewId: "docker:ws2" },
        { id: "ws3", activeViewId: "files:ws3" },
        { id: "ws4", activeViewId: "ws4:worker" },
      ],
    });
    expect(deriveGridSessionIds(store as never)).toEqual(["ws4:worker"]);
  });

  test("deduplicates when two cells resolve to the same session", () => {
    const store = makeStore({
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:shell",
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ignored" },
        { id: "ws1", activeViewId: "ignored-too" }, // duplicate cell of the same workspace
      ],
    });
    expect(deriveGridSessionIds(store as never)).toEqual(["ws1:shell"]);
  });

  test("skips cells whose view id is missing", () => {
    const store = makeStore({
      activeWorkspace: { id: "ws9" },
      activeViewId: null,
      gridCellWorkspaces: [{ id: "ws2", activeViewId: null }, { id: "ws9" }],
    });
    expect(deriveGridSessionIds(store as never)).toEqual([]);
  });

  test("excludes a headless-copilot judge panel (rendered as headless-judge, not a streaming terminal)", () => {
    // The judge panel's view id looks like a terminal id but WorkspaceCell
    // mounts it as a headless-judge pane, so it must not join the terminal
    // stream subscription. classifyViewType reads the workspace's live
    // task-runner state from payload to make that call — same as the cell.
    const store = makeStore({
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:worker",
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ignored" }, // focused → uses live activeViewId
        { id: "ws2", activeViewId: "ws2:panel-judge" }, // this is ws2's headless judge
      ],
      payload: {
        taskRunner: {
          ws2: { judgeExecutionMode: "headless-copilot", judgePanelId: "panel-judge" },
        },
      },
    });
    // ws1:worker streams; ws2's judge panel is filtered out.
    expect(deriveGridSessionIds(store as never)).toEqual(["ws1:worker"]);
  });

  test("narrow viewport streams only the focused cell (hidden cells are display:none)", () => {
    // On a phone-width viewport WorkspaceGridStage v-shows only the focused
    // cell, so the non-focused cells' terminals are hidden and must not stream.
    const store = makeStore({
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:shell",
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "stale-should-not-be-used" },
        { id: "ws2", activeViewId: "ws2:agent" },
        { id: "ws3", activeViewId: "ws3:shell" },
      ],
    });
    // Desktop: every cell streams.
    expect(deriveGridSessionIds(store as never, false)).toEqual(["ws1:shell", "ws2:agent", "ws3:shell"]);
    // Narrow: only the focused cell (ws1) streams.
    expect(deriveGridSessionIds(store as never, true)).toEqual(["ws1:shell"]);
  });
});

describe("deriveAttentionSync — subscription/attention scopes and dedup key", () => {
  function makeSyncStore(overrides: AnyRecord = {}): AnyRecord {
    return {
      isGridVisible: false,
      gridCellWorkspaces: [],
      activeViewId: null,
      activeWorkspace: null,
      attentionSummary: { count: 0, waitingCount: 0 },
      activeProfile: { id: "default" },
      visibleTabs: [],
      ...overrides,
    };
  }

  test("out of grid mode both scopes equal the active workspace's terminal tabs", () => {
    const store = makeSyncStore({
      visibleTabs: [
        { id: "ws1:a", type: "terminal" },
        { id: "ws1:git", type: "git" }, // non-terminal → excluded from both scopes
        { id: "ws1:b", type: "terminal" },
      ],
    });
    const { visibleSessionIds, subscriptionIds } = deriveAttentionSync(store as never, true);
    expect(visibleSessionIds).toEqual(["ws1:a", "ws1:b"]);
    // No grid → the stream subscription mirrors attention scope exactly.
    expect(subscriptionIds).toEqual(["ws1:a", "ws1:b"]);
  });

  test("grid mode diverges: subscription is grid cells, attention stays active-workspace", () => {
    const store = makeSyncStore({
      isGridVisible: true,
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:a",
      // Active workspace still has hidden/split terminal tabs; only the grid
      // cells are on screen, so those hidden tabs must NOT join the subscription.
      visibleTabs: [
        { id: "ws1:a", type: "terminal" },
        { id: "ws1:hidden", type: "terminal" },
      ],
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ignored" }, // focused → live activeViewId (ws1:a)
        { id: "ws2", activeViewId: "ws2:shell" },
      ],
    });
    const { visibleSessionIds, subscriptionIds } = deriveAttentionSync(store as never, true);
    // Attention keeps its active-workspace scope (incl. the hidden split tab).
    expect(visibleSessionIds).toEqual(["ws1:a", "ws1:hidden"]);
    // The stream subscription is exactly the rendered grid cells — no ws1:hidden.
    expect(subscriptionIds).toEqual(["ws1:a", "ws2:shell"]);
  });

  test("dedup key changes when attention scope changes even if grid cells are unchanged", () => {
    // Regression: the key used to include only subscriptionIds, so an
    // attention-visibility change in grid mode (visibleTabs) that left the grid
    // cells untouched slipped through the dedup guard → the backend kept stale
    // visibility. The key must react to visibleSessionIds too.
    const base = {
      isGridVisible: true,
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:a",
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ignored" },
        { id: "ws2", activeViewId: "ws2:shell" },
      ],
    };
    const before = deriveAttentionSync(
      makeSyncStore({ ...base, visibleTabs: [{ id: "ws1:a", type: "terminal" }] }) as never,
      true,
    );
    const after = deriveAttentionSync(
      makeSyncStore({ ...base, visibleTabs: [{ id: "ws1:b", type: "terminal" }] }) as never,
      true,
    );
    // Grid cells (subscription scope) are identical across both...
    expect(before.subscriptionIds).toEqual(after.subscriptionIds);
    // ...but the attention scope changed, so the dedup key MUST differ.
    expect(before.syncKey).not.toBe(after.syncKey);
  });

  test("narrow viewport collapses the grid subscription to the focused cell", () => {
    const store = makeSyncStore({
      isGridVisible: true,
      activeWorkspace: { id: "ws1" },
      activeViewId: "ws1:a",
      visibleTabs: [{ id: "ws1:a", type: "terminal" }],
      gridCellWorkspaces: [
        { id: "ws1", activeViewId: "ignored" }, // focused → live activeViewId (ws1:a)
        { id: "ws2", activeViewId: "ws2:shell" },
      ],
    });
    // Desktop: both grid cells stream.
    expect(deriveAttentionSync(store as never, true, false).subscriptionIds).toEqual(["ws1:a", "ws2:shell"]);
    // Narrow: only the focused cell streams; the hidden ws2 cell drops out.
    expect(deriveAttentionSync(store as never, true, true).subscriptionIds).toEqual(["ws1:a"]);
  });
});

describe("useAttentionSync — terminal:removed resyncs deterministically (finding 3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeApi() {
    let removedHandler: ((e: { sessionId: string }) => void) | null = null;
    return {
      subscribeTerminals: vi.fn(),
      syncAttentionContext: vi.fn(),
      onTerminalRemoved: (h: (e: { sessionId: string }) => void) => {
        removedHandler = h;
      },
      fireRemoved: (sessionId: string) => removedHandler?.({ sessionId }),
    };
  }

  // A fresh, distinct full-snapshot payload each call — mirrors how the store
  // reassigns its shallowRef on every state:updated broadcast.
  function pushState(appStore: unknown) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (appStore as any).payload = { appState: { profiles: [], workspaces: [] } };
  }

  async function mount() {
    const appStore = useAppStore();
    // Minimal well-formed appState so the store's derived getters (activeProfile,
    // attentionSummary, visibleTabs) resolve cleanly. Set BEFORE wiring the
    // composable so its watcher sees no change and never schedules its own sync —
    // the only syncs in these tests come from the removal-resync path.
    pushState(appStore);
    await nextTick();
    const api = makeApi();
    useAttentionSync(api as never);
    return { api, appStore };
  }

  test("streams a temporary setup terminal only while its dialog holds it", async () => {
    const { api } = await mount();
    const terminal = useTerminalStore();
    const sessionId = "review-agent-setup-123:agent";
    terminal.retainTestSession(sessionId);
    await nextTick();
    vi.advanceTimersByTime(60);
    expect(api.subscribeTerminals).toHaveBeenLastCalledWith([sessionId]);
    expect(api.syncAttentionContext).toHaveBeenLastCalledWith(expect.objectContaining({ visibleSessionIds: [] }));
    terminal.releaseTestSession(sessionId);
    await nextTick();
    vi.advanceTimersByTime(60);
    expect(api.subscribeTerminals).toHaveBeenLastCalledWith([]);
  });

  test("does NOT resync on a timer over stale state; waits for the next state:updated", async () => {
    const { api, appStore } = await mount();

    // Server prunes a panel and notifies while a large state:updated is still in
    // flight — our payload has not changed yet (it may still list the removed id).
    api.fireRemoved("ws1:a");

    // A timer-based resync (the old 50ms deferral) would fire around here and
    // subscribe over stale state. It must NOT: advancing well past any old window
    // proves the resync is not timer-driven and nothing is sent prematurely.
    vi.advanceTimersByTime(1000);
    expect(api.subscribeTerminals).not.toHaveBeenCalled();

    // The next payload arrives (a state:updated the client actually applies).
    // Only now does the resync run, over server-consistent state.
    pushState(appStore);
    await nextTick();
    expect(api.subscribeTerminals).toHaveBeenCalledTimes(1);
  });

  test("re-arms per removal: each terminal:removed is honored by its next payload", async () => {
    const { api, appStore } = await mount();

    // First removal → next payload resyncs once.
    api.fireRemoved("ws1:a");
    pushState(appStore);
    await nextTick();
    expect(api.subscribeTerminals).toHaveBeenCalledTimes(1);

    // A payload with NO pending removal must NOT go through the removal-resync
    // path (ordinary syncs are owned by the debounced watcher, not this one).
    pushState(appStore);
    await nextTick();
    expect(api.subscribeTerminals).toHaveBeenCalledTimes(1);

    // A later removal re-arms it → the following payload resyncs again.
    api.fireRemoved("ws1:a");
    pushState(appStore);
    await nextTick();
    expect(api.subscribeTerminals).toHaveBeenCalledTimes(2);
  });
});

describe("useAttentionSync — native host visibility", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
  });
  afterEach(() => vi.useRealTimers());

  test("the browser and native badges follow a local snooze without another backend event", async () => {
    const scope = effectScope();
    const originalTitle = document.title;
    const setAppBadge = vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { setAppBadge, clearAppBadge }));
    try {
      document.title = "strIDEterm";
      const app = useAppStore();
      app.payload = { appState: { profiles: [], workspaces: [] } } as never;
      const notices = useNotificationStore();
      const syncAttentionContext = vi.fn();
      scope.run(() => useAttentionSync({ isRemote: false, syncAttentionContext } as never));
      notices.add({
        title: "Build complete",
        kind: "completed",
        reviewable: true,
        workspaceId: "ws",
        viewId: "ws:build",
        meta: { profileId: "default" },
      });
      notices.add({
        title: "Which test suite?",
        kind: "question",
        workspaceId: "ws",
        viewId: "ws:agent",
        meta: { profileId: "default" },
      });
      await nextTick();
      vi.advanceTimersByTime(51);
      expect(document.title).toBe("(2) strIDEterm");
      expect(setAppBadge).toHaveBeenLastCalledWith(2);
      expect(syncAttentionContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ inbox: { profileId: "default", count: 2 } }),
      );
      notices.markNotificationReviewed("ws:ws:build");
      await nextTick();
      vi.advanceTimersByTime(51);
      expect(document.title).toBe("(1) strIDEterm");
      expect(setAppBadge).toHaveBeenLastCalledWith(1);
      expect(syncAttentionContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ inbox: { profileId: "default", count: 1 } }),
      );

      notices.snooze("ws:ws:agent", 10_000);
      await nextTick();
      vi.advanceTimersByTime(51);
      expect(document.title).toBe("strIDEterm");
      expect(clearAppBadge).toHaveBeenCalledTimes(2);
      expect(syncAttentionContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ inbox: { profileId: "default", count: 0 } }),
      );
    } finally {
      scope.stop();
      vi.unstubAllGlobals();
      document.title = originalTitle;
    }
  });

  test("hidden host clears visible sessions and subscriptions, then restores current state", async () => {
    const scope = effectScope();
    const appStore = useAppStore();
    appStore.payload = {
      appState: {
        profiles: [{ id: "default", name: "Default" }],
        activeWorkspaceId: "ws1",
        workspaces: [
          {
            id: "ws1",
            kind: "terminal",
            profileId: "default",
            layout: { type: "solo", viewId: "ws1:p1" },
            activeViewId: "ws1:p1",
            panels: [{ id: "p1", title: "Terminal" }],
          },
        ],
      },
      remoteClient: { profileId: "default", activeWorkspaceId: "ws1", activeSessionId: "ws1:p1" },
    } as never;
    await nextTick();
    const api = {
      subscribeTerminals: vi.fn(),
      syncAttentionContext: vi.fn(),
    };
    scope.run(() => useAttentionSync(api as never));

    window.dispatchEvent(new CustomEvent("strideterm:host-visibility", { detail: { visible: false } }));
    expect(api.subscribeTerminals).toHaveBeenLastCalledWith([]);
    expect(api.syncAttentionContext).toHaveBeenLastCalledWith({ visibleSessionIds: [], windowFocused: false });

    // Mutations during the hidden period still keep the server's view empty.
    appStore.payload = {
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [
          {
            id: "ws1",
            kind: "terminal",
            profileId: "default",
            layout: { type: "solo", viewId: "ws1:p1" },
            activeViewId: "ws1:p1",
            panels: [
              { id: "p1", title: "Terminal" },
              { id: "p2", title: "Shell" },
            ],
          },
        ],
      },
      remoteClient: { profileId: "default", activeWorkspaceId: "ws1", activeSessionId: "ws1:p1" },
      workspace: { workspace: { id: "ws1" }, sessions: [{ sessionId: "ws1:p1", panelId: "p1", title: "Terminal" }] },
    } as never;
    await nextTick();
    vi.advanceTimersByTime(50);
    expect(api.subscribeTerminals).toHaveBeenLastCalledWith([]);
    expect(api.syncAttentionContext).toHaveBeenLastCalledWith({ visibleSessionIds: [], windowFocused: false });

    window.dispatchEvent(new CustomEvent("strideterm:host-visibility", { detail: { visible: true } }));
    expect(api.subscribeTerminals).toHaveBeenLastCalledWith(expect.arrayContaining([expect.any(String)]));
    expect(api.syncAttentionContext).toHaveBeenLastCalledWith({
      visibleSessionIds: expect.arrayContaining([expect.any(String)]),
      windowFocused: document.hasFocus(),
    });
    scope.stop();
  });
});

describe("Companion Primary relocation — streams follow the source session", () => {
  const RELOCATION_PAYLOAD = {
    appState: {
      workspaces: [
        {
          id: "ws-source",
          kind: "terminal",
          profileId: "default",
          panels: [{ id: "panel-primary", title: "Claude" }],
        },
        {
          id: "ws-task",
          kind: "task",
          profileId: "default",
          panels: [{ id: "panel-judge", title: "Reviewer" }],
          task: {
            mode: "attached",
            state: "running",
            workerWorkspaceId: "ws-source",
            workerPanelId: "panel-primary",
          },
        },
      ],
    },
    taskRunner: {},
  };

  test("a borrowed Primary subscribes as its source session, not its view id", () => {
    const { visibleSessionIds, subscriptionIds } = deriveAttentionSync(
      {
        isGridVisible: false,
        gridCellWorkspaces: [],
        activeViewId: "attached-primary:ws-task",
        activeWorkspace: { id: "ws-task" },
        attentionSummary: { count: 0, waitingCount: 0 },
        activeProfile: { id: "default" },
        visibleTabs: [
          { id: "task-dashboard:panel-dashboard", type: "task-dashboard" },
          {
            id: "attached-primary:ws-task",
            type: "terminal",
            sessionId: "ws-source:panel-primary",
            ownerWorkspaceId: "ws-source",
            borrowed: true,
          },
          { id: "ws-task:panel-judge", type: "terminal" },
        ],
        payload: RELOCATION_PAYLOAD,
      } as never,
      true,
    );
    // The virtual view id is not a session the server knows — sending it would
    // freeze the Primary on the remote client.
    expect(visibleSessionIds).toEqual(["ws-source:panel-primary", "ws-task:panel-judge"]);
    expect(subscriptionIds).toEqual(["ws-source:panel-primary", "ws-task:panel-judge"]);
  });

  test("a grid cell rendering the alias resolves it to the source session", () => {
    const ids = deriveGridSessionIds({
      isGridVisible: true,
      activeWorkspace: { id: "ws-task" },
      activeViewId: "attached-primary:ws-task",
      gridCellWorkspaces: [
        { id: "ws-task", activeViewId: "ignored" },
        { id: "ws-other", activeViewId: "ws-other:sh" },
      ],
      payload: RELOCATION_PAYLOAD,
    } as never);
    expect(ids).toEqual(["ws-source:panel-primary", "ws-other:sh"]);
  });

  test("a cell whose alias no longer resolves streams nothing for that cell", () => {
    const finished = JSON.parse(JSON.stringify(RELOCATION_PAYLOAD));
    finished.appState.workspaces[1].task.state = "completed";
    const ids = deriveGridSessionIds({
      isGridVisible: true,
      activeWorkspace: { id: "ws-task" },
      activeViewId: "attached-primary:ws-task",
      gridCellWorkspaces: [{ id: "ws-task", activeViewId: "attached-primary:ws-task" }],
      payload: finished,
    } as never);
    expect(ids).toEqual([]);
  });
});

describe("deriveAttentionSync — behind the dashboard", () => {
  test("nothing counts as looked at, but the same terminals keep streaming", () => {
    const store = {
      isGridVisible: false,
      gridCellWorkspaces: [],
      activeViewId: "ws1:a",
      activeWorkspace: null,
      attentionSummary: { count: 0, waitingCount: 0 },
      activeProfile: { id: "default" },
      visibleTabs: [{ id: "ws1:a", type: "terminal" }],
      dashboardOpen: false,
    };
    const shown = deriveAttentionSync(store as never, true);
    const covered = deriveAttentionSync({ ...store, dashboardOpen: true } as never, true);

    expect(covered.visibleSessionIds).toEqual([]);
    expect(covered.subscriptionIds).toEqual(shown.subscriptionIds);
    expect(covered.syncKey).not.toBe(shown.syncKey);
  });
});
