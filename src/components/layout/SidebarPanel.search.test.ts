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

/**
 * V6 review, §"P2 UX — search má být jeden explicitní režim, ne Recent plus
 * další seznam" and §"P2 — star filter směšuje activity scope a context
 * ancestry".
 */
describe("SidebarPanel — search is one explicit mode", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;

  /** A recent-mode profile with a running task and two recent workspaces. */
  function searchPayload(now: number): StatePayload {
    return {
      ...makePayload({
        profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
        workspaces: [
          {
            id: "ws-root",
            name: "strideterm",
            cwd: "/root",
            panels: [],
            icon: "S",
            color: "#fff",
            profileId: "default",
            lastWorkedAt: new Date(now - 5 * MINUTE).toISOString(),
          },
          {
            id: "ws-alpha",
            name: "alpha service",
            cwd: "/root/alpha",
            panels: [],
            icon: "A",
            color: "#fff",
            profileId: "default",
            quickfix: { parentWorkspaceId: "ws-root" },
            lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
          },
          {
            id: "ws-task",
            name: "alpha refactor",
            cwd: "/root/task",
            icon: "T",
            color: "#fff",
            profileId: "default",
            kind: "task",
            quickfix: { parentWorkspaceId: "ws-root" },
            panels: [
              { id: "worker", title: "Worker Claude" },
              { id: "judge", title: "Judge Codex" },
            ],
            task: {
              taskId: "t-1",
              state: "running",
              workerPanelId: "worker",
              judgePanelId: "judge",
              startedAt: now - 60 * MINUTE,
              totalPausedMs: 0,
              pausedAt: null,
              finishedAt: null,
            },
          },
        ],
      }),
      taskRunner: { "ws-task": { state: "running" } },
    } as AnyApi;
  }

  function treeIds(wrapper: AnyApi): string[] {
    return wrapper.findAll(".workspace-card[data-workspace-id]").map((c: AnyApi) => c.attributes("data-workspace-id"));
  }

  it("a query hides both dynamic surfaces and heads the tree with one SEARCH RESULTS label", async () => {
    const store = useAppStore();
    store.payload = searchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    // Before: both surfaces up, the canonical tree labelled as itself.
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(true);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(true);
    expect(wrapper.find('[data-role="all-workspaces-title"]').exists()).toBe(true);
    expect(wrapper.find('[data-role="search-results-title"]').exists()).toBe(false);

    store.workspaceSearchQuery = "alpha";
    await nextTick();

    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    expect(wrapper.find('[data-role="all-workspaces-title"]').exists()).toBe(false);
    // Exactly one heading, and it says what it is counting.
    expect(wrapper.findAll(".recent-shortcuts__all-title")).toHaveLength(1);
    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (2)");
  });

  it("the count is MATCHES — a parent kept only for orientation is not one of them", async () => {
    const store = useAppStore();
    store.payload = searchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.workspaceSearchQuery = "alpha";
    await nextTick();

    // `strideterm` matched nothing; it is on screen only so the two matches
    // keep their place in the tree.
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha", "ws-task"]);
    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (2)");
  });

  it("a running workspace that matches appears exactly once", async () => {
    const store = useAppStore();
    store.payload = searchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.workspaceSearchQuery = "refactor";
    await nextTick();

    expect(treeIds(wrapper).filter((id: string) => id === "ws-task")).toHaveLength(1);
    expect(wrapper.findAll('[data-role="activity-node-row"]')).toHaveLength(0);
  });

  it("a query with no results shows the empty state alone — no heading over nothing", async () => {
    const store = useAppStore();
    store.payload = searchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.workspaceSearchQuery = "nothing-matches-this";
    await nextTick();

    expect(treeIds(wrapper)).toEqual([]);
    expect(wrapper.find('[data-role="search-results-title"]').exists()).toBe(false);
    expect(wrapper.findAll(".workspace-list__no-match")).toHaveLength(1);
    expect(wrapper.get(".workspace-list__no-match").text()).toContain("nothing-matches-this");
  });

  it("clearing the query restores the recent mode with its collapse and Show-more state", async () => {
    const store = useAppStore();
    const now = Date.now();
    // Enough recent workspaces that `Show more` has something to reveal.
    const extras = Array.from({ length: 8 }, (_, index) => ({
      id: `ws-extra-${index}`,
      name: `extra ${index}`,
      cwd: `/extra/${index}`,
      panels: [],
      icon: "E",
      color: "#fff",
      profileId: "default",
      lastWorkedAt: new Date(now - (10 + index) * MINUTE).toISOString(),
    }));
    const base = searchPayload(now) as AnyApi;
    store.payload = {
      ...base,
      appState: { ...base.appState, workspaces: [...base.appState.workspaces, ...extras] },
    } as AnyApi;
    const wrapper = mount(SidebarPanel);

    const recentRows = () => wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]').length;
    const beforeCollapsed = recentRows();
    await wrapper.get('[data-role="recent-shortcuts-more"]').trigger("click");
    const expanded = recentRows();
    expect(expanded).toBeGreaterThan(beforeCollapsed);

    store.workspaceSearchQuery = "alpha";
    await nextTick();
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    // The view MODE itself was never touched — only suspended.
    expect(
      (store.activeProfile as AnyApi)?.sidebarWorkspaceViewMode ??
        (store.payload as AnyApi).appState.profiles[0].sidebarWorkspaceViewMode,
    ).toBe("recent");

    store.workspaceSearchQuery = "";
    await nextTick();
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(true);
    // Back with the Show-more expansion the user had left it in.
    expect(recentRows()).toBe(expanded);

    // Same for the section's collapsed state: a search must not silently
    // re-open a section the user had folded away.
    await wrapper.get(".recent-shortcuts__toggle").trigger("click");
    expect(recentRows()).toBe(0);
    store.workspaceSearchQuery = "alpha";
    await nextTick();
    store.workspaceSearchQuery = "";
    await nextTick();
    expect(wrapper.get(".recent-shortcuts__toggle").attributes("aria-expanded")).toBe("false");
    expect(recentRows()).toBe(0);
  });

  it("typing and clearing land immediately, even while the interaction lock is held", async () => {
    const store = useAppStore();
    store.payload = searchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");
    store.workspaceSearchQuery = "alpha";
    await nextTick();

    // An explicit command is never deferred by the lock.
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);

    store.workspaceSearchQuery = "";
    await nextTick();
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(true);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(true);
  });

  it("an active star filter narrows the search scope, and the count follows it", async () => {
    const store = useAppStore();
    const base = searchPayload(Date.now()) as AnyApi;
    store.payload = {
      ...base,
      appState: {
        ...base.appState,
        workspaces: base.appState.workspaces.map((ws: AnyApi) =>
          ws.id === "ws-alpha" ? { ...ws, starred: true } : ws,
        ),
      },
    } as AnyApi;
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    store.workspaceSearchQuery = "alpha";
    await nextTick();

    // `alpha refactor` matches the query but is outside the starred scope.
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha"]);
    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (1)");
  });
});

describe("SidebarPanel — star roles: activity scope versus context ancestry", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;

  /**
   * An unstarred parent that HAS its own `lastWorkedAt`, and a starred child.
   * The old projection handed the recent surface the whole starred union —
   * matches plus ancestry — so this parent became a full activity row.
   */
  function starPayload(now: number, extra: AnyApi[] = []): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      workspaces: [
        {
          id: "ws-parent",
          name: "parent",
          cwd: "/p",
          panels: [],
          icon: "P",
          color: "#fff",
          profileId: "default",
          lastWorkedAt: new Date(now - 3 * MINUTE).toISOString(),
        },
        {
          id: "ws-child",
          name: "child",
          cwd: "/p/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          starred: true,
          quickfix: { parentWorkspaceId: "ws-parent" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
        ...extra,
      ],
    });
  }

  function roleOf(wrapper: AnyApi, workspaceId: string): string | undefined {
    const row = wrapper.find(`.recent-shortcuts [data-workspace-id="${workspaceId}"]`);
    return row.exists() ? row.attributes("data-role") : undefined;
  }

  it("a starred child makes its unstarred, recently-worked parent a CONTEXT row", async () => {
    const store = useAppStore();
    store.payload = starPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    // Without the filter the parent is a genuine activity — it was worked in.
    expect(roleOf(wrapper, "ws-parent")).toBe("activity-node-row");

    store.starFilterActive = true;
    await nextTick();

    // With it, the parent is on screen only so the starred child keeps its
    // place, and a context row wears no time.
    expect(roleOf(wrapper, "ws-child")).toBe("activity-node-row");
    expect(roleOf(wrapper, "ws-parent")).toBe("activity-context-row");
    expect(
      wrapper.find('.recent-shortcuts [data-workspace-id="ws-parent"]').find(".activity-row__trailing").exists(),
    ).toBe(false);
    // The heading counts real activities only.
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(1)");
  });

  it("a descendant of a starred root is still an activity in its own right", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      workspaces: [
        {
          id: "ws-parent",
          name: "parent",
          cwd: "/p",
          panels: [],
          icon: "P",
          color: "#fff",
          profileId: "default",
          starred: true,
          lastWorkedAt: new Date(now - 3 * MINUTE).toISOString(),
        },
        {
          id: "ws-child",
          name: "child",
          cwd: "/p/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "ws-parent" },
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
      ],
    });
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    await nextTick();

    expect(roleOf(wrapper, "ws-parent")).toBe("activity-node-row");
    expect(roleOf(wrapper, "ws-child")).toBe("activity-node-row");
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(2)");
  });

  it("the canonical tree still keeps the ancestor, so the filtered branch is not a fragment", async () => {
    const store = useAppStore();
    store.payload = starPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    await nextTick();

    expect(
      wrapper.findAll(".workspace-card[data-workspace-id]").map((c: AnyApi) => c.attributes("data-workspace-id")),
    ).toEqual(["ws-parent", "ws-child"]);
  });
});

describe("SidebarPanel — V7: one search projection, scoped before it matches", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;

  /**
   * One root with two branches, so a star scope on one branch and a query on
   * the other can be composed in the wrong order — which is exactly what V6
   * did (V7 review, §"P1 UX correctness — star scope a search ancestry se
   * skládají v nesprávném pořadí"). `rootName` is a parameter because the
   * difference between "an ancestor kept for orientation" and "an ancestor
   * that matches the query itself" is the whole point of two of these rows.
   */
  function branchPayload(now: number, rootName = "workspace hub", extra: AnyApi = {}): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      workspaces: [
        {
          id: "ws-root",
          name: rootName,
          cwd: "/root",
          panels: [],
          icon: "R",
          color: "#fff",
          profileId: "default",
          lastWorkedAt: new Date(now - 9 * MINUTE).toISOString(),
        },
        {
          id: "ws-alpha",
          name: "alpha service",
          cwd: "/root/alpha",
          panels: [],
          icon: "A",
          color: "#fff",
          profileId: "default",
          starred: true,
          quickfix: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now - 3 * MINUTE).toISOString(),
        },
        {
          id: "ws-beta",
          name: "beta service",
          cwd: "/root/beta",
          panels: [],
          icon: "B",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
        },
      ],
      ...extra,
    });
  }

  function treeIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('[data-role="workspace-list"] > .workspace-card[data-workspace-id]')
      .map((c: AnyApi) => c.attributes("data-workspace-id"));
  }

  // --- IN SPLIT is the third shortcut surface, and search suspends it too ---

  it("a query suspends IN SPLIT alongside RUNNING and RECENT, leaving one result projection", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = {
      ...(branchPayload(now, "workspace hub", {
        workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-root", "ws-beta"] },
      }) as AnyApi),
      taskRunner: {},
    } as AnyApi;
    const wrapper = mount(SidebarPanel);

    // Before: the grid group and the recent surface are both up.
    expect(wrapper.find('[data-role="split-group"]').exists()).toBe(true);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(true);

    store.workspaceSearchQuery = "service";
    await nextTick();

    expect(wrapper.find('[data-role="split-group"]').exists()).toBe(false);
    expect(wrapper.find('[data-role="running-agents"]').exists()).toBe(false);
    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    // Exactly one heading, and exactly one projection of workspace cards.
    expect(wrapper.findAll(".recent-shortcuts__all-title")).toHaveLength(1);
    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (2)");
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha", "ws-beta"]);
  });

  it("a grid workspace that matches renders exactly once, still carrying its slot cue", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = branchPayload(now, "workspace hub", {
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-beta", "ws-alpha"] },
    }) as AnyApi;
    const wrapper = mount(SidebarPanel);

    // Un-searched, a grid workspace is drawn twice on purpose: once in the
    // group, once as its tree ghost.
    expect(wrapper.findAll('.workspace-card[data-workspace-id="ws-beta"]')).toHaveLength(2);

    store.workspaceSearchQuery = "beta";
    await nextTick();

    const betaCards = wrapper.findAll('.workspace-card[data-workspace-id="ws-beta"]');
    expect(betaCards).toHaveLength(1);
    // The grid state is still readable from the surviving card.
    expect(betaCards[0].classes()).toContain("workspace-card--in-grid");
    expect(betaCards[0].get(".workspace-card__slot").text()).toBe("1");
  });

  it("clearing the query brings IN SPLIT back in the same slot order, grid untouched", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = branchPayload(now, "workspace hub", {
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-beta", "ws-alpha"] },
    }) as AnyApi;
    const wrapper = mount(SidebarPanel);

    const splitOrder = () =>
      wrapper
        .findAll('[data-role="split-group"] [data-workspace-id]')
        .map((c: AnyApi) => c.attributes("data-workspace-id"));
    const before = splitOrder();
    expect(before).toEqual(["ws-beta", "ws-alpha"]);

    store.workspaceSearchQuery = "alpha";
    await nextTick();
    expect(wrapper.find('[data-role="split-group"]').exists()).toBe(false);
    // Suspended, never rewritten.
    expect((store.workspaceGrid as AnyApi).cellWorkspaceIds).toEqual(["ws-beta", "ws-alpha"]);

    store.workspaceSearchQuery = "";
    await nextTick();
    expect(splitOrder()).toEqual(before);
    expect((store.workspaceGrid as AnyApi).cellWorkspaceIds).toEqual(["ws-beta", "ws-alpha"]);
  });

  it("typing and clearing move IN SPLIT immediately, even while the interaction lock is held", async () => {
    const store = useAppStore();
    store.payload = branchPayload(Date.now(), "workspace hub", {
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-beta", "ws-alpha"] },
    }) as AnyApi;
    const wrapper = mount(SidebarPanel);

    await wrapper.get('[data-role="workspace-list"]').trigger("pointerenter");

    // An explicit command is never deferred by the lock — in either direction.
    store.workspaceSearchQuery = "alpha";
    await nextTick();
    expect(wrapper.find('[data-role="split-group"]').exists()).toBe(false);

    store.workspaceSearchQuery = "";
    await nextTick();
    expect(wrapper.find('[data-role="split-group"]').exists()).toBe(true);
  });

  // --- scope, then match, then close the ancestry ---

  it("a star scope on one branch and a query on the other leaves no context ghost", async () => {
    const store = useAppStore();
    store.payload = branchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    store.workspaceSearchQuery = "beta";
    await nextTick();

    // `ws-beta` is outside the starred scope, so there is no match — and with
    // no match there is no ancestor to keep either. The shared root used to
    // survive the intersection of the two closures and sit there alone, with
    // neither a heading (count 0) nor an empty state (tree non-empty).
    expect(treeIds(wrapper)).toEqual([]);
    expect(wrapper.find('[data-role="search-results-title"]').exists()).toBe(false);
    expect(wrapper.findAll(".recent-shortcuts__all-title")).toHaveLength(0);
    expect(wrapper.findAll(".workspace-list__no-match")).toHaveLength(1);
  });

  it("an ancestor kept only as star CONTEXT is not searchable and does not raise N", async () => {
    const store = useAppStore();
    // The root's own name matches the query — but it is in the star projection
    // as context only, so it is orientation, never a result.
    store.payload = branchPayload(Date.now(), "alpha hub");
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    store.workspaceSearchQuery = "alpha";
    await nextTick();

    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (1)");
    // Present for orientation, and only because a real match hangs off it.
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha"]);
  });

  it("a query on a starred child: the child is the match, its parent is context, N is 1", async () => {
    const store = useAppStore();
    store.payload = branchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.starFilterActive = true;
    store.workspaceSearchQuery = "alpha";
    await nextTick();

    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (1)");
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha"]);
  });

  it("with no star filter the query still runs over the whole active profile", async () => {
    const store = useAppStore();
    store.payload = branchPayload(Date.now());
    const wrapper = mount(SidebarPanel);

    store.workspaceSearchQuery = "service";
    await nextTick();

    expect(wrapper.get('[data-role="search-results-title"]').text()).toBe("Search results (2)");
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-alpha", "ws-beta"]);
  });
});

describe("SidebarPanel — workspace groups", () => {
  const GROUP = {
    id: "g-1",
    name: "Clients",
    kind: "group",
    cwd: "",
    panels: [],
    icon: "G",
    color: "#fff",
    profileId: "default",
  };
  const grouped = () => [
    GROUP,
    { ...BASE_WORKSPACES[0], groupId: "g-1" },
    { ...BASE_WORKSPACES[1], groupId: "g-1" },
    BASE_WORKSPACES[2],
  ];
  const cardIds = (wrapper: ReturnType<typeof mount>) =>
    wrapper
      .findAll("[data-role='workspace-list'] > .workspace-card")
      .map((card) => card.attributes("data-workspace-id"));

  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
    window.localStorage.clear();
    document.body.innerHTML = "";
  });

  async function openMenuOf(wrapper: ReturnType<typeof mount>, workspaceId: string) {
    await wrapper.get(`[data-workspace-id='${workspaceId}'] .workspace-card__action--menu`).trigger("click");
    await nextTick();
  }
  const menuItems = () =>
    Array.from(document.body.querySelectorAll(".context-menu__item")).map((el) => el.textContent?.trim());

  it("draws the group as a header over its indented members and counts them", () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const wrapper = mount(SidebarPanel);

    expect(cardIds(wrapper)).toEqual(["g-1", "ws-A", "ws-B", "ws-C"]);
    const header = wrapper.get("[data-workspace-id='g-1']");
    expect(header.classes()).toContain("workspace-card--group");
    expect(header.text()).toContain("2 workspaces");
    const chevron = header.get(".workspace-card__actions > [data-role='group-chevron']");
    expect(chevron.element.previousElementSibling?.classList.contains("workspace-card__action--menu")).toBe(true);
    expect(header.findAll("[data-role='group-chevron']")).toHaveLength(1);
    expect(wrapper.get("[data-workspace-id='ws-A']").classes()).toContain("workspace-card--sub");
    expect(wrapper.get("[data-workspace-id='ws-C']").classes()).not.toContain("workspace-card--sub");
  });

  it("clicking a group folds it without opening anything, and remembers the fold per profile", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    await wrapper.get("[data-workspace-id='g-1']").trigger("click");
    await flushPromises();

    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(cardIds(wrapper)).toEqual(["g-1", "ws-C"]);
    expect(JSON.parse(window.localStorage.getItem("strideterm:collapsedGroups:default") || "[]")).toEqual(["g-1"]);

    await wrapper.get("[data-workspace-id='g-1']").trigger("click");
    expect(cardIds(wrapper)).toEqual(["g-1", "ws-A", "ws-B", "ws-C"]);
    expect(JSON.parse(window.localStorage.getItem("strideterm:collapsedGroups:default") || "[]")).toEqual([]);
  });

  it("starts folded when the profile remembered it, and survives unavailable storage", () => {
    window.localStorage.setItem("strideterm:collapsedGroups:default", JSON.stringify(["g-1"]));
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    expect(cardIds(mount(SidebarPanel))).toEqual(["g-1", "ws-C"]);

    window.localStorage.setItem("strideterm:collapsedGroups:default", "not json");
    const broken = mount(SidebarPanel);
    expect(cardIds(broken)).toEqual(["g-1", "ws-A", "ws-B", "ws-C"]);
  });

  it("unfolds a group when one of its members becomes the active workspace", async () => {
    window.localStorage.setItem("strideterm:collapsedGroups:default", JSON.stringify(["g-1"]));
    const store = useAppStore();
    const activeC = {
      activeWorkspaceId: "ws-C",
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-C" }],
    };
    store.payload = makePayload({ workspaces: grouped(), ...activeC });
    const wrapper = mount(SidebarPanel);
    expect(cardIds(wrapper)).toEqual(["g-1", "ws-C"]);

    store.payload = makePayload({
      workspaces: grouped(),
      activeWorkspaceId: "ws-B",
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-B" }],
    });
    await nextTick();
    await nextTick();

    expect(cardIds(wrapper)).toEqual(["g-1", "ws-A", "ws-B", "ws-C"]);
    expect(JSON.parse(window.localStorage.getItem("strideterm:collapsedGroups:default") || "[]")).toEqual([]);
  });

  it("shows the attention of a folded group's members on the group", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    addWorkspaceRequests("ws-A", 2);
    const wrapper = mount(SidebarPanel);
    await wrapper.get("[data-workspace-id='g-1']").trigger("click");

    expect(wrapper.get("[data-workspace-id='g-1'] .workspace-card__attention-count").text()).toBe("2");
  });

  it("offers every group, a new group and no 'remove' on a loose workspace", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "ws-C");

    expect(menuItems()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Move to Clients"),
        expect.stringContaining("Move to new group"),
      ]),
    );
    expect(menuItems().some((label) => label?.includes("Remove from group"))).toBe(false);
  });

  it("files a workspace through the store and reports a failure to the user", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const setWorkspaceGroup = vi.spyOn(store, "setWorkspaceGroup").mockRejectedValueOnce(new Error("save failed"));
    const notifications = useNotificationStore();
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "ws-C");
    (document.body.querySelector("[data-role='move-to-group']") as HTMLElement).click();
    await flushPromises();

    expect(setWorkspaceGroup).toHaveBeenCalledWith("ws-C", "g-1");
    expect(notifications.sessions[0].events[0].title).toBe("Move to group failed");
  });

  it("takes a member out of its group", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const setWorkspaceGroup = vi.spyOn(store, "setWorkspaceGroup").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "ws-A");
    expect(menuItems().some((label) => label?.includes("Move to Clients"))).toBe(false);
    (document.body.querySelector("[data-role='remove-from-group']") as HTMLElement).click();
    await flushPromises();

    expect(setWorkspaceGroup).toHaveBeenCalledWith("ws-A", "");
  });

  it("starts a new group that takes the workspace in", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const openGroupDialog = vi.spyOn(store, "openGroupDialog").mockImplementation(() => undefined);
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "ws-C");
    (document.body.querySelector("[data-role='move-to-new-group']") as HTMLElement).click();

    expect(openGroupDialog).toHaveBeenCalledWith({ assignWorkspaceId: "ws-C" });
  });

  it("does not offer grouping to a workspace that follows a parent", async () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        ...BASE_WORKSPACES,
        {
          id: "task-1",
          name: "Task",
          kind: "task",
          cwd: "/t",
          panels: [],
          icon: "T",
          color: "#fff",
          profileId: "default",
          task: { parentWorkspaceId: "ws-A", state: "idle" },
        },
      ],
    });
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "task-1");

    expect(menuItems().some((label) => label?.includes("Move to"))).toBe(false);
  });

  it("gives a group only Edit and Delete group", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: grouped() });
    const wrapper = mount(SidebarPanel);

    await openMenuOf(wrapper, "g-1");

    const labels = menuItems().join("|");
    expect(labels).toContain("Edit");
    expect(labels).toContain("Delete group");
    expect(labels).not.toContain("Create task agent");
    expect(labels).not.toContain("Create automation");
    expect(labels).not.toContain("Remove from list");
    expect(labels).not.toContain("Move to");
  });

  it("keeps groups out of the 'All workspaces' count", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: grouped(),
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
    });
    const wrapper = mount(SidebarPanel);
    expect(wrapper.get("[data-role='all-workspaces-title']").text()).toBe("All workspaces (3)");
  });
});

describe("SidebarPanel — GitLab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const gitlabWorkspace = {
    id: "ws-gl",
    name: "GitLab",
    cwd: "",
    panels: [],
    icon: "GL",
    color: "#fc6d26",
    profileId: "default",
    kind: "gitlab",
  };

  async function openMenu(wrapper: AnyApi): Promise<HTMLElement[]> {
    await wrapper.find('[data-workspace-id="ws-gl"] .workspace-card__action--menu').trigger("click");
    await nextTick();
    return [...document.querySelectorAll<HTMLElement>(".context-menu .context-menu__item")];
  }

  it("New branch opens the GitLab wizard, not Azure's or GitHub's, and automation is not offered on the inbox", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [BASE_WORKSPACES[0], gitlabWorkspace] });
    const gitlab = vi.spyOn(store, "openGitLabQuickFixWizard").mockImplementation(() => {});
    const github = vi.spyOn(store, "openGitHubQuickFixWizard").mockImplementation(() => {});
    const azure = vi.spyOn(store, "openQuickFixWizard").mockImplementation(() => {});

    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    const items = await openMenu(wrapper);
    const labels = items.map((el) => (el.textContent || "").trim());
    expect(labels.some((label) => label.includes("Create automation"))).toBe(false);
    items.find((el) => (el.textContent || "").includes("New branch"))?.click();
    await flushPromises();

    expect(gitlab).toHaveBeenCalledTimes(1);
    expect(github).not.toHaveBeenCalled();
    expect(azure).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("does not offer the Azure-only closed PR cleanup on a GitLab inbox", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [BASE_WORKSPACES[0], gitlabWorkspace] });
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    const labels = (await openMenu(wrapper)).map((el) => (el.textContent || "").trim());
    expect(labels.some((label) => label.includes("closed PR"))).toBe(false);
    wrapper.unmount();
  });

  it("shows a GitLab review child's merged state from the gitlab payload slice", async () => {
    const store = useAppStore();
    const payload = makePayload({
      workspaces: [
        BASE_WORKSPACES[0],
        {
          ...BASE_WORKSPACES[1],
          review: { provider: "gitlab", prKey: "gl:7:3", checkout: { mode: "managed-worktree" } },
        },
      ],
    }) as AnyApi;
    payload.gitlab = {
      pullRequests: {
        "gl:7:3": {
          pullRequest: { state: "merged", mergedAt: "2025-01-01T00:00:00Z" },
          checks: { failedCount: 1, pendingCount: 0, passedCount: 0 },
        },
      },
    };
    store.payload = payload;
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await flushPromises();
    const card = wrapper.find(`[data-workspace-id="${BASE_WORKSPACES[1].id}"]`);
    expect(card.classes()).toContain("workspace-card--pr-completed");
    expect(card.find(".workspace-card__checks-dot--failed").exists()).toBe(true);
    wrapper.unmount();
  });
});
