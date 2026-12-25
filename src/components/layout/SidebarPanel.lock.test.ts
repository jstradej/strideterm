import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import SidebarPanel from "./SidebarPanel.vue";
import { useAppStore } from "../../stores/app.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import { apiKey } from "../../types/keys.js";
import {
  registerSidebarPanelHooks,
  type AnyApi,
  makePayload,
  addWorkspaceRequests,
} from "../../../test/helpers/SidebarPanel-harness.js";

registerSidebarPanelHooks();

// ---------------------------------------------------------------------------
// V4 review, §"P2" (three findings) — the lock has to hold the ROW, not just
// its slot in the list: the same key must keep its structure, its geometry and
// its navigation target. And the two commands that were still being deferred —
// switching the active profile and starring/unstarring a workspace — are
// explicit user actions and must land at once.
// ---------------------------------------------------------------------------

describe("SidebarPanel — V4 lock: structure, target and explicit commands", () => {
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

  function entries(wrapper: AnyApi): AnyApi[] {
    return wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
  }

  function recentIds(wrapper: AnyApi): string[] {
    return entries(wrapper).map((r: AnyApi) => r.attributes("data-workspace-id"));
  }

  async function pointerEnter(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
  }

  async function pointerLeave(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerleave");
  }

  function ws(id: string, name: string, extra: AnyApi = {}): AnyApi {
    return { id, name, cwd: `/${id}`, panels: [], icon: id[3] || "W", color: "#fff", profileId: "default", ...extra };
  }

  // V5 review, §2 (last bullets): the lock holds the whole FOREST — cluster
  // membership, each node's role, the parent-child edges, the order and every
  // navigation target — not just a list of keys. A background reparent must
  // not restructure the cluster the pointer is aimed at.
  it("a background reparent leaves the cluster, its context row and its target alone", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const child = (parentId: string): AnyApi =>
        ws("ws-child", "Child", {
          quickfix: { parentWorkspaceId: parentId },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        });

      const contextOf = (wrapper: AnyApi): AnyApi =>
        wrapper.get('.recent-shortcuts [data-role="activity-context-row"]');

      store.payload = recentPayload({ workspaces: [ws("ws-root", "Root"), ws("ws-other", "Other"), child("ws-root")] });
      const wrapper = mount(SidebarPanel);
      expect(contextOf(wrapper).attributes("data-workspace-id")).toBe("ws-root");

      await pointerEnter(wrapper);
      // The child is reparented in the background. (The rename of the OTHER
      // workspace is what makes the payload visible to the sidebar at all —
      // `filteredWorkspaces` memoises on name/icon/colour/lastWorkedAt.)
      store.payload = recentPayload({
        workspaces: [ws("ws-root", "Root"), ws("ws-other", "Other renamed"), child("ws-other")],
      });
      await nextTick();

      // Same cluster, same context row, same target — the edge under the
      // pointer did not move.
      expect(contextOf(wrapper).attributes("data-workspace-id")).toBe("ws-root");
      expect(contextOf(wrapper).get(".activity-row__label").text()).toBe("Root");
      expect(recentIds(wrapper)).toEqual(["ws-child"]);

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 50);
      await nextTick();

      expect(contextOf(wrapper).attributes("data-workspace-id")).toBe("ws-other");
      expect(contextOf(wrapper).get(".activity-row__label").text()).toBe("Other renamed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rename during the lock does not re-wrap the row under the pointer", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const named = (name: string): AnyApi[] => [
        ws("ws-a", name, { lastWorkedAt: new Date(now - MINUTE).toISOString() }),
      ];

      store.payload = recentPayload({ workspaces: named("Short") });
      const wrapper = mount(SidebarPanel);
      await pointerEnter(wrapper);

      store.payload = recentPayload({ workspaces: named("A dramatically longer workspace name that wraps") });
      await nextTick();
      expect(wrapper.get(".activity-row__label").text()).toBe("Short");

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 50);
      await nextTick();
      expect(wrapper.get(".activity-row__label").text()).toBe("A dramatically longer workspace name that wraps");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a RUNNING row whose host and view move under the SAME key keeps its click target", async () => {
    const store = useAppStore();
    const startedAt = Date.now() - 60 * MINUTE;
    // An attached Companion task: while the Primary is hosted the row opens the
    // TASK workspace; once the Primary goes missing the same worker-session key
    // resolves to the SOURCE workspace instead. Same key, different target.
    const payload = (primaryMissing: boolean, sourceName: string): StatePayload =>
      makePayload({
        workspaces: [
          {
            id: "ws-src",
            name: sourceName,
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
              startedAt,
              totalPausedMs: 0,
              pausedAt: null,
              finishedAt: null,
              ...(primaryMissing ? { primaryMissing: true } : {}),
            },
          },
        ],
        activeWorkspaceId: "ws-src",
        windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-src" }],
      });

    store.payload = payload(false, "Source");
    const inGrid = vi.fn().mockResolvedValue(undefined);
    const view = vi.fn().mockResolvedValue(undefined);
    (store as AnyApi).activateWorkspaceInGrid = inGrid;
    (store as AnyApi).activateView = view;

    const wrapper = mount(SidebarPanel);
    const key = wrapper.get('.running-agents [data-role="activity-node-row"]').attributes("data-row-key");
    expect(wrapper.get('.running-agents [data-role="activity-node-row"]').text()).toContain("Companion");

    await pointerEnter(wrapper);
    store.payload = payload(true, "Source renamed");
    await nextTick();

    // Same row, same key — and the label and target it was aimed at.
    expect(wrapper.get('.running-agents [data-role="activity-node-row"]').attributes("data-row-key")).toBe(key);
    expect(wrapper.get('.running-agents [data-role="activity-node-row"]').text()).toContain("Companion");
    expect(wrapper.get('.running-agents [data-role="activity-node-row"]').text()).not.toContain("Source renamed");

    await wrapper.get('.running-agents [data-role="activity-node-row"]').trigger("click");
    await flushPromises();
    expect(inGrid).toHaveBeenCalledWith("ws-comp");
    expect(view).not.toHaveBeenCalledWith("ws-src:primary");
  });

  it("switching profile in an open drawer shows the new profile at once, with no stale placeholder", async () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = [
      { ...ws("ws-a1", "A one"), profileId: "p1", lastWorkedAt: new Date(now - MINUTE).toISOString() },
      { ...ws("ws-a2", "A two"), profileId: "p1", lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
      { ...ws("ws-b1", "B one"), profileId: "p2", lastWorkedAt: new Date(now - 3 * MINUTE).toISOString() },
    ];
    const profiles = [
      { id: "p1", name: "One", sidebarWorkspaceViewMode: "recent" },
      { id: "p2", name: "Two", sidebarWorkspaceViewMode: "recent" },
    ];
    const inProfile = (profileId: string): StatePayload =>
      makePayload({
        workspaces,
        profiles,
        windowSlots: [{ id: "win-test", profileId, activeWorkspaceId: "" }],
      });

    store.payload = inProfile("p1");
    // The drawer holds the lock for its whole lifetime — the hardest case.
    const wrapper = mount(SidebarPanel, { props: { drawerOpen: true } });
    expect(recentIds(wrapper)).toEqual(["ws-a1", "ws-a2"]);

    store.payload = inProfile("p2");
    await nextTick();

    // Only the new profile's rows, immediately, and none of the old profile's
    // ids surviving as a `gone` placeholder.
    expect(recentIds(wrapper)).toEqual(["ws-b1"]);
    expect(wrapper.findAll(".activity-row--missing")).toHaveLength(0);
  });

  it("a profile switch resets Show more, so every profile starts at the safe seven", async () => {
    const store = useAppStore();
    const now = Date.now();
    const many = (profileId: string, count: number, prefix: string): AnyApi[] =>
      Array.from({ length: count }, (_, i) => ({
        ...ws(`${prefix}-${i}`, `${prefix} ${i}`),
        profileId,
        lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
      }));
    const workspaces = [...many("p1", 9, "one"), ...many("p2", 9, "two")];
    const profiles = [
      { id: "p1", name: "One", sidebarWorkspaceViewMode: "recent" },
      { id: "p2", name: "Two", sidebarWorkspaceViewMode: "recent" },
    ];
    const inProfile = (profileId: string): StatePayload =>
      makePayload({ workspaces, profiles, windowSlots: [{ id: "win-test", profileId, activeWorkspaceId: "" }] });

    store.payload = inProfile("p1");
    const wrapper = mount(SidebarPanel, { props: { drawerOpen: true } });
    expect(recentIds(wrapper)).toHaveLength(7);

    await wrapper.get('[data-role="recent-shortcuts-more"]').trigger("click");
    await nextTick();
    expect(recentIds(wrapper)).toHaveLength(9);

    store.payload = inProfile("p2");
    await nextTick();

    expect(recentIds(wrapper).every((id) => id.startsWith("two-"))).toBe(true);
    expect(recentIds(wrapper)).toHaveLength(7);
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show 2 more");
  });

  it("an explicit unstar under an active star filter drops the row at once and re-freezes the rest", async () => {
    const store = useAppStore();
    const now = Date.now();
    const saveWorkspace = vi.fn().mockResolvedValue(undefined);
    store.payload = recentPayload({
      workspaces: [
        { ...ws("ws-a", "Alpha"), starred: true, lastWorkedAt: new Date(now - MINUTE).toISOString() },
        { ...ws("ws-b", "Beta"), starred: true, lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
      ],
    });
    store.starFilterActive = true;

    const wrapper = mount(SidebarPanel, { global: { provide: { [apiKey]: { saveWorkspace } } } });
    await pointerEnter(wrapper);
    expect(recentIds(wrapper)).toEqual(["ws-a", "ws-b"]);

    // Unstar ws-a from its tree card while the pointer still rests on the list.
    const treeCard = wrapper.findAll('.workspace-card[data-workspace-id="ws-a"]')[0];
    await treeCard.get(".workspace-card__star").trigger("click");
    await nextTick();

    expect(saveWorkspace).toHaveBeenCalled();
    // Gone immediately — an explicit command is never deferred to the unlock.
    expect(recentIds(wrapper)).toEqual(["ws-b"]);
    expect(wrapper.findAll(".activity-row--missing")).toHaveLength(0);

    // …and the surface is re-frozen on the NEW list: a background arrival still
    // waits, so the row that is now under the pointer does not move again.
    store.payload = recentPayload({
      workspaces: [
        { ...ws("ws-a", "Alpha") },
        { ...ws("ws-b", "Beta"), starred: true, lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
        { ...ws("ws-c", "Gamma"), starred: true, lastWorkedAt: new Date(now).toISOString() },
      ],
    });
    await nextTick();
    expect(recentIds(wrapper)).toEqual(["ws-b"]);
  });

  it("a failed star persist rolls the flip back and re-freezes the truthful list", async () => {
    const store = useAppStore();
    const now = Date.now();
    const saveWorkspace = vi.fn().mockRejectedValue(new Error("disk full"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    store.payload = recentPayload({
      workspaces: [
        { ...ws("ws-a", "Alpha"), starred: true, lastWorkedAt: new Date(now - MINUTE).toISOString() },
        { ...ws("ws-b", "Beta"), starred: true, lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
      ],
    });
    store.starFilterActive = true;

    const wrapper = mount(SidebarPanel, { global: { provide: { [apiKey]: { saveWorkspace } } } });
    await pointerEnter(wrapper);

    const treeCard = wrapper.findAll('.workspace-card[data-workspace-id="ws-a"]')[0];
    await treeCard.get(".workspace-card__star").trigger("click");
    await flushPromises();
    await nextTick();

    // The optimistic unstar never reached disk, so the row comes back — and the
    // frozen snapshot says the same thing the store now does.
    expect(store.payload!.appState.workspaces.find((w: AnyApi) => w.id === "ws-a")!.starred).toBe(true);
    expect(recentIds(wrapper)).toEqual(["ws-a", "ws-b"]);
    consoleError.mockRestore();
  });

  it("a background recent arrival still waits for the unlock", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      store.payload = recentPayload({
        workspaces: [ws("ws-a", "Alpha", { lastWorkedAt: new Date(now - MINUTE).toISOString() })],
      });
      const wrapper = mount(SidebarPanel);
      await pointerEnter(wrapper);

      store.payload = recentPayload({
        workspaces: [
          ws("ws-a", "Alpha", { lastWorkedAt: new Date(now - MINUTE).toISOString() }),
          ws("ws-b", "Beta", { lastWorkedAt: new Date(now).toISOString() }),
        ],
      });
      await nextTick();
      expect(recentIds(wrapper)).toEqual(["ws-a"]);

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 50);
      await nextTick();
      expect(recentIds(wrapper)).toEqual(["ws-b", "ws-a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hard delete during the lock keeps the WHOLE cluster, context row included", async () => {
    const store = useAppStore();
    const now = Date.now();
    const child = ws("ws-child", "Child", {
      quickfix: { parentWorkspaceId: "ws-root" },
      lastWorkedAt: new Date(now - MINUTE).toISOString(),
    });
    store.payload = recentPayload({
      workspaces: [
        ws("ws-root", "Root"),
        child,
        ws("ws-a", "Alpha", { lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }),
      ],
    });

    const wrapper = mount(SidebarPanel);
    expect(recentIds(wrapper)).toEqual(["ws-child", "ws-a"]);

    await pointerEnter(wrapper);
    store.payload = recentPayload({
      workspaces: [
        ws("ws-root", "Root"),
        ws("ws-a", "Alpha", { lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }),
      ],
    });
    await nextTick();

    // The cluster holds its full geometry: the context row above the deleted
    // workspace is still drawn, so nothing below it moves — and the row itself
    // is inert.
    expect(recentIds(wrapper)).toEqual(["ws-child", "ws-a"]);
    expect(wrapper.findAll('.recent-shortcuts [data-role="activity-cluster"]')).toHaveLength(2);
    expect(wrapper.get('.recent-shortcuts [data-role="activity-context-row"]').attributes("data-workspace-id")).toBe(
      "ws-root",
    );
    const gone = entries(wrapper)[0];
    expect(gone.classes()).toContain("activity-row--missing");
    expect(gone.attributes("disabled")).toBeDefined();
    expect(gone.get(".activity-row__trailing").text()).toBe("gone");

    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);
    await gone.trigger("click");
    expect(activate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// V5 review, §4 — RUNNING and the top RECENT are DISJOINT.
//
// RUNNING answers "what is working right now", RECENT answers "where did I
// work"; the canonical tree answers "where does this live" and always holds
// everything. A supervised task therefore occupies exactly one of the two top
// sections at a time, and the move between them happens as one atomic commit
// at the unlock — never under the pointer.
// ---------------------------------------------------------------------------

describe("SidebarPanel — RUNNING and RECENT are disjoint", () => {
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

  function plain(id: string, name: string, extra: AnyApi = {}): AnyApi {
    return { id, name, cwd: `/${id}`, panels: [], icon: name[0], color: "#fff", profileId: "default", ...extra };
  }

  function taskWorkspace(id: string, name: string, extra: AnyApi = {}): AnyApi {
    return plain(id, name, {
      kind: "task",
      panels: [
        { id: "worker", title: "Worker Claude" },
        { id: "judge", title: "Judge Codex" },
      ],
      task: {
        taskId: `t-${id}`,
        state: "paused",
        workerPanelId: "worker",
        judgePanelId: "judge",
        startedAt: Date.now() - 5 * MINUTE,
        totalPausedMs: 0,
        pausedAt: null,
        finishedAt: null,
      },
      ...extra,
    });
  }

  function recentIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('.recent-shortcuts [data-role="activity-node-row"]')
      .map((r: AnyApi) => r.attributes("data-workspace-id"));
  }

  function runningKeys(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('.running-agents [data-role="activity-node-row"]')
      .map((r: AnyApi) => r.attributes("data-row-key"));
  }

  function treeIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('[data-role="workspace-list"] > .workspace-card[data-workspace-id]')
      .map((c: AnyApi) => c.attributes("data-workspace-id"));
  }

  async function pointerEnter(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
  }

  async function pointerLeave(wrapper: AnyApi): Promise<void> {
    await wrapper.get('[data-role="workspace-list"]').trigger("pointerleave");
  }

  it("a running task is in RUNNING only; the canonical tree still holds it", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = {
      ...recentPayload({
        workspaces: [
          plain("ws-a", "Alpha", { lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }),
          taskWorkspace("ws-task", "Task", { lastWorkedAt: new Date(now - MINUTE).toISOString() }),
        ],
      }),
      taskRunner: { "ws-task": { state: "running", startedAt: now - 5 * MINUTE } },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    expect(runningKeys(wrapper)).toEqual(["ws-task:worker"]);
    expect(recentIds(wrapper)).toEqual(["ws-a"]);
    expect(treeIds(wrapper)).toEqual(["ws-a", "ws-task"]);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(1)");
  });

  it("the limit of seven is counted over the NON-running recent set", () => {
    const store = useAppStore();
    const now = Date.now();
    // Nine recent workspaces, the newest of which is a running task: the task
    // leaves the recent set, so the eighth plain workspace takes its slot
    // instead of being hidden behind a duplicate.
    const workspaces = [
      taskWorkspace("ws-task", "Task", { lastWorkedAt: new Date(now).toISOString() }),
      ...Array.from({ length: 8 }, (_, i) =>
        plain(`ws-${i}`, `Workspace ${i}`, { lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString() }),
      ),
    ];
    store.payload = {
      ...recentPayload({ workspaces }),
      taskRunner: { "ws-task": { state: "running", startedAt: now - 5 * MINUTE } },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toEqual(["ws-0", "ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"]);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(8)");
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show 1 more");
  });

  it("when the task finishes it moves RUNNING → RECENT in ONE step at the unlock", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const workspaces = (): AnyApi[] => [
        plain("ws-a", "Alpha", { lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }),
        taskWorkspace("ws-task", "Task", { lastWorkedAt: new Date(now - MINUTE).toISOString() }),
      ];
      store.payload = {
        ...recentPayload({ workspaces: workspaces() }),
        taskRunner: { "ws-task": { state: "running", startedAt: now - 5 * MINUTE } },
      } as AnyApi;

      const wrapper = mount(SidebarPanel);
      expect(runningKeys(wrapper)).toEqual(["ws-task:worker"]);
      expect(recentIds(wrapper)).toEqual(["ws-a"]);

      await pointerEnter(wrapper);
      store.payload = {
        ...recentPayload({ workspaces: workspaces() }),
        taskRunner: { "ws-task": { state: "completed", startedAt: now - 5 * MINUTE } },
      } as AnyApi;
      await nextTick();

      // Frozen: neither section moves while the pointer is on the list.
      expect(runningKeys(wrapper)).toEqual(["ws-task:worker"]);
      expect(recentIds(wrapper)).toEqual(["ws-a"]);

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 50);
      await nextTick();

      // …and then both change together: gone from RUNNING, back in RECENT at
      // its own time position.
      expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
      expect(recentIds(wrapper)).toEqual(["ws-task", "ws-a"]);
      expect(treeIds(wrapper)).toEqual(["ws-a", "ws-task"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("when a task starts it moves RECENT → RUNNING in ONE step at the unlock", async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore();
      const now = Date.now();
      const workspaces = [
        plain("ws-a", "Alpha", { lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() }),
        taskWorkspace("ws-task", "Task", { lastWorkedAt: new Date(now - MINUTE).toISOString() }),
      ];
      store.payload = {
        ...recentPayload({ workspaces }),
        taskRunner: { "ws-task": { state: "paused" } },
      } as AnyApi;

      const wrapper = mount(SidebarPanel);
      expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
      expect(recentIds(wrapper)).toEqual(["ws-task", "ws-a"]);

      await pointerEnter(wrapper);
      store.payload = {
        ...recentPayload({ workspaces }),
        taskRunner: { "ws-task": { state: "running", startedAt: now - 5 * MINUTE } },
      } as AnyApi;
      await nextTick();

      expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
      expect(recentIds(wrapper)).toEqual(["ws-task", "ws-a"]);

      await pointerLeave(wrapper);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 50);
      await nextTick();

      expect(runningKeys(wrapper)).toEqual(["ws-task:worker"]);
      expect(recentIds(wrapper)).toEqual(["ws-a"]);
      // The canonical tree never lost it in either direction.
      expect(treeIds(wrapper)).toEqual(["ws-a", "ws-task"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a nested running task shares its provider context with the recent siblings it left behind", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = {
      ...recentPayload({
        workspaces: [
          plain("ws-az", "Azure DevOps", { kind: "azure" }),
          plain("ws-pr", "orders PR #30746", {
            review: { checkout: { mode: "managed-worktree" }, parentWorkspaceId: "ws-az" },
            lastWorkedAt: new Date(now - MINUTE).toISOString(),
          }),
          taskWorkspace("ws-task", "pr-30746", {
            task: {
              taskId: "t-1",
              state: "running",
              parentWorkspaceId: "ws-pr",
              workerPanelId: "worker",
              judgePanelId: "judge",
              startedAt: now - 5 * MINUTE,
              totalPausedMs: 0,
              pausedAt: null,
              finishedAt: null,
            },
            lastWorkedAt: new Date(now).toISOString(),
          }),
        ],
      }),
      taskRunner: { "ws-task": { state: "running", startedAt: now - 5 * MINUTE } },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    // RUNNING draws the provider branch as a breadcrumb context row above the
    // task; RECENT shows the PR under the same provider context. Neither
    // section repeats the other's row.
    expect(runningKeys(wrapper)).toEqual(["ws-task:worker"]);
    expect(
      wrapper
        .findAll('.running-agents [data-role="activity-context-row"]')
        .map((c: AnyApi) => c.get(".activity-row__label").text()),
    ).toEqual(["Azure DevOps › orders PR #30746"]);
    expect(recentIds(wrapper)).toEqual(["ws-pr"]);
    expect(
      wrapper
        .findAll('.recent-shortcuts [data-role="activity-context-row"]')
        .map((c: AnyApi) => c.attributes("data-workspace-id")),
    ).toEqual(["ws-az"]);
  });
});

// ---------------------------------------------------------------------------
// V5 review, §2 — every context row is a real navigation target, and using one
// is NAVIGATION, never work.
// ---------------------------------------------------------------------------

describe("SidebarPanel — clickable parent context", () => {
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

  function nested(now: number): AnyApi[] {
    return [
      { id: "ws-root", name: "strideterm", cwd: "/r", panels: [], icon: "S", color: "#fff", profileId: "default" },
      {
        id: "ws-child",
        name: "mobile",
        cwd: "/r/m",
        panels: [],
        icon: "M",
        color: "#fff",
        profileId: "default",
        quickfix: { parentWorkspaceId: "ws-root" },
        lastWorkedAt: new Date(now - MINUTE).toISOString(),
      },
    ];
  }

  it("clicking the parent context activates the PARENT, not the child", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: nested(Date.now()) });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    await wrapper.get('.recent-shortcuts [data-role="activity-context-row"]').trigger("click");
    await flushPromises();

    expect(activate).toHaveBeenCalledWith("ws-root");
    expect(wrapper.emitted("activate")?.[0]).toEqual(["ws-root"]);
  });

  it("activating a row is navigation, not work — nothing stamps lastWorkedAt", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({ workspaces: nested(now) });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    await wrapper.get('.recent-shortcuts [data-role="activity-context-row"]').trigger("click");
    await wrapper.get('.recent-shortcuts [data-role="activity-node-row"]').trigger("click");
    await flushPromises();

    expect(activate.mock.calls).toEqual([["ws-root"], ["ws-child"]]);
    // The only recency mutation path is the backend work allowlist; the
    // sidebar never writes one of its own.
    const workspaces = store.payload!.appState.workspaces as AnyApi[];
    expect(workspaces.find((w) => w.id === "ws-root")!.lastWorkedAt).toBeUndefined();
    expect(workspaces.find((w) => w.id === "ws-child")!.lastWorkedAt).toBe(new Date(now - MINUTE).toISOString());
  });

  it("the star filter may select a child while its unstarred parent shows only as context", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { id: "ws-root", name: "strideterm", cwd: "/r", panels: [], icon: "S", color: "#fff", profileId: "default" },
        {
          id: "ws-child",
          name: "mobile",
          cwd: "/r/m",
          panels: [],
          icon: "M",
          color: "#fff",
          profileId: "default",
          starred: true,
          quickfix: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
        {
          id: "ws-other",
          name: "Other",
          cwd: "/o",
          panels: [],
          icon: "O",
          color: "#fff",
          profileId: "default",
          lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
        },
      ],
    });
    store.starFilterActive = true;

    const wrapper = mount(SidebarPanel);

    // Only the starred child is an ACTIVITY; its unstarred parent is still
    // drawn, as context, because ancestry resolves against the whole profile.
    expect(
      wrapper
        .findAll('.recent-shortcuts [data-role="activity-node-row"]')
        .map((r: AnyApi) => r.attributes("data-workspace-id")),
    ).toEqual(["ws-child"]);
    const context = wrapper.get('.recent-shortcuts [data-role="activity-context-row"]');
    expect(context.attributes("data-workspace-id")).toBe("ws-root");
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(1)");
  });

  // V5 review, the Azure/GitHub matrix: "Background provider activity smí
  // změnit tento badge, ale nesmí vložit, odebrat ani přesunout entry."
  it("a background provider update may light the parent's attention badge and nothing else", async () => {
    const store = useAppStore();
    const now = Date.now();
    const workspaces = (): AnyApi[] => [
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
        id: "ws-other",
        name: "Other",
        cwd: "/o",
        panels: [],
        icon: "O",
        color: "#fff",
        profileId: "default",
        lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
      },
    ];
    const payloadWith = (alerts: number): AnyApi => ({
      ...recentPayload({ workspaces: workspaces() }),
      attention: {
        sessions: {},
        byWorkspace: alerts
          ? {
              "ws-az": {
                count: alerts,
                latestAt: new Date(now).toISOString(),
                alerts: Array.from({ length: alerts }, () => ({})),
              },
            }
          : {},
      },
    });

    store.payload = payloadWith(0);
    const wrapper = mount(SidebarPanel);
    const rowKeys = (): (string | undefined)[] =>
      wrapper
        .findAll(".recent-shortcuts button[data-role]")
        .map((r: AnyApi) => `${r.attributes("data-role")}:${r.attributes("data-workspace-id")}`);

    const before = rowKeys();
    expect(before).toEqual(["activity-context-row:ws-az", "activity-node-row:ws-pr", "activity-node-row:ws-other"]);
    expect(wrapper.find(".recent-shortcuts .activity-row__attention").exists()).toBe(false);

    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
    store.payload = payloadWith(2);
    addWorkspaceRequests("ws-az", 2);
    await nextTick();

    // The badge lit up on the provider context row…
    const context = wrapper.get('.recent-shortcuts [data-role="activity-context-row"]');
    expect(context.classes()).toContain("activity-row--attention");
    expect(context.get(".activity-row__attention-count").text()).toBe("2");
    // …and nothing was inserted, removed or moved.
    expect(rowKeys()).toEqual(before);
  });
});

/**
 * V6 review, §"P2 UX — Recent zahazuje kanonický status dot na icon badge".
 *
 * The 15:19 screenshot: `orders PR #30746` wears a coloured dot on its badge in
 * ALL WORKSPACES and none at all in Recent, so the fastest state signal in the
 * sidebar disappeared exactly where the user scans first. One shared resolver
 * now feeds the card AND both activity surfaces.
 */
describe("SidebarPanel — canonical status cue in the activity rows", () => {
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

  /** A review workspace with an OPEN pull request, worked in a minute ago. */
  function reviewWorkspace(now: number, overrides: AnyApi = {}): AnyApi {
    return {
      id: "ws-pr",
      name: "orders PR #30746",
      cwd: "/pr",
      panels: [],
      icon: "P",
      color: "#4a9eff",
      kind: "azure-review",
      profileId: "default",
      review: { provider: "azure-devops", prKey: "pr-1", checkout: { mode: "managed-worktree" } },
      lastWorkedAt: new Date(now - MINUTE).toISOString(),
      ...overrides,
    };
  }

  function azurePayload(now: number, extra: AnyApi[] = []): StatePayload {
    return {
      ...recentPayload({
        workspaces: [
          {
            id: "ws-az",
            name: "Azure DevOps",
            cwd: "/az",
            panels: [],
            icon: "AZ",
            color: "#0af",
            kind: "azure",
            profileId: "default",
          },
          { ...reviewWorkspace(now), azureParentId: "ws-az" },
          ...extra,
        ],
      }),
      azureDevops: {
        pullRequests: {
          "pr-1": { pullRequest: { pullRequestId: 30746, status: "active" }, profileId: "default" },
        },
      },
    } as AnyApi;
  }

  function dotOf(wrapper: AnyApi, selector: string): AnyApi | undefined {
    const row = wrapper.find(selector);
    if (!row.exists()) return undefined;
    const dot = row.find(".activity-row__status-dot");
    return dot.exists() ? dot : undefined;
  }

  it("shows the same state, colour class and tooltip in ALL WORKSPACES and in Recent", () => {
    const store = useAppStore();
    store.payload = azurePayload(Date.now());

    const wrapper = mount(SidebarPanel);

    const card = wrapper.get('.workspace-card[data-workspace-id="ws-pr"] .workspace-card__status-dot');
    const rowDot = dotOf(wrapper, '.recent-shortcuts [data-workspace-id="ws-pr"]');
    expect(rowDot).toBeDefined();
    // Same semantic state → same modifier suffix → same colour and glyph.
    expect(card.classes()).toContain("workspace-card__status-dot--pr-active");
    expect(rowDot!.classes()).toContain("activity-row__status-dot--pr-active");
    expect(card.attributes("title")).toBe("PR open");
    expect(rowDot!.attributes("title")).toBe("PR open");
  });

  it("names the state in the row's accessible name — the colour is never the only source", () => {
    const store = useAppStore();
    store.payload = azurePayload(Date.now());

    const wrapper = mount(SidebarPanel);

    const row = wrapper.get('.recent-shortcuts [data-workspace-id="ws-pr"]');
    expect(row.attributes("aria-label")).toContain("PR open");
    expect(row.attributes("title")).toContain("PR open");
  });

  it("draws the tree card's review and new-branch glyphs on the recent rows, even over a custom icon", () => {
    const store = useAppStore();
    const now = Date.now();
    const review = { provider: "azure-devops", checkout: { mode: "managed-worktree" }, parentWorkspaceId: "ws-az" };
    store.payload = azurePayload(now, [
      {
        ...reviewWorkspace(now),
        id: "ws-review",
        icon: "AZ",
        review: { ...review, prKey: "pr-2", pullRequest: { pullRequestId: 2 } },
      },
      { ...reviewWorkspace(now), id: "ws-branch", icon: "AZ", review },
    ]);

    const wrapper = mount(SidebarPanel);

    const pathsOf = (el: AnyApi) => el.findAll("path").map((p: AnyApi) => p.attributes("d"));
    for (const id of ["ws-review", "ws-branch"]) {
      const card = wrapper.get(`.workspace-card[data-workspace-id="${id}"]`);
      const row = wrapper.get(`.recent-shortcuts [data-workspace-id="${id}"]`);
      expect(row.find(".activity-row__glyph").exists()).toBe(true);
      expect(row.get(".activity-row__badge").text()).not.toContain("AZ");
      expect(pathsOf(row.get(".activity-row__glyph"))).toEqual(pathsOf(card.get(".workspace-card__glyph")));
    }
    expect(pathsOf(wrapper.get('.recent-shortcuts [data-workspace-id="ws-review"]'))).not.toEqual(
      pathsOf(wrapper.get('.recent-shortcuts [data-workspace-id="ws-branch"]')),
    );
    expect(wrapper.get('.recent-shortcuts [data-workspace-id="ws-branch"]').classes()).toContain(
      "activity-row--new-branch",
    );
    expect(wrapper.get('.recent-shortcuts [data-workspace-id="ws-review"]').classes()).not.toContain(
      "activity-row--new-branch",
    );
    // `ws-pr` wears an icon of its own ("P"); the kind glyph still wins.
    const custom = wrapper.get('.recent-shortcuts [data-workspace-id="ws-pr"]');
    expect(custom.find(".activity-row__glyph").exists()).toBe(true);
    expect(custom.get(".activity-row__badge").text()).not.toContain("P");
  });

  /**
   * The case the shared resolver exists for: a hand-opened Claude Code panel
   * must NOT enter the task-only RUNNING section (its rows would appear and
   * vanish under the pointer), but its dot on the recent row stays.
   */
  it("an agent-like session lights the dot in Recent without entering RUNNING", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = {
      ...recentPayload({
        workspaces: [
          {
            id: "ws-term",
            name: "playground",
            cwd: "/pg",
            icon: "T",
            color: "#fff",
            profileId: "default",
            panels: [{ id: "claude", title: "Claude Code" }],
            lastWorkedAt: new Date(now - MINUTE).toISOString(),
          },
        ],
      }),
      attention: {
        sessions: {
          "ws-term:claude": {
            workspaceId: "ws-term",
            panelId: "claude",
            activity: "running",
            agentLike: true,
            hasUserInput: true,
            activityStartedAt: now - MINUTE,
          },
        },
      },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    const dot = dotOf(wrapper, '.recent-shortcuts [data-workspace-id="ws-term"]');
    expect(dot).toBeDefined();
    expect(dot!.classes()).toContain("activity-row__status-dot--running");
  });

  it("draws the cue on a CONTEXT row too, when that parent has a state of its own", () => {
    const store = useAppStore();
    const now = Date.now();
    // The PR parent is NOT recent; only its child is. The parent is therefore
    // a context row — and it still owns an open pull request.
    store.payload = {
      ...recentPayload({
        workspaces: [
          { ...reviewWorkspace(now), lastWorkedAt: undefined },
          {
            id: "ws-task",
            name: "pr-30746",
            cwd: "/pr/task",
            panels: [],
            icon: "B",
            color: "#fff",
            profileId: "default",
            quickfix: { parentWorkspaceId: "ws-pr" },
            lastWorkedAt: new Date(now - MINUTE).toISOString(),
          },
        ],
      }),
      azureDevops: {
        pullRequests: {
          "pr-1": { pullRequest: { pullRequestId: 30746, status: "active" }, profileId: "default" },
        },
      },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    const context = wrapper.get('.recent-shortcuts [data-role="activity-context-row"]');
    expect(context.attributes("data-workspace-id")).toBe("ws-pr");
    expect(context.get(".activity-row__status-dot").classes()).toContain("activity-row__status-dot--pr-active");
    expect(context.attributes("aria-label")).toContain("PR open");
  });

  /**
   * The cue is a pixel-stable overlay, never a membership, ordering or
   * `lastWorkedAt` input — so it is one of the few things allowed to change
   * while the list is frozen.
   */
  it("a status change during the interaction lock moves no row and reorders nothing", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = azurePayload(now, [
      {
        id: "ws-other",
        name: "other",
        cwd: "/o",
        panels: [],
        icon: "O",
        color: "#fff",
        profileId: "default",
        lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
      },
    ]);

    const wrapper = mount(SidebarPanel);
    const ids = () =>
      wrapper
        .findAll('.recent-shortcuts [data-role="activity-node-row"]')
        .map((r: AnyApi) => r.attributes("data-workspace-id"));
    const before = ids();

    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
    // The PR is abandoned in the background while the pointer rests on the list.
    store.payload = {
      ...(store.payload as AnyApi),
      azureDevops: {
        pullRequests: {
          "pr-1": {
            pullRequest: { pullRequestId: 30746, status: "abandoned", closedDate: new Date(now).toISOString() },
            profileId: "default",
          },
        },
      },
    } as AnyApi;
    await nextTick();

    expect(ids()).toEqual(before);
    const dot = dotOf(wrapper, '.recent-shortcuts [data-workspace-id="ws-pr"]');
    expect(dot).toBeDefined();
    // The dot itself is free to update — it cannot move a target.
    expect(dot!.classes()).toContain("activity-row__status-dot--abandoned");
  });

  it("a running supervised task wears the running cue in RUNNING as well", () => {
    const store = useAppStore();
    store.payload = {
      ...makePayload({
        workspaces: [
          {
            id: "ws-task",
            name: "Refactor",
            cwd: "/t",
            icon: "T",
            color: "#fff",
            profileId: "default",
            kind: "task",
            panels: [
              { id: "worker", title: "Worker Claude" },
              { id: "judge", title: "Judge Codex" },
            ],
            task: {
              taskId: "t-1",
              state: "judge-evaluating",
              workerPanelId: "worker",
              judgePanelId: "judge",
              startedAt: Date.now() - 60 * MINUTE,
              totalPausedMs: 0,
              pausedAt: null,
              finishedAt: null,
            },
          },
        ],
      }),
      taskRunner: { "ws-task": { state: "judge-evaluating" } },
    } as AnyApi;

    const wrapper = mount(SidebarPanel);

    const row = wrapper.get('.running-agents [data-role="activity-node-row"]');
    expect(row.get(".activity-row__status-dot").classes()).toContain("activity-row__status-dot--running");
    // …and the reserved state slot shows the SHORT label, not the raw state.
    expect(row.get(".activity-row__state").text()).toBe("judging");
  });
});
