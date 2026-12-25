import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import SidebarPanel from "./SidebarPanel.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import {
  registerSidebarPanelHooks,
  type AnyApi,
  makePayload,
  BASE_WORKSPACES,
  addWorkspaceRequests,
} from "../../../test/helpers/SidebarPanel-harness.js";

registerSidebarPanelHooks();

describe("SidebarPanel — RUNNING agents surface", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  /**
   * V3 review, Fáze 1 — RUNNING means SUPERVISED. The fixtures below are task
   * workspaces; a plain agent-like session is exercised separately and must
   * produce no row at all.
   */
  const TASK_STARTED_AT = Date.now() - 3 * 60 * 60 * 1000;

  function taskWorkspace(id: string, name: string, state: string, taskOverrides: AnyApi = {}): AnyApi {
    return {
      id,
      name,
      cwd: `/${id}`,
      icon: "T",
      color: "#fff",
      profileId: "default",
      kind: "task",
      panels: [
        { id: "worker", title: "Worker Claude" },
        { id: "judge", title: "Judge Codex" },
      ],
      task: {
        taskId: `t-${id}`,
        state,
        workerPanelId: "worker",
        judgePanelId: "judge",
        startedAt: TASK_STARTED_AT,
        totalPausedMs: 0,
        pausedAt: null,
        finishedAt: null,
        ...taskOverrides,
      },
    };
  }

  /** A live agent-like session in a plain workspace — never a RUNNING row. */
  const PLAIN_SESSION = {
    "ws-C:claude": {
      workspaceId: "ws-C",
      panelId: "claude",
      activity: "running",
      agentLike: true,
      hasUserInput: true,
      activityStartedAt: Date.now() - 3 * 60 * 60 * 1000,
    },
  };

  /** `payload` with a running supervised agent in ws-B. */
  function withAgents(payload: StatePayload, taskRunner: AnyApi = { "ws-B": { state: "running" } }): StatePayload {
    const appState = (payload as AnyApi).appState;
    const workspaces = (appState.workspaces as AnyApi[]).map((ws) =>
      ws.id === "ws-B" ? { ...taskWorkspace("ws-B", ws.name, "running"), ...pickRecent(ws) } : ws,
    );
    return { ...payload, appState: { ...appState, workspaces }, taskRunner } as AnyApi;
  }

  /** Keep a fixture's `lastWorkedAt` when swapping a workspace for a task one. */
  function pickRecent(ws: AnyApi): AnyApi {
    return ws.lastWorkedAt ? { lastWorkedAt: ws.lastWorkedAt } : {};
  }

  /** Everything the sidebar renders BELOW the surface, as a comparable snapshot. */
  function listSnapshot(wrapper: AnyApi) {
    return {
      cards: wrapper
        .findAll(".workspace-card[data-workspace-id]")
        .map((c: AnyApi) => c.attributes("data-workspace-id")),
      recentRows: wrapper
        .findAll('.recent-shortcuts [data-role="activity-node-row"]')
        .map((r: AnyApi) => r.attributes("data-workspace-id")),
      recentTitle: wrapper.find(".recent-shortcuts__title").exists()
        ? wrapper.get(".recent-shortcuts__title").text()
        : "",
      allTitle: wrapper.find(".recent-shortcuts__all-title").exists()
        ? wrapper.get(".recent-shortcuts__all-title").text()
        : "",
      splitTitle: wrapper.find(".workspace-list__split-title").exists()
        ? wrapper.get(".workspace-list__split-title").text()
        : "",
      splitCards: wrapper
        .findAll(".workspace-list__split-group [data-workspace-id]")
        .map((c: AnyApi) => c.attributes("data-workspace-id")),
      depths: wrapper.findAll(".workspace-card[data-workspace-id]").map((c: AnyApi) => c.attributes("style") || ""),
    };
  }

  function recentPayload(overrides: AnyApi = {}): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      ...overrides,
    });
  }

  it("renders one row per supervised agent, with the elapsed and the workspace it runs in", () => {
    const store = useAppStore();
    store.payload = withAgents(makePayload());

    const wrapper = mount(SidebarPanel);
    const surface = wrapper.get('[data-role="running-agents"]');
    const rows = surface.findAll('.running-agents [data-role="activity-node-row"]');
    expect(rows.length).toBe(1);
    expect(rows[0].attributes("data-row-key")).toBe("ws-B:worker");
    expect(rows[0].text()).toContain("Beta");
    expect(surface.get(".running-agents .activity-row__trailing").text()).toBe("3h 00m");
    expect(surface.get(".running-agents__title").text()).toContain("Running (1)");
  });

  it("a plain agent-like Claude Code session produces no RUNNING row at all", () => {
    const store = useAppStore();
    // ws-C has a live agent session and no task. Its state belongs to the tab
    // and the workspace card, not to a navigation surface (V3 review, Fáze 1).
    store.payload = { ...makePayload(), attention: { sessions: PLAIN_SESSION } } as AnyApi;

    const wrapper = mount(SidebarPanel);
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
  });

  it("an attached/Companion task is one row hosted in the task workspace", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        {
          id: "ws-src",
          name: "Source",
          cwd: "/s",
          panels: [{ id: "primary", title: "Primary Claude" }],
          icon: "S",
          color: "#fff",
          profileId: "default",
        },
        {
          id: "ws-comp",
          name: "Companion",
          cwd: "/c",
          icon: "C",
          color: "#fff",
          profileId: "default",
          kind: "task",
          panels: [{ id: "judge", title: "Companion" }],
          task: {
            taskId: "t-comp",
            state: "running",
            mode: "attached",
            workerWorkspaceId: "ws-src",
            workerPanelId: "primary",
            judgePanelId: "judge",
            startedAt: TASK_STARTED_AT,
            totalPausedMs: 0,
            pausedAt: null,
            finishedAt: null,
          },
        },
      ],
      activeWorkspaceId: "ws-src",
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-src" }],
    });

    const wrapper = mount(SidebarPanel);
    const rows = wrapper.findAll('.running-agents [data-role="activity-node-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain("Companion");
  });

  it("paused, completed and failed tasks are not in RUNNING", async () => {
    const store = useAppStore();
    const wrapper = mount(SidebarPanel);
    for (const state of ["paused", "completed", "failed", "stopped"]) {
      store.payload = withAgents(makePayload(), { "ws-B": { state } });
      await nextTick();
      expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    }
  });

  it("a worker → judge transition keeps the same row key in the same position", async () => {
    const store = useAppStore();
    store.payload = withAgents(makePayload(), { "ws-B": { state: "running", startedAt: TASK_STARTED_AT } });
    const wrapper = mount(SidebarPanel);
    const keys = () =>
      wrapper.findAll('.running-agents [data-role="activity-node-row"]').map((r) => r.attributes("data-row-key"));
    expect(keys()).toEqual(["ws-B:worker"]);

    store.payload = withAgents(makePayload(), {
      "ws-B": { state: "judge-evaluating", startedAt: TASK_STARTED_AT },
    });
    await nextTick();

    expect(keys()).toEqual(["ws-B:worker"]);
    // V6: the reserved slot shows the SHORT label — "judge-evaluating" is
    // sixteen characters and either squeezed the name to nothing or wrapped
    // and changed the row's height mid-gesture.
    expect(wrapper.get(".running-agents .activity-row__state").text()).toBe("judging");
  });

  // V5 review, §4 — RUNNING and the top RECENT are DISJOINT: a task that
  // starts moves out of the recent list and into this surface, and the freed
  // slot goes to another workspace instead of a duplicate. The canonical tree
  // is the one place that always holds everything, and it must not move.
  it("a task that starts leaves the top recent for RUNNING, and the canonical tree is untouched", () => {
    const now = Date.now();
    const workspaces = [
      {
        id: "ws-root",
        name: "Azure DevOps",
        cwd: "/root",
        panels: [],
        icon: "AZ",
        color: "#fff",
        profileId: "default",
        kind: "azure",
      },
      {
        id: "ws-task",
        name: "task-1",
        cwd: "/t",
        panels: [
          { id: "worker", title: "Worker Claude" },
          { id: "judge", title: "Judge Codex" },
        ],
        icon: "T",
        color: "#fff",
        profileId: "default",
        kind: "task",
        task: {
          taskId: "t-1",
          state: "running",
          parentWorkspaceId: "ws-root",
          workerPanelId: "worker",
          judgePanelId: "judge",
          startedAt: now - 60_000,
          totalPausedMs: 0,
          pausedAt: null,
          finishedAt: null,
        },
        lastWorkedAt: new Date(now - 5 * 60 * 1000).toISOString(),
      },
    ];
    const base = recentPayload({
      workspaces,
      activeWorkspaceId: "ws-task",
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-task" }],
    });

    const quiet = useAppStore();
    quiet.payload = { ...base, taskRunner: { "ws-task": { state: "paused" } } } as AnyApi;
    const quietWrapper = mount(SidebarPanel);
    const quietSnapshot = listSnapshot(quietWrapper);
    expect(quietWrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    // Paused: nowhere in RUNNING, so it belongs to the recent list.
    expect(quietSnapshot.recentRows).toEqual(["ws-task"]);

    setActivePinia(createPinia());
    const busy = useAppStore();
    busy.payload = {
      ...base,
      taskRunner: { "ws-task": { state: "running", startedAt: now - 60_000 } },
    } as AnyApi;
    const busyWrapper = mount(SidebarPanel);
    const busySnapshot = listSnapshot(busyWrapper);

    expect(busyWrapper.find('[data-role="running-agents"]').exists()).toBe(true);
    // The SAME task, in one section only.
    expect(busySnapshot.recentRows).toEqual([]);
    expect(
      busyWrapper.findAll('.running-agents [data-role="activity-node-row"]').map((r) => r.attributes("data-row-key")),
    ).toEqual(["ws-task:worker"]);
    // Everything below the two surfaces is byte-for-byte the same.
    expect(busySnapshot.cards).toEqual(quietSnapshot.cards);
    expect(busySnapshot.depths).toEqual(quietSnapshot.depths);
    expect(busySnapshot.allTitle).toEqual(quietSnapshot.allTitle);
    expect(busySnapshot.splitCards).toEqual(quietSnapshot.splitCards);
  });

  it("is additive: the tree list, its depths and the In-split group are identical with and without it", () => {
    const grid = { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-B"] };

    const quiet = useAppStore();
    quiet.payload = makePayload({ workspaceGrid: grid });
    const quietSnapshot = listSnapshot(mount(SidebarPanel));

    setActivePinia(createPinia());
    const busy = useAppStore();
    busy.payload = withAgents(makePayload({ workspaceGrid: grid }));
    const busyWrapper = mount(SidebarPanel);

    expect(busyWrapper.find('[data-role="running-agents"]').exists()).toBe(true);
    expect(listSnapshot(busyWrapper)).toEqual(quietSnapshot);
  });

  it("a running workspace keeps its usual place in the tree, with ghost + slot badge in the grid", () => {
    const store = useAppStore();
    store.payload = withAgents(makePayload({ workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-B"] } }));

    const wrapper = mount(SidebarPanel);
    // Still in the tree (and in the In-split group) — the canonical tree never
    // loses a workspace to a surface above it.
    expect(wrapper.findAll('.workspace-card[data-workspace-id="ws-B"]').length).toBe(2);

    const row = wrapper.get('.running-agents [data-role="activity-node-row"]');
    expect(row.classes()).toContain("activity-row--in-grid");
    expect(row.get(".activity-row__slot").text()).toBe("2");
  });

  it("renders in both view modes, renders nothing at zero, and hides in the collapsed icon strip", async () => {
    const store = useAppStore();
    store.payload = withAgents(makePayload());
    expect(mount(SidebarPanel).find('[data-role="running-agents"]').exists()).toBe(true);

    setActivePinia(createPinia());
    const recentStore = useAppStore();
    recentStore.payload = withAgents(recentPayload());
    expect(mount(SidebarPanel).find('[data-role="running-agents"]').exists()).toBe(true);

    setActivePinia(createPinia());
    const idleStore = useAppStore();
    idleStore.payload = withAgents(makePayload(), { "ws-B": { state: "paused" } });
    expect(mount(SidebarPanel).find('[data-role="running-agents"]').exists()).toBe(false);

    setActivePinia(createPinia());
    const collapsedStore = useAppStore();
    collapsedStore.payload = withAgents(makePayload());
    collapsedStore.sidebarCollapsed = true;
    const collapsed = mount(SidebarPanel);
    await nextTick();
    expect(collapsed.find('[data-role="running-agents"]').exists()).toBe(false);
  });

  it("when the run ends the row disappears and nothing else in the sidebar changes", async () => {
    const store = useAppStore();
    store.payload = withAgents(makePayload());
    const wrapper = mount(SidebarPanel);
    const beforeList = listSnapshot(wrapper);
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(true);

    store.payload = withAgents(makePayload(), { "ws-B": { state: "completed" } });
    await nextTick();

    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    expect(listSnapshot(wrapper)).toEqual(beforeList);
  });

  it("the star filter leaves the surface and the lists exactly as they were; a search suspends it", async () => {
    const starred = [
      { ...BASE_WORKSPACES[0], starred: true },
      BASE_WORKSPACES[1],
      BASE_WORKSPACES[2],
      BASE_WORKSPACES[3],
    ];
    const store = useAppStore();
    store.payload = withAgents(makePayload({ workspaces: starred }));
    const wrapper = mount(SidebarPanel);
    const surfaceKeys = () =>
      wrapper.findAll('.running-agents [data-role="activity-node-row"]').map((r) => r.attributes("data-row-key"));
    expect(surfaceKeys()).toEqual(["ws-B:worker"]);

    // Star filter: ws-B is NOT starred, yet the surface still shows its agent —
    // the filter has no new effect on the surface.
    store.starFilterActive = true;
    await nextTick();
    expect(surfaceKeys()).toEqual(["ws-B:worker"]);
    expect(wrapper.findAll(".workspace-card[data-workspace-id]").map((c) => c.attributes("data-workspace-id"))).toEqual(
      ["ws-A"],
    );

    // V6: a search is its own single-answer mode. RUNNING is SUSPENDED rather
    // than left unfiltered above the results, where a matching task would have
    // appeared twice (V6 review, §"P2 UX — search má být jeden explicitní
    // režim").
    store.starFilterActive = false;
    store.workspaceSearchQuery = "alpha";
    await nextTick();
    expect(surfaceKeys()).toEqual([]);
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    expect(wrapper.findAll(".workspace-card[data-workspace-id]").map((c) => c.attributes("data-workspace-id"))).toEqual(
      ["ws-A"],
    );

    // Clearing the query brings it straight back, unchanged.
    store.workspaceSearchQuery = "";
    await nextTick();
    expect(surfaceKeys()).toEqual(["ws-B:worker"]);
  });

  it("clicking a row emits 'activate' (the mobile-drawer chain) and navigates without acknowledging anything", async () => {
    const store = useAppStore();
    const notifStore = useNotificationStore();
    store.payload = withAgents(makePayload());
    const inGrid = vi.fn().mockResolvedValue(undefined);
    const view = vi.fn().mockResolvedValue(undefined);
    (store as AnyApi).activateWorkspaceInGrid = inGrid;
    (store as AnyApi).activateView = view;
    const setState = vi.spyOn(notifStore, "setState");
    const clearOnBackend = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(SidebarPanel);
    await wrapper.get('.running-agents [data-role="activity-node-row"]').trigger("click");
    await flushPromises();

    // App.vue listens to this emit and closes the mobile drawer.
    expect(wrapper.emitted("activate")?.[0]).toEqual(["ws-B"]);
    expect(inGrid).toHaveBeenCalledWith("ws-B");
    expect(view).toHaveBeenCalledWith("ws-B:worker");
    expect(setState).not.toHaveBeenCalled();
    expect(clearOnBackend).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// V3 review, §2 — hit-target stability
//
// While the user is aiming at the workspace list, no BACKGROUND update may
// change which rows exist in the two dynamic surfaces, in what order, or how
// tall the sections are. Explicit user commands are never deferred.
// ---------------------------------------------------------------------------

describe("SidebarPanel — interaction lock", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;
  const GRACE_MS = 500;

  function recentPayload(overrides: AnyApi = {}): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      ...overrides,
    });
  }

  function taskWs(id: string, name: string, startedAt: number, extra: AnyApi = {}): AnyApi {
    return {
      id,
      name,
      cwd: `/${id}`,
      icon: "T",
      color: "#fff",
      profileId: "default",
      kind: "task",
      panels: [
        { id: "worker", title: "Worker Claude" },
        { id: "judge", title: "Judge Codex" },
      ],
      task: {
        taskId: `t-${id}`,
        state: "running",
        workerPanelId: "worker",
        judgePanelId: "judge",
        startedAt,
        totalPausedMs: 0,
        pausedAt: null,
        finishedAt: null,
      },
      ...extra,
    };
  }

  function agentKeys(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('.running-agents [data-role="activity-node-row"]')
      .map((r: AnyApi) => r.attributes("data-row-key"));
  }

  function recentIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('.recent-shortcuts [data-role="activity-node-row"]')
      .map((r: AnyApi) => r.attributes("data-workspace-id"));
  }

  /** Enter the list with the pointer — the desktop aiming gesture. */
  async function pointerEnter(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
  }

  async function pointerLeave(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerleave");
  }

  it("a task finishing under the pointer leaves both rows and the section height in place", async () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = [taskWs("ws-1", "One", now - 2 * MINUTE), taskWs("ws-2", "Two", now - MINUTE)];
    const running = (states: AnyApi): StatePayload =>
      ({ ...makePayload({ workspaces }), taskRunner: states }) as AnyApi;

    store.payload = running({
      "ws-1": { state: "running", startedAt: now - 2 * MINUTE },
      "ws-2": { state: "running", startedAt: now - MINUTE },
    });
    const wrapper = mount(SidebarPanel);
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker", "ws-2:worker"]);

    // The user aims at the second row, and the FIRST one finishes.
    await pointerEnter(wrapper);
    store.payload = running({
      "ws-1": { state: "completed", startedAt: now - 2 * MINUTE },
      "ws-2": { state: "running", startedAt: now - MINUTE },
    });
    await nextTick();

    // Both rows are still there, in the same order, so nothing moved.
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker", "ws-2:worker"]);
    expect(wrapper.get(".running-agents__title").text()).toContain("Running (2)");
  });

  it("a new task started during the lock is not inserted", async () => {
    const store = useAppStore();
    const now = Date.now();
    const one = taskWs("ws-1", "One", now - 2 * MINUTE);
    const two = taskWs("ws-2", "Two", now - MINUTE);

    store.payload = { ...makePayload({ workspaces: [one] }), taskRunner: { "ws-1": { state: "running" } } } as AnyApi;
    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

    store.payload = {
      ...makePayload({ workspaces: [one, two] }),
      taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
    } as AnyApi;
    await nextTick();

    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);
    expect(wrapper.get(".running-agents__title").text()).toContain("Running (1)");
  });

  it("the pending snapshot applies exactly once, after the grace interval", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const one = taskWs("ws-1", "One", now - 2 * MINUTE);
      const two = taskWs("ws-2", "Two", now - MINUTE);
      store.payload = { ...makePayload({ workspaces: [one] }), taskRunner: { "ws-1": { state: "running" } } } as AnyApi;

      const wrapper = mount(SidebarPanel);
      await pointerEnter(wrapper);
      store.payload = {
        ...makePayload({ workspaces: [one, two] }),
        taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
      } as AnyApi;
      await nextTick();
      expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

      // Leaving starts the grace — still frozen while it runs.
      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS - 100);
      await nextTick();
      expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

      await vi.advanceTimersByTimeAsync(200);
      await nextTick();
      expect(agentKeys(wrapper)).toEqual(["ws-1:worker", "ws-2:worker"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pointer that comes back during the grace keeps the projection frozen", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const one = taskWs("ws-1", "One", now - 2 * MINUTE);
      const two = taskWs("ws-2", "Two", now - MINUTE);
      store.payload = { ...makePayload({ workspaces: [one] }), taskRunner: { "ws-1": { state: "running" } } } as AnyApi;

      const wrapper = mount(SidebarPanel);
      await pointerEnter(wrapper);
      store.payload = {
        ...makePayload({ workspaces: [one, two] }),
        taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
      } as AnyApi;
      await nextTick();

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(200);
      await pointerEnter(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS * 2);
      await nextTick();

      // The re-entry cancelled the unlock: still exactly one row.
      expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("focus inside the list holds the lock with no pointer at all", async () => {
    const store = useAppStore();
    const now = Date.now();
    const one = taskWs("ws-1", "One", now - 2 * MINUTE);
    const two = taskWs("ws-2", "Two", now - MINUTE);
    store.payload = { ...makePayload({ workspaces: [one] }), taskRunner: { "ws-1": { state: "running" } } } as AnyApi;

    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    const list = wrapper.get('[data-role="workspace-list"]');
    const row = wrapper.get('.running-agents [data-role="activity-node-row"]');
    await list.trigger("focusin");

    store.payload = {
      ...makePayload({ workspaces: [one, two] }),
      taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
    } as AnyApi;
    await nextTick();
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

    // Moving focus BETWEEN two rows inside the list must not unlock either.
    await list.trigger("focusout", { relatedTarget: row.element });
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

    wrapper.unmount();
  });

  it("an open mobile drawer keeps the same membership and order until it closes", async () => {
    const store = useAppStore();
    const now = Date.now();
    const one = taskWs("ws-1", "One", now - 2 * MINUTE);
    const two = taskWs("ws-2", "Two", now - MINUTE);
    store.payload = { ...makePayload({ workspaces: [one] }), taskRunner: { "ws-1": { state: "running" } } } as AnyApi;

    const wrapper = mount(SidebarPanel, { props: { drawerOpen: true } });
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

    store.payload = {
      ...makePayload({ workspaces: [one, two] }),
      taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
    } as AnyApi;
    await nextTick();
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);

    // App.vue closes the drawer on activation; only then does the pending
    // state land.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- setProps' inferred type drops optional props
    await wrapper.setProps({ drawerOpen: false } as any);
    await nextTick();
    expect(agentKeys(wrapper)).toEqual(["ws-1:worker", "ws-2:worker"]);
  });

  it("explicit Show more and collapse still work immediately while locked", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: Array.from({ length: 8 }, (_, i) => ({
        id: `ws-${i}`,
        name: `Workspace ${i}`,
        cwd: `/w${i}`,
        panels: [],
        icon: "W",
        color: "#fff",
        profileId: "default",
        lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
      })),
    });

    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    expect(recentIds(wrapper)).toHaveLength(7);

    // The lock holds back BACKGROUND reflow, never a command the user gave.
    await wrapper.get('[data-role="recent-shortcuts-more"]').trigger("click");
    expect(recentIds(wrapper)).toHaveLength(8);

    await wrapper.get(".recent-shortcuts__toggle").trigger("click");
    expect(recentIds(wrapper)).toEqual([]);
  });

  it("a search typed while the pointer rests on the list suppresses the shortcuts at once", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: BASE_WORKSPACES.map((ws, i) => ({
        ...ws,
        lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
      })),
    });

    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    expect(recentIds(wrapper)).toHaveLength(4);

    // The user typed: an explicit command, not a background update. Deferring
    // it would leave the stale shortcut list beside the filtered tree — two
    // answers to one query.
    store.workspaceSearchQuery = "alpha";
    await nextTick();

    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    expect(recentIds(wrapper)).toEqual([]);

    // Clearing it brings them straight back, still locked and still stable.
    store.workspaceSearchQuery = "";
    await nextTick();
    expect(recentIds(wrapper)).toHaveLength(4);
  });

  it("toggling the star filter while locked applies immediately", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { ...BASE_WORKSPACES[0], starred: true, lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
        { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
      ],
    });

    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);

    store.starFilterActive = true;
    await nextTick();
    expect(recentIds(wrapper)).toEqual(["ws-A"]);

    store.starFilterActive = false;
    await nextTick();
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
  });

  it("a user command re-freezes from the live state, so it lands on a coherent list", async () => {
    const store = useAppStore();
    const now = Date.now();
    const two = (extra: AnyApi[] = []): AnyApi[] => [
      { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
      { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
      ...extra,
    ];

    store.payload = recentPayload({ workspaces: two() });
    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);

    // A background stamp arrives on a THIRD workspace — held back…
    store.payload = recentPayload({
      workspaces: two([{ ...BASE_WORKSPACES[2], lastWorkedAt: new Date(now).toISOString() }]),
    });
    await nextTick();
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);

    // …until the user's own command re-freezes the surface. A filter applied to
    // a stale set would answer nothing useful, so the re-freeze re-reads the
    // live rows and the pending arrival lands with it. That is the right
    // trade-off: the user just asked for a reflow, so no click target is being
    // pulled out from under a gesture they did not expect to change.
    store.starFilterActive = true;
    await nextTick();
    expect(recentIds(wrapper)).toEqual([]);

    store.starFilterActive = false;
    await nextTick();
    expect(recentIds(wrapper)).toEqual(["ws-C", "ws-B", "ws-A"]);
  });

  it("a lastWorkedAt change during the lock updates the time but never the order", async () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = (bumpedAt: number): AnyApi[] => [
      { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(bumpedAt).toISOString() },
      { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
    ];

    store.payload = recentPayload({ workspaces: workspaces(now - 10 * MINUTE) });
    const wrapper = mount(SidebarPanel);
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
    expect(wrapper.findAll(".activity-row__trailing").map((a) => a.text())).toEqual(["1m", "10m"]);

    await pointerEnter(wrapper);
    // ws-A is worked in again — it would sort FIRST if the order were live.
    store.payload = recentPayload({ workspaces: workspaces(now) });
    await nextTick();

    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
    // …but its own timestamp did refresh inside the row it already occupies.
    expect(wrapper.findAll(".activity-row__trailing").map((a) => a.text())).toEqual(["1m", "now"]);
  });

  it("attention, active and grid state still update on an already-presented key", async () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = [
      { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
      { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
    ];

    store.payload = recentPayload({ workspaces });
    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
    // The fixture starts on ws-A, so the SECOND card is the active one.
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]')[0].classes()).not.toContain(
      "activity-row--active",
    );

    // A background alert lands on ws-A, ws-B becomes active and gets pinned to
    // a grid slot. None of that may change membership, order — or the height,
    // which is why these are all in-row tints rather than extra rows.
    store.payload = {
      ...recentPayload({
        workspaces,
        activeWorkspaceId: "ws-B",
        windowSlots: [
          {
            id: "win-test",
            profileId: "default",
            activeWorkspaceId: "ws-B",
            workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-B", null] },
          },
        ],
      }),
      attention: {
        sessions: {},
        byWorkspace: { "ws-A": { count: 2, latestAt: new Date(now).toISOString(), alerts: [{}, {}] } },
      },
    } as AnyApi;
    addWorkspaceRequests("ws-A", 2);
    await nextTick();

    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
    const rows = wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
    expect(rows[0].classes()).toContain("activity-row--active");
    expect(rows[0].classes()).toContain("activity-row--in-grid");
    expect(rows[0].get(".activity-row__slot").text()).toBe("1");
    expect(rows[1].classes()).not.toContain("activity-row--active");
    expect(rows[1].classes()).toContain("activity-row--attention");
    expect(rows[1].get(".activity-row__attention-count").text()).toBe("2");
  });

  it("the elapsed keeps ticking on a locked RUNNING row", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const one = taskWs("ws-1", "One", now - 5 * MINUTE);
      store.payload = {
        ...makePayload({ workspaces: [one] }),
        taskRunner: { "ws-1": { state: "running", startedAt: now - 5 * MINUTE } },
      } as AnyApi;

      const wrapper = mount(SidebarPanel);
      await pointerEnter(wrapper);
      expect(wrapper.get(".running-agents .activity-row__trailing").text()).toBe("5m");

      // Time is not layout: the row keeps its size, so the clock may advance.
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      await nextTick();

      expect(agentKeys(wrapper)).toEqual(["ws-1:worker"]);
      expect(wrapper.get(".running-agents .activity-row__trailing").text()).toBe("15m");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an item crossing the 24h boundary during the lock is not removed", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      store.payload = recentPayload({
        workspaces: [
          { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - (24 * 60 - 1) * MINUTE).toISOString() },
          { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
        ],
      });

      const wrapper = mount(SidebarPanel);
      expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);

      await pointerEnter(wrapper);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await nextTick();

      // Still two rows: the aged-out one holds its place under the pointer.
      expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
      expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(2)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hard delete during the lock becomes an inert placeholder in the same slot", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
        { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
      ],
    });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);

    await pointerEnter(wrapper);
    // ws-B is deleted outright.
    store.payload = recentPayload({
      workspaces: [{ ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }],
    });
    await nextTick();

    // The slot is held, so ws-A did not move up — but the placeholder is inert.
    expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);
    const rows = wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
    expect(rows[0].classes()).toContain("activity-row--missing");
    expect(rows[0].attributes("disabled")).toBeDefined();
    expect(rows[1].classes()).not.toContain("activity-row--missing");

    await rows[0].trigger("click");
    await flushPromises();
    expect(activate).not.toHaveBeenCalled();
  });

  it("a deleted RUNNING host becomes an inert placeholder that cannot navigate", async () => {
    const store = useAppStore();
    const now = Date.now();
    const one = taskWs("ws-1", "One", now - 2 * MINUTE);
    const two = taskWs("ws-2", "Two", now - MINUTE);
    const inGrid = vi.fn().mockResolvedValue(undefined);
    (store as AnyApi).activateWorkspaceInGrid = inGrid;

    store.payload = {
      ...makePayload({ workspaces: [one, two] }),
      taskRunner: { "ws-1": { state: "running" }, "ws-2": { state: "running" } },
    } as AnyApi;
    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);

    store.payload = { ...makePayload({ workspaces: [two] }), taskRunner: { "ws-2": { state: "running" } } } as AnyApi;
    await nextTick();

    expect(agentKeys(wrapper)).toEqual(["ws-1:worker", "ws-2:worker"]);
    const rows = wrapper.findAll('.running-agents [data-role="activity-node-row"]');
    expect(rows[0].classes()).toContain("activity-row--missing");
    expect(rows[0].attributes("disabled")).toBeDefined();

    await rows[0].trigger("click");
    await flushPromises();
    expect(inGrid).not.toHaveBeenCalled();
  });

  it("the canonical tree is not frozen — it never reflowed on status changes anyway", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: BASE_WORKSPACES });

    const wrapper = mount(SidebarPanel);
    await pointerEnter(wrapper);
    const treeIds = (): string[] =>
      wrapper
        .findAll('[data-role="workspace-list"] > .workspace-card[data-workspace-id]')
        .map((c: AnyApi) => c.attributes("data-workspace-id"));
    expect(treeIds()).toEqual(["ws-A", "ws-B", "ws-C", "ws-D"]);

    // A workspace really is added: the tree is the complete list, always.
    store.payload = makePayload({
      workspaces: [
        ...BASE_WORKSPACES,
        { id: "ws-E", name: "Epsilon", cwd: "/e", panels: [], icon: "E", color: "#fff", profileId: "default" },
      ],
    });
    await nextTick();

    expect(treeIds()).toEqual(["ws-A", "ws-B", "ws-C", "ws-D", "ws-E"]);
  });

  it("no layout animation wraps the dynamic surfaces", () => {
    const store = useAppStore();
    store.payload = { ...makePayload(), taskRunner: {} } as AnyApi;
    const wrapper = mount(SidebarPanel);

    // A TransitionGroup would reintroduce exactly the moving target the lock
    // exists to prevent, so neither surface may be wrapped in one.
    expect(wrapper.find('[data-role="workspace-list"] transition-group').exists()).toBe(false);
    expect(wrapper.html()).not.toContain("v-move");
  });
});

// ---------------------------------------------------------------------------
// V3 review, §3 — the recent shortcut as a contextual card
//
// The card must feel like a lighter version of the familiar WorkspaceCard, and
// its identity data must come from the ONE canonical card mapping, while the
// list itself stays strictly time-ordered and never becomes a second tree.
// ---------------------------------------------------------------------------

describe("SidebarPanel — hierarchical recent entries", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;

  function recentPayload(overrides: AnyApi = {}): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      ...overrides,
    });
  }

  function entries(wrapper: AnyApi): AnyApi[] {
    return wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
  }

  function cards(wrapper: AnyApi): AnyApi[] {
    return wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
  }

  function cardIds(wrapper: AnyApi): string[] {
    return entries(wrapper).map((e: AnyApi) => e.attributes("data-workspace-id"));
  }

  /** root → child → grandchild, each worked in at a different time. */
  function nestedChain(now: number): AnyApi[] {
    return [
      {
        id: "ws-root",
        name: "strideterm",
        cwd: "/root",
        panels: [],
        icon: "S",
        color: "#112233",
        profileId: "default",
        lastWorkedAt: new Date(now - 4 * MINUTE).toISOString(),
      },
      {
        id: "ws-child",
        name: "mobile",
        cwd: "/root/mobile",
        panels: [],
        icon: "M",
        color: "#445566",
        profileId: "default",
        quickfix: { parentWorkspaceId: "ws-root" },
        lastWorkedAt: new Date(now - MINUTE).toISOString(),
      },
      {
        id: "ws-grandchild",
        name: "mobile-fix",
        cwd: "/root/mobile/fix",
        panels: [],
        icon: "F",
        color: "#778899",
        profileId: "default",
        quickfix: { parentWorkspaceId: "ws-child" },
        lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
      },
    ];
  }

  // V5 review, §"P1 UX — per-result ancestry přímo vytváří duplicitní Azure
  // větev". Connected results are ONE cluster: each workspace drawn exactly
  // once, indented inside the cluster's own border, never as a second copy of
  // a branch already on screen.
  it("connected results share one cluster, each workspace drawn exactly once", () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: nestedChain(Date.now()) });

    const wrapper = mount(SidebarPanel);

    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-cluster"]')).toHaveLength(1);
    expect(cardIds(wrapper)).toEqual(["ws-root", "ws-child", "ws-grandchild"]);
    // No name appears twice anywhere in the section.
    expect(new Set(cardIds(wrapper)).size).toBe(3);
    // The indent is the row's own depth INSIDE the cluster — no free
    // `margin-left` that could bridge two neighbouring results.
    expect(entries(wrapper).map((e: AnyApi) => e.attributes("data-depth"))).toEqual(["0", "1", "2"]);
    for (const entry of entries(wrapper)) expect(entry.attributes("style")).not.toContain("margin-left");
    // The colour comes from the canonical card mapping, not from a second
    // derivation — so the shortcut and the tree card share an accent.
    const child = entries(wrapper)[cardIds(wrapper).indexOf("ws-child")];
    expect(child.attributes("style")).toContain("--accent: #445566");
    // Every result is a full row with its own time; a recent parent is an
    // activity node, never a context copy of itself.
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]')).toHaveLength(0);
  });

  // The screenshot case, stated as a DOM invariant: `Azure DevOps` and its two
  // recent descendants form ONE cluster with each identity drawn once, not two
  // blocks repeating the same branch.
  it("the Azure case: a recent PR and its recent task make one deduplicated cluster", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { id: "ws-az", name: "Azure DevOps", cwd: "/az", panels: [], icon: "AZ", color: "#fff", profileId: "default" },
        {
          id: "ws-pr",
          name: "orders PR #30746",
          cwd: "/pr",
          panels: [],
          icon: "AZ",
          color: "#fff",
          profileId: "default",
          review: { checkout: { mode: "managed-worktree" }, parentWorkspaceId: "ws-az" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
        {
          id: "ws-task",
          name: "pr-30746",
          cwd: "/pr/t",
          panels: [],
          icon: "BOT",
          color: "#fff",
          profileId: "default",
          task: { parentWorkspaceId: "ws-pr" },
          lastWorkedAt: new Date(now - 10 * 1000).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);

    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-cluster"]')).toHaveLength(1);
    const contexts = wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]');
    // `Azure DevOps` is not itself recent, so it appears ONCE, as context.
    expect(contexts).toHaveLength(1);
    expect(contexts[0].attributes("data-workspace-id")).toBe("ws-az");
    // Both recent workspaces keep their own row and their own time; the shared
    // provider context is not repeated and gets no time of its own.
    expect(cardIds(wrapper)).toEqual(["ws-pr", "ws-task"]);
    expect(contexts[0].find(".activity-row__trailing").exists()).toBe(false);
    expect(wrapper.findAll(".recent-shortcuts .activity-row__trailing").map((a: AnyApi) => a.text())).toEqual([
      "1m",
      "now",
    ]);
  });

  it("a recent ancestor becomes an activity node instead of gaining a context copy", () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = nestedChain(now);
    store.payload = recentPayload({ workspaces });

    const wrapper = mount(SidebarPanel);

    // `ws-root` is recent, so it is the cluster's first ACTIVITY row — there is
    // no `strideterm` context row above it.
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]')).toHaveLength(0);
    expect(entries(wrapper)[0].attributes("data-workspace-id")).toBe("ws-root");
    expect(entries(wrapper)[0].find(".activity-row__trailing").text()).toBe("4m");
  });

  it("a top-level workspace gets one plain row with no context above it", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({ workspaces: nestedChain(now) });

    const wrapper = mount(SidebarPanel);
    const root = entries(wrapper)[cardIds(wrapper).indexOf("ws-root")];

    expect(root.attributes("data-depth")).toBe("0");
    // The row's second line still exists (equal height) and carries the same
    // short summary the tree card shows for a workspace with no git snapshot.
    expect(root.get(".activity-row__summary").text()).toBe("0 tabs");
  });

  // V5 acceptance: the parent context is not a recent result, so it cannot
  // consume a slot in the default seven and is never in the count.
  it("a parent context is never counted as a recent result", () => {
    const store = useAppStore();
    const now = Date.now();
    // Two unrelated branches, each with a NON-recent parent, so both draw a
    // context row that must stay out of the count.
    store.payload = recentPayload({
      workspaces: [
        { id: "p1", name: "Parent one", cwd: "/1", panels: [], icon: "P", color: "#fff", profileId: "default" },
        { id: "p2", name: "Parent two", cwd: "/2", panels: [], icon: "P", color: "#fff", profileId: "default" },
        {
          id: "c1",
          name: "Child one",
          cwd: "/1/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "p1" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
        {
          id: "c2",
          name: "Child two",
          cwd: "/2/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "p2" },
          lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);

    expect(cardIds(wrapper)).toEqual(["c1", "c2"]);
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]')).toHaveLength(2);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(2)");
  });

  // The original screenshot case, stated as a DOM invariant: an unrelated
  // time-neighbour never lends its box to a nested result.
  it("two unrelated branches are two clusters with a clear boundary", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        {
          id: "ws-stash",
          name: "teststash",
          cwd: "/stash",
          panels: [],
          icon: "T",
          color: "#aa1111",
          profileId: "default",
          lastWorkedAt: new Date(now).toISOString(),
        },
        { id: "ws-root", name: "strideterm", cwd: "/r", panels: [], icon: "S", color: "#112233", profileId: "default" },
        {
          id: "ws-child",
          name: "strideterm / mobile",
          cwd: "/r/m",
          panels: [],
          icon: "M",
          color: "#445566",
          profileId: "default",
          quickfix: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now - 2 * 60 * MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);
    expect(cardIds(wrapper)).toEqual(["ws-stash", "ws-child"]);

    const clusters = wrapper.findAll('.recent-shortcuts [data-role="activity-cluster"]');
    expect(clusters).toHaveLength(2);
    // `teststash` is a cluster of its own and holds nothing else.
    expect(clusters[0].findAll('[data-role="activity-node-row"]')).toHaveLength(1);
    expect(clusters[0].find('[data-workspace-id="ws-child"]').exists()).toBe(false);
    // The child sits in its OWN cluster, under a `strideterm` context row —
    // never under `teststash`.
    const context = clusters[1].get('[data-role="activity-context-row"]');
    expect(context.attributes("data-workspace-id")).toBe("ws-root");
    expect(context.get(".activity-row__label").text()).toBe("strideterm");
    expect(clusters[1].get('[data-role="activity-node-row"]').attributes("data-workspace-id")).toBe("ws-child");
  });

  // V4 §"Pravidla komponenty" 8 / acceptance: recent uses the SAME visual
  // identity as ALL WORKSPACES and only removes the management surface.
  it("root and nested cards wear the same badge, accent and summary as their tree cards", () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: nestedChain(Date.now()) });

    const wrapper = mount(SidebarPanel);

    for (const [id, color, icon] of [
      ["ws-root", "#112233", "S"],
      ["ws-child", "#445566", "M"],
    ] as const) {
      const card = cards(wrapper)[cardIds(wrapper).indexOf(id)];
      const treeCard = wrapper.findAll(`.workspace-card[data-workspace-id="${id}"]`)[0];

      expect(card.attributes("style")).toContain(`--accent: ${color}`);
      expect(treeCard.attributes("style")).toContain(`--accent: ${color}`);
      expect(card.get(".activity-row__badge").text()).toContain(icon);
      expect(treeCard.get(".workspace-card__badge").text()).toContain(icon);
      // Same short summary text, from the one canonical card mapping.
      expect(card.get(".activity-row__summary").text()).toBe(treeCard.get(".workspace-card__summary").text());
    }
  });

  // V5 review, §1: inside a cluster HIERARCHY wins — parent before child — and
  // the clusters themselves stay ordered by their newest activity. Time is
  // still on every row; branch coherence is worth more than a flat interleave.
  it("clusters are time-ordered, but inside one the parent comes before its child", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        ...nestedChain(now),
        {
          id: "ws-other",
          name: "unrelated",
          cwd: "/o",
          panels: [],
          icon: "O",
          color: "#fff",
          profileId: "default",
          lastWorkedAt: new Date(now - 3 * MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);

    // The strideterm cluster's newest member is 1m old, so it comes first even
    // though its own root was worked in 4m ago; `unrelated` (3m) follows.
    expect(cardIds(wrapper)).toEqual(["ws-root", "ws-child", "ws-grandchild", "ws-other"]);
    expect(wrapper.findAll(".recent-shortcuts .activity-row__trailing").map((a: AnyApi) => a.text())).toEqual([
      "4m",
      "1m",
      "2m",
      "3m",
    ]);
  });

  it("sibling branches inside a cluster are ordered by their own newest activity", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { id: "root", name: "Root", cwd: "/r", panels: [], icon: "R", color: "#fff", profileId: "default" },
        {
          id: "older",
          name: "Older branch",
          cwd: "/r/a",
          panels: [],
          icon: "A",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "root" },
          lastWorkedAt: new Date(now - 9 * MINUTE).toISOString(),
        },
        {
          id: "newer",
          name: "Newer branch",
          cwd: "/r/b",
          panels: [],
          icon: "B",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "root" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);

    expect(cardIds(wrapper)).toEqual(["newer", "older"]);
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-cluster"]')).toHaveLength(1);
  });

  it("the limit counts recent workspaces only — added context never uses a slot", () => {
    const store = useAppStore();
    const now = Date.now();
    // Eight recent LEAVES, each under its own non-recent parent: the ancestor
    // closure adds eight context rows, and none of them may cost a slot.
    const workspaces = Array.from({ length: 8 }, (_, i) => [
      { id: `p-${i}`, name: `Parent ${i}`, cwd: `/p${i}`, panels: [], icon: "P", color: "#fff", profileId: "default" },
      {
        id: `ws-${i}`,
        name: `Level ${i}`,
        cwd: `/p${i}/c`,
        panels: [],
        icon: "L",
        color: "#fff",
        profileId: "default",
        quickfix: { parentWorkspaceId: `p-${i}` },
        lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
      },
    ]).flat();
    store.payload = recentPayload({ workspaces });

    const wrapper = mount(SidebarPanel);

    expect(cardIds(wrapper)).toHaveLength(7);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(8)");
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show 1 more");
    // Seven RESULTS — plus the seven parent context rows they need, which are
    // not results and never push the eighth workspace out.
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]')).toHaveLength(7);

    // `Show more` widens the ACTIVITY set and the forest is rebuilt from it.
    (wrapper.get('[data-role="recent-shortcuts-more"]').element as HTMLElement).click();
    return nextTick().then(() => {
      expect(cardIds(wrapper)).toHaveLength(8);
      expect(wrapper.findAll('.recent-shortcuts [data-role="activity-context-row"]')).toHaveLength(8);
    });
  });

  it("a card carries no star, menu, task control, order index or drag handle", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [{ ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - MINUTE).toISOString() }],
    });
    const reorder = vi.spyOn(store, "reorderWorkspaces").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    const card = cards(wrapper)[0];

    expect(card.findAll("button")).toHaveLength(0); // the card IS the button
    expect(card.find(".workspace-card__star").exists()).toBe(false);
    expect(card.find(".workspace-card__action").exists()).toBe(false);
    expect(card.find(".workspace-card__index").exists()).toBe(false);
    expect(card.attributes("draggable")).toBeUndefined();

    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: () => {},
      getData: () => "",
    };
    await card.trigger("dragstart", { dataTransfer });
    await card.trigger("drop", { dataTransfer, clientY: 0 });
    await flushPromises();
    expect(reorder).not.toHaveBeenCalled();
  });

  it("clicking a card activates its workspace, and so does Enter", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [{ ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - MINUTE).toISOString() }],
    });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    await cards(wrapper)[0].trigger("click");
    await flushPromises();

    expect(activate).toHaveBeenCalledWith("ws-A");
    // A native <button> converts Enter into a click, so the same handler runs.
    expect(cards(wrapper)[0].element.tagName).toBe("BUTTON");
  });

  it("the accessible name and the tooltip carry the full path and the relative time", () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: nestedChain(Date.now()) });

    const wrapper = mount(SidebarPanel);
    const grandchild = cards(wrapper)[cardIds(wrapper).indexOf("ws-grandchild")];
    const label = grandchild.attributes("aria-label")!;

    expect(label).toContain("strideterm › mobile › mobile-fix");
    expect(label).toContain("2m ago");
    expect(grandchild.attributes("title")).toBe(label);
  });

  it("the name and the time survive a narrow sidebar; only the path may be clipped", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        {
          id: "ws-p",
          name: "A very long parent workspace name",
          cwd: "/p",
          panels: [],
          icon: "P",
          color: "#fff",
          profileId: "default",
        },
        {
          id: "ws-c",
          name: "AAAAAAAAAAAAtest - test",
          cwd: "/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "ws-p" },
          lastWorkedAt: new Date(now - 4 * MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);
    const card = cards(wrapper)[0];

    // Name and time are always fully rendered in the DOM; the LABEL is the
    // element CSS is allowed to ellipsise (see sidebar.css), and the
    // untruncated path is still reachable through the accessible name and the
    // context row's own tooltip.
    expect(card.get(".activity-row__label").text()).toBe("AAAAAAAAAAAAtest - test");
    expect(card.get(".activity-row__trailing").text()).toBe("4m");
    const context = wrapper.get('.recent-shortcuts [data-role="activity-context-row"]');
    expect(context.get(".activity-row__label").text()).toBe("A very long parent workspace name");
    expect(context.attributes("title")).toContain("A very long parent workspace name");
    expect(card.attributes("aria-label")).toContain("A very long parent workspace name › AAAAAAAAAAAAtest - test");
  });

  it("search and the collapsed strip still fall back to the single canonical tree", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: BASE_WORKSPACES.map((ws, i) => ({
        ...ws,
        lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
      })),
    });

    const wrapper = mount(SidebarPanel);
    expect(cardIds(wrapper)).toHaveLength(4);

    store.workspaceSearchQuery = "alpha";
    await nextTick();
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);

    store.workspaceSearchQuery = "";
    store.sidebarCollapsed = true;
    await nextTick();
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
  });
});

describe("SidebarPanel — the tree recedes behind the recent work", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  /** ws-A is active, ws-B recent; `extra` patches single workspaces. */
  function payload(viewMode: string, overrides: AnyApi = {}, extra: Record<string, AnyApi> = {}): StatePayload {
    const patches: Record<string, AnyApi> = { "ws-B": { lastWorkedAt: new Date().toISOString() }, ...extra };
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: viewMode }],
      workspaces: BASE_WORKSPACES.map((ws) => ({ ...ws, ...patches[ws.id] })),
      ...overrides,
    });
  }

  function recededIds(wrapper: AnyApi): string[] {
    return wrapper.findAll(".workspace-card--receded").map((c: AnyApi) => c.attributes("data-workspace-id"));
  }

  const RUNNING_TASK = {
    kind: "task",
    panels: [
      { id: "worker", title: "Worker Claude" },
      { id: "judge", title: "Judge Codex" },
    ],
    task: {
      taskId: "t-1",
      state: "running",
      workerPanelId: "worker",
      judgePanelId: "judge",
      startedAt: Date.now(),
      totalPausedMs: 0,
      pausedAt: null,
      finishedAt: null,
    },
  };

  it("fades only the cards that are neither recent nor active", () => {
    useAppStore().payload = payload("recent");
    expect(recededIds(mount(SidebarPanel))).toEqual(["ws-C", "ws-D"]);
  });

  it("keeps a card that asks for attention at full strength", () => {
    useAppStore().payload = payload("recent");
    addWorkspaceRequests("ws-C", 1);
    expect(recededIds(mount(SidebarPanel))).toEqual(["ws-D"]);
  });

  it("keeps a running task at full strength, even when it is the only current work", () => {
    useAppStore().payload = {
      ...payload("recent", {}, { "ws-B": {}, "ws-C": RUNNING_TASK }),
      taskRunner: { "ws-C": { state: "running" } },
    } as AnyApi;
    expect(recededIds(mount(SidebarPanel))).toEqual(["ws-B", "ws-D"]);
  });

  it("leaves grid cards to their own ghost dim", () => {
    useAppStore().payload = payload("recent", {
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-C"] },
    });
    expect(recededIds(mount(SidebarPanel))).toEqual(["ws-D"]);
  });

  it("fades nothing in the plain tree, with no recent work, during a search or in the icon strip", async () => {
    const store = useAppStore();
    store.payload = payload("tree");
    const wrapper = mount(SidebarPanel);
    expect(recededIds(wrapper)).toEqual([]);

    store.payload = payload("recent", {}, { "ws-B": {} });
    await nextTick();
    expect(recededIds(wrapper)).toEqual([]);

    store.payload = payload("recent");
    await nextTick();
    expect(recededIds(wrapper)).toEqual(["ws-C", "ws-D"]);

    store.workspaceSearchQuery = "a";
    await nextTick();
    expect(recededIds(wrapper)).toEqual([]);

    store.workspaceSearchQuery = "";
    store.sidebarCollapsed = true;
    await nextTick();
    expect(recededIds(wrapper)).toEqual([]);
  });
});
