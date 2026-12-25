/**
 * Component test for NotificationCenter — verifies that the profile label
 * element renders when a notification session has a known meta.profileId.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import { nextTick } from "vue";
import NotificationCenter from "./NotificationCenter.vue";
import RunningAgentsPanel from "./RunningAgentsPanel.vue";
import { collectSupervisedAgents } from "../../app/selectors.js";
import { buildActivityForest } from "../../app/workspace-activity-tree.js";
import { projectPresentedForest } from "../../app/sidebar-presented-rows.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { apiKey } from "../../types/keys.js";
import { windowBackend } from "../../window-backend.js";
import { type AnyApi, makePayload } from "../../../test/helpers/NotificationCenter-harness.js";

describe("NotificationCenter — Agents tab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  /**
   * A supervised (task) workspace — the only thing the Agents tab lists now
   * (V3 review, Fáze 1). A hand-opened Claude Code panel stays a local session
   * state on its tab and card, so the tab, the sidebar and the chip agree.
   */
  function taskWorkspace(id: string, name: string, state: string, startedAt: number): AnyApi {
    return {
      id,
      name,
      profileId: "p1",
      kind: "task",
      cwd: `/tmp/${id}`,
      panels: [
        { id: "worker", title: "Worker Claude" },
        { id: "judge", title: "Judge Codex" },
      ],
      task: {
        taskId: `t-${id}`,
        state,
        workerPanelId: "worker",
        judgePanelId: "judge",
        startedAt,
        totalPausedMs: 0,
        pausedAt: null,
        finishedAt: null,
      },
    };
  }

  /** A live agent-like session in a plain workspace — never an Agents row. */
  const PLAIN_SESSIONS = {
    "ws-a:sh": {
      workspaceId: "ws-a",
      panelId: "sh",
      activity: "running",
      agentLike: true,
      hasUserInput: true,
      activityStartedAt: Date.now() - 2 * 60 * 60 * 1000,
    },
  };

  const BUSY_TASK = taskWorkspace("ws-task", "Task One", "running", Date.now() - 2 * 60 * 60 * 1000);

  function busyPayload(): AnyApi {
    const payload = makePayload({ attention: { sessions: PLAIN_SESSIONS, alerts: [] } });
    payload.appState.workspaces = [...payload.appState.workspaces, BUSY_TASK];
    return payload;
  }

  it("adds an Agents tab that switches, and lists it in the narrow hamburger fallback too", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = busyPayload();
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();

    const tabs = wrapper.findAll(".notification-center__tab").map((t) => t.text());
    expect(tabs.some((t) => t.includes("Agents"))).toBe(true);

    const agentsTab = wrapper.findAll(".notification-center__tab").find((t) => t.text().includes("Agents"))!;
    await agentsTab.trigger("click");
    expect(wrapper.find(".agent-run-list").exists()).toBe(true);

    // Hamburger fallback (rendered alongside; CSS decides which is visible).
    await wrapper.get(".notification-center__tabmenu-toggle").trigger("click");
    const menuItems = wrapper.findAll(".notification-center__tabmenu-item").map((i) => i.text());
    expect(menuItems.some((t) => t.includes("Agents"))).toBe(true);
  });

  it("keeps the tab in the bar when nothing runs and says so", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload();
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();
    const agentsTab = wrapper.findAll(".notification-center__tab").find((t) => t.text().includes("Agents"))!;
    expect(agentsTab).toBeTruthy();
    await agentsTab.trigger("click");

    expect(wrapper.find(".agent-run-list").exists()).toBe(false);
    expect(wrapper.get(".notification-center__empty").text()).toBe("No agents running.");
  });

  it("renders the very same rows the sidebar surface renders over the same input", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = busyPayload();
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await wrapper
      .findAll(".notification-center__tab")
      .find((t) => t.text().includes("Agents"))!
      .trigger("click");

    const tabKeys = wrapper.findAll(".agent-run-item").map((r) => r.attributes("data-agent-key"));

    // The surface, over the identical input. It draws its hierarchy through
    // the activity forest now, so the rows arrive as clusters — but the AGENT
    // rows in them must still be exactly the tab's.
    const rows = collectSupervisedAgents({
      workspaces: appStore.filteredWorkspaces as AnyApi,
      workspaceGrid: appStore.workspaceGrid,
    });
    const surface = mount(RunningAgentsPanel, {
      props: {
        clusters: projectPresentedForest({
          live: buildActivityForest({
            selected: rows.map((row) => ({
              key: row.key,
              workspaceId: row.hostWorkspaceId,
              metric: row.startedAtMs ? -row.startedAtMs : Number.NEGATIVE_INFINITY,
              payload: row,
            })),
            workspaces: appStore.filteredWorkspaces as AnyApi,
          }),
          lockedForest: null,
          isAlive: () => true,
        }),
        now: Date.now(),
      },
    });
    const surfaceKeys = surface.findAll('[data-role="activity-node-row"]').map((r) => r.attributes("data-row-key"));

    // The plain `ws-a:sh` agent session is in the payload and in neither list.
    expect(tabKeys).toEqual(["ws-task:worker"]);
    expect(tabKeys).toEqual(surfaceKeys);
  });

  it("a plain agent-like session is neither listed nor counted", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    // Only the plain session runs — no task anywhere.
    appStore.payload = makePayload({ attention: { sessions: PLAIN_SESSIONS, alerts: [] } });
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await wrapper
      .findAll(".notification-center__tab")
      .find((t) => t.text().includes("Agents"))!
      .trigger("click");

    expect(wrapper.find(".agent-run-list").exists()).toBe(false);
    expect(wrapper.get(".notification-center__empty").text()).toBe("No agents running.");
    // …and the tab badge stays away too.
    expect(wrapper.find(".notification-center__tab-badge").exists()).toBe(false);
  });

  it("clicking a row navigates and resolves no notification thread", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    // The agent runs in a DIFFERENT workspace than the active one, so the
    // workspace activation is exercised too.
    const base = makePayload();
    base.appState.workspaces = [
      ...base.appState.workspaces,
      taskWorkspace("ws-b", "WsB", "running", Date.now() - 60_000),
    ];
    appStore.payload = base;
    notifStore.panelOpen = true;
    notifStore.add({ title: "Task done", kind: "completed", workspaceId: "ws-a", viewId: "ws-a:sh" });

    const inGrid = vi.fn().mockResolvedValue(undefined);
    const view = vi.fn().mockResolvedValue(undefined);
    (appStore as AnyApi).activateWorkspaceInGrid = inGrid;
    (appStore as AnyApi).activateView = view;
    const setState = vi.spyOn(notifStore, "setState");
    const clearOnBackend = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await wrapper
      .findAll(".notification-center__tab")
      .find((t) => t.text().includes("Agents"))!
      .trigger("click");
    await wrapper.get(".agent-run-item").trigger("click");
    await flushPromises();

    expect(inGrid).toHaveBeenCalledWith("ws-b");
    expect(view).toHaveBeenCalledWith("ws-b:worker");
    expect(setState).not.toHaveBeenCalled();
    expect(clearOnBackend).not.toHaveBeenCalled();
    expect(notifStore.sessions[0].state).toBe("finished");
  });

  it("switches to the Agents tab when the chip asks the store to open it", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = busyPayload();
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();
    expect(wrapper.find(".agent-run-list").exists()).toBe(false);

    notifStore.openPanelOnTab("agents");
    await nextTick();
    await nextTick();

    expect(wrapper.find(".agent-run-list").exists()).toBe(true);
    // Purely a UI seam — no thread state, no badge.
    expect(notifStore.sessions).toEqual([]);
    expect(notifStore.unreadCount).toBe(0);
  });
});

describe("NotificationCenter — supervised task result details", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("shows task assignment, diff, stale status, and review actions only for the matching completed task", async () => {
    const app = useAppStore();
    app.payload = {
      ...makePayload(),
      taskRunner: {
        "ws-a": {
          taskId: "task-1",
          state: "completed",
          startedAt: "2026-01-01T00:00:00Z",
          description: "Fix the parser",
          rounds: [{ judgeReason: "Parser fixed", checks: [{ label: "Parser tests", passed: true }] }],
        },
      },
    } as AnyApi;
    vi.spyOn(app, "getApi").mockReturnValue({
      gitTaskResult: vi.fn().mockResolvedValue({
        files: [{ path: "src/parser.ts", status: "modified" }],
        diff: "+fixed",
        baselineHead: "base",
        currentHead: "head-2",
        verifiedHead: "head-1",
        dirty: false,
        truncated: false,
      }),
    } as AnyApi);
    const notifications = useNotificationStore();
    notifications.panelOpen = true;
    notifications.add({
      workspaceId: "ws-a",
      viewId: "ws-a:worker",
      category: "task",
      title: "Task completed",
      body: "Judge: Looks good",
      kind: "completed",
      reviewable: true,
    });
    const wrapper = mount(NotificationCenter);
    const details = wrapper.get(".notification-item__task-result");
    await details.get("summary").trigger("click");
    await flushPromises();
    expect(details.text()).toContain("Fix the parser");
    expect(details.text()).toContain("Parser fixed");
    expect(details.text()).toContain("Passed · Parser tests");
    expect(details.text()).toContain("src/parser.ts");
    expect(details.text()).toContain("changed since this task was verified");
    expect(details.text()).toContain("Continue working");
    expect(details.text()).toContain("Open Worktrees");
    expect(details.text()).toContain("Mark reviewed");
    wrapper.unmount();
  });
});

describe("NotificationCenter — alert card density", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("the card is two rows: a head with the meta inline, and a single-line body", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload();
    notifStore.panelOpen = true;
    notifStore.add({
      title: "WsA › Shell",
      body: "Claude Code in WsA finished.",
      kind: "completed",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    const content = wrapper.get(".notification-item__content");
    // Exactly two block children: the head row and the body row.
    const rows = content.element.children;
    expect(rows.length).toBe(2);
    expect(rows[0].className).toContain("notification-item__head");
    expect(rows[1].className).toContain("notification-item__body");
    // The profile tag no longer owns a row of its own.
    expect(content.find(".notification-item__body .notification-item__profile-label").exists()).toBe(false);
  });

  it("a pull request card leads with the PR title on its own row, the event beside the time", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload();
    notifStore.panelOpen = true;
    const pullRequestTitle = "Retry the outbox when the broker restarts in the middle of a batch";
    notifStore.add({
      title: `New pull request: ACME_CORE / orders-core — ${pullRequestTitle}`,
      body: "#33007 by Doe, Jane",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "azure:33007",
      meta: { provider: "azure-devops", kind: "pr-new", profileId: "p1", draftState: "ready", pullRequestTitle },
    });
    notifStore.add({
      title: "New comment on orders-core #33008",
      body: "Jana: looks good",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "azure:33008",
      meta: { provider: "azure-devops", kind: "pr-new-comment", profileId: "p1", pullRequestTitle: "Fix login" },
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    const cards = wrapper.findAll(".notification-item");
    const card = (prTitle: string) =>
      cards.find((c) => c.findAll(".notification-item__pr-title").some((el) => el.text() === prTitle))!;
    const created = card(pullRequestTitle);
    expect(created.get(".notification-item__title").text()).toBe("New pull request: ACME_CORE / orders-core");
    expect(created.get(".notification-item__pr-title").attributes("title")).toBe(pullRequestTitle);
    expect(created.get(".notification-item__body").text()).toBe("#33007 by Doe, Jane");
    expect(created.get(".notification-item__head .notification-item__pr-state").text()).toBe("Ready");

    const commented = card("Fix login");
    expect(commented.get(".notification-item__title").text()).toBe("New comment on orders-core #33008");
    expect(commented.get(".notification-item__body").text()).toBe("Jana: looks good");
  });
});

describe("NotificationCenter — Performance tab availability", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  // The remote/mobile client has no Electron process metrics, but the panel's
  // terminal counters (WebGL vs DOM renderer) are measured client-side — so the
  // tab has to be reachable from a phone too.
  it("offers the tab even when the transport has no process metrics", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.supportsPerformanceMetrics = false;
    notifStore.panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await nextTick();

    const tab = wrapper.findAll(".notification-center__tab").find((b) => b.text().includes("Performance"));
    expect(tab).toBeDefined();
    expect(tab!.attributes("title")).toContain("Terminal rendering activity for this client");
    // The narrow-panel dropdown (the one a phone actually gets) lists it too.
    await wrapper.get(".notification-center__tabmenu-toggle").trigger("click");
    expect(wrapper.findAll(".notification-center__tabmenu-item").some((b) => b.text().includes("Performance"))).toBe(
      true,
    );
  });
});

describe("NotificationCenter — Usage tab availability", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    windowBackend.value = { kind: "local" };
  });

  it("shows Usage on the local desktop when the transport exposes readAgentUsage, including the compact menu", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    const readAgentUsage = vi.fn().mockResolvedValue([]);
    appStore.getApi = (() => ({ isRemote: false, readAgentUsage })) as AnyApi;
    useNotificationStore().panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await flushPromises();
    appStore.activeSessionId = "session-old";
    expect(wrapper.findAll(".notification-center__tab").some((tab) => tab.text().includes("Usage"))).toBe(true);
    await wrapper
      .findAll(".notification-center__tab")
      .find((tab) => tab.text().includes("Usage"))!
      .trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".notification-center__body--usage")).toHaveLength(1);
    expect(readAgentUsage).toHaveBeenNthCalledWith(1, "session-old");
    appStore.activeSessionId = "session-new";
    await flushPromises();
    expect(readAgentUsage).toHaveBeenNthCalledWith(2, "session-new");
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    await wrapper.get(".notification-center__tabmenu-toggle").trigger("click");
    expect(wrapper.findAll(".notification-center__tabmenu-item").some((item) => item.text().includes("Usage"))).toBe(
      true,
    );
    wrapper.unmount();
  });

  it("scopes paired landscape styling to the active Usage tab", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.isRemoteTransport = true;
    appStore.getApi = (() => ({ isRemote: true, readAgentUsage: vi.fn().mockResolvedValue([]) })) as AnyApi;
    useNotificationStore().panelOpen = true;

    const wrapper = mount(NotificationCenter);
    await flushPromises();
    await wrapper
      .findAll(".notification-center__tab")
      .find((tab) => tab.text().includes("Usage"))!
      .trigger("click");
    expect(wrapper.get(".notification-center").classes()).toContain("notification-center--paired-usage");

    await wrapper
      .findAll(".notification-center__tab")
      .find((tab) => tab.text().includes("Performance"))!
      .trigger("click");
    expect(wrapper.get(".notification-center").classes()).not.toContain("notification-center--paired-usage");
    wrapper.unmount();
  });

  it("routes Usage navigation from another tab through the notification store and focuses the dock", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.getApi = (() => ({ isRemote: false, readAgentUsage: vi.fn().mockResolvedValue([]) })) as AnyApi;
    const notifications = useNotificationStore();
    notifications.panelOpen = true;
    const wrapper = mount(NotificationCenter, { attachTo: document.body });
    await nextTick();

    await wrapper
      .findAll(".notification-center__tab")
      .find((tab) => tab.text().includes("Performance"))!
      .trigger("click");
    notifications.closePanel();
    await nextTick();
    notifications.openPanelOnTab("usage");
    notifications.requestFocus();
    await flushPromises();

    expect(notifications.panelOpen).toBe(true);
    expect(wrapper.findAll(".notification-center__body--usage")).toHaveLength(1);
    expect(document.activeElement).toBe(wrapper.get(".notification-center").element);

    wrapper.unmount();
  });

  it("emits the bottom bar pin preference from its Usage control", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.getApi = (() => ({ isRemote: false, readAgentUsage: vi.fn().mockResolvedValue([]) })) as AnyApi;
    const wrapper = mount(NotificationCenter, { props: { usageStatusBarVisible: false } });
    useNotificationStore().panelOpen = true;
    await nextTick();
    await wrapper
      .findAll(".notification-center__tab")
      .find((tab) => tab.text().includes("Usage"))!
      .trigger("click");
    await nextTick();
    await wrapper.get("input.notification-center__usage-pin-checkbox").setValue(true);
    await wrapper.get("input.notification-center__usage-pin-checkbox").setValue(false);

    expect(wrapper.emitted("usage-status-bar-visibility")).toEqual([[true], [false]]);
    wrapper.unmount();
  });

  it.each([
    ["an old transport", false, undefined],
    ["a remote transport without the method", true, undefined],
  ])("hides Usage for %s", async (_description, isRemote, readAgentUsage) => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.getApi = (() => ({ isRemote, readAgentUsage })) as AnyApi;
    appStore.isRemoteTransport = isRemote as boolean;
    useNotificationStore().panelOpen = true;
    const wrapper = mount(NotificationCenter);
    await nextTick();
    expect(wrapper.findAll(".notification-center__tab").some((tab) => tab.text().includes("Usage"))).toBe(false);
    await wrapper.get(".notification-center__tabmenu-toggle").trigger("click");
    expect(wrapper.findAll(".notification-center__tabmenu-item").some((item) => item.text().includes("Usage"))).toBe(
      false,
    );
    wrapper.unmount();
  });

  it("shows read-only Usage for a paired mobile transport and supports notification navigation", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.isRemoteTransport = true;
    const readAgentUsage = vi.fn().mockResolvedValue([]);
    appStore.getApi = (() => ({ isRemote: true, readAgentUsage })) as AnyApi;
    const notifications = useNotificationStore();
    notifications.panelOpen = true;
    const wrapper = mount(NotificationCenter, { attachTo: document.body });
    await flushPromises();
    appStore.activeSessionId = "phone-session";
    await flushPromises();

    expect(wrapper.findAll(".notification-center__tab").some((tab) => tab.text().includes("Usage"))).toBe(true);
    notifications.openPanelOnTab("usage");
    await flushPromises();
    expect(wrapper.findAll(".notification-center__body--usage")).toHaveLength(1);
    expect(wrapper.find(".notification-center__usage-pin").exists()).toBe(true);

    wrapper.unmount();
  });

  it("shows Usage for a paired desktop window when the transport exposes readAgentUsage", async () => {
    const appStore = useAppStore();
    appStore.payload = makePayload() as AnyApi;
    appStore.isRemoteTransport = true;
    appStore.getApi = (() => ({ isRemote: true, readAgentUsage: vi.fn() })) as AnyApi;
    windowBackend.value = {
      kind: "peer",
      hostId: "host-12345678",
      hostLabel: "Paired desktop",
      remoteProfileId: "profile-1",
      clientId: "client-12345678",
      terminalFontSize: 14,
    };
    useNotificationStore().panelOpen = true;
    const wrapper = mount(NotificationCenter);
    await nextTick();
    expect(wrapper.findAll(".notification-center__tab").some((tab) => tab.text().includes("Usage"))).toBe(true);
    wrapper.unmount();
  });
});

describe("NotificationCenter — review notification navigation", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it.each([
    {
      provider: "azure-devops" as const,
      inboxKind: "azure",
      connectionKey: "azureDevops",
      connectionId: "ado-1",
      prKey: "ado:1",
    },
    {
      provider: "github" as const,
      inboxKind: "github",
      connectionKey: "github",
      connectionId: "gh-1",
      prKey: "github:42",
    },
    {
      provider: "gitlab" as const,
      inboxKind: "gitlab",
      connectionKey: "gitlab",
      connectionId: "gl-1",
      prKey: "gl-1:7:3",
    },
  ])("routes the $provider notification to its exact profile inbox and PR", async (target) => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const workspaceId = `ws-${target.inboxKind}`;
    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Profile Alpha", color: "", workspaceIds: ["ws-a", workspaceId] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          { id: "ws-a", name: "WsA", profileId: "p1", kind: "terminal", panels: [] },
          { id: workspaceId, name: "Provider Inbox", profileId: "p1", kind: target.inboxKind, panels: [] },
        ],
        settings: {
          integrations: {
            [target.connectionKey]: {
              connections: [{ id: target.connectionId, profileId: "p1", enabled: true }],
            },
          },
        },
      },
    }) as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "Review requested",
      body: "Please review this pull request",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: target.prKey,
      meta: {
        kind: "pipeline",
        checkState: "failed",
        provider: target.provider,
        connectionId: target.connectionId,
        prKey: target.prKey,
        profileId: "p1",
      },
    });
    const activateWorkspace = vi.spyOn(appStore, "activateWorkspaceInGrid").mockResolvedValue();
    const clear = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await wrapper.get(".notification-item").trigger("click");
    await flushPromises();

    expect(activateWorkspace).toHaveBeenCalledWith(workspaceId);
    expect(appStore.inboxPullRequestFocus).toEqual({
      provider: target.provider,
      connectionId: target.connectionId,
      prKey: target.prKey,
      profileId: "p1",
      workspaceId,
      ts: expect.any(Number),
    });
    expect(clear).not.toHaveBeenCalled();
    expect(notifStore.sessions[0].state).toBe("finished");
    expect(notifStore.sessions[0].meta?.checkState).toBe("failed");
  });

  it("opens the existing matching review workspace and requests its exact comment", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const workspaceId = "review-ws";
    const target = { kind: "github-review-comment", commentId: "501", threadId: "499" } as const;
    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Profile Alpha", color: "", workspaceIds: ["ws-a", workspaceId] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          { id: "ws-a", name: "WsA", profileId: "p1", kind: "terminal", panels: [] },
          {
            id: workspaceId,
            name: "Review",
            profileId: "p1",
            kind: "github",
            panels: [],
            review: { provider: "github", connectionId: "gh-1", prKey: "github:42" },
          },
        ],
        settings: {
          integrations: { github: { connections: [{ id: "gh-1", profileId: "p1", enabled: true }] } },
        },
      },
    }) as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "New comment",
      body: "Someone commented",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "github:42",
      meta: {
        kind: "pr-new-comment",
        provider: "github",
        connectionId: "gh-1",
        prKey: "github:42",
        profileId: "p1",
        commentTarget: target,
        reviewWorkspaceId: "",
        existingWorkspaceId: "",
      },
    });
    const activateWorkspace = vi.spyOn(appStore, "activateWorkspaceInGrid").mockResolvedValue();

    const wrapper = mount(NotificationCenter);
    await wrapper.get(".notification-item").trigger("click");
    await flushPromises();

    expect(activateWorkspace).toHaveBeenCalledWith(workspaceId);
    expect(appStore.reviewCommentFocus).toMatchObject({
      provider: "github",
      connectionId: "gh-1",
      prKey: "github:42",
      profileId: "p1",
      workspaceId,
      target,
    });
    expect(appStore.inboxPullRequestFocus).toBeNull();
    appStore.clearReviewCommentFocus(appStore.reviewCommentFocus!.requestId);
  });
});

describe("NotificationCenter — GitLab review notifications", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("labels the row and merge request icon after GitLab and tints it with the gitlab class", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "New merge request in group/project !3",
      body: "Improve startup",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "gl-1:7:3",
      meta: { provider: "gitlab", kind: "pr-new", reviewActionKind: "pr-new", prKey: "gl-1:7:3", profileId: "p1" },
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();

    expect(wrapper.find('svg[aria-label="GitLab merge request"]').exists()).toBe(true);
    expect(wrapper.find(".notification-item--review-gitlab").exists()).toBe(true);
    expect(wrapper.find(".notification-item--review-azure").exists()).toBe(false);
  });

  it("names a draft GitLab notification a merge request, not a pull request", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "New merge request in group/project !4",
      body: "WIP",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "gl-1:7:4",
      meta: {
        provider: "gitlab",
        kind: "pr-new",
        reviewActionKind: "pr-new",
        prKey: "gl-1:7:4",
        profileId: "p1",
        draftState: "draft",
      },
    });
    const wrapper = mount(NotificationCenter);
    await nextTick();
    expect(wrapper.get(".notification-item__pr-state").attributes("aria-label")).toBe("Draft merge request");
  });

  it("opens the existing GitLab review workspace and requests the exact discussion note", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const target = { kind: "gitlab-discussion-note", discussionId: "abc123", noteId: "501" } as const;
    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Profile Alpha", color: "", workspaceIds: ["ws-a", "review-gl"] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          { id: "ws-a", name: "WsA", profileId: "p1", kind: "terminal", panels: [] },
          {
            id: "review-gl",
            name: "Review",
            profileId: "p1",
            kind: "terminal",
            panels: [],
            review: { provider: "gitlab", connectionId: "gl-1", prKey: "gl-1:7:3" },
          },
        ],
        settings: { integrations: { gitlab: { connections: [{ id: "gl-1", profileId: "p1", enabled: true }] } } },
      },
    }) as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "New comment",
      body: "Someone commented",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "gl-1:7:3",
      meta: {
        kind: "pr-new-comment",
        provider: "gitlab",
        connectionId: "gl-1",
        prKey: "gl-1:7:3",
        profileId: "p1",
        commentTarget: target,
      },
    });
    const activateWorkspace = vi.spyOn(appStore, "activateWorkspaceInGrid").mockResolvedValue();

    const wrapper = mount(NotificationCenter);
    await wrapper.get(".notification-item").trigger("click");
    await flushPromises();

    expect(activateWorkspace).toHaveBeenCalledWith("review-gl");
    expect(appStore.reviewCommentFocus).toMatchObject({ provider: "gitlab", prKey: "gl-1:7:3", target });
    appStore.clearReviewCommentFocus(appStore.reviewCommentFocus!.requestId);
  });

  it("does not route a notification of an unknown provider anywhere (never to the Azure inbox)", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Alpha", color: "", workspaceIds: ["ws-a", "ws-az"] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          { id: "ws-a", name: "WsA", profileId: "p1", kind: "terminal", panels: [] },
          { id: "ws-az", name: "Azure", profileId: "p1", kind: "azure", panels: [] },
        ],
        settings: { integrations: { azureDevops: { connections: [{ id: "c", profileId: "p1", enabled: true }] } } },
      },
    }) as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "Review requested",
      body: "x",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "c:1",
      meta: { kind: "pr-new", provider: "bitbucket", connectionId: "c", prKey: "c:1", profileId: "p1" },
    });
    const activateWorkspace = vi.spyOn(appStore, "activateWorkspaceInGrid").mockResolvedValue();

    const wrapper = mount(NotificationCenter);
    await wrapper.get(".notification-item").trigger("click");
    await flushPromises();

    expect(activateWorkspace).not.toHaveBeenCalledWith("ws-az");
    expect(appStore.inboxPullRequestFocus).toBeNull();
  });
});

describe("NotificationCenter — Attachments tab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("loads and deletes attachments for the active workspace", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;

    const attachmentList = vi.fn().mockResolvedValue([
      {
        transferId: "transfer-1",
        path: ".strideterm/attachments/transfer-1/report.txt",
        size: 12,
        sha256: "a".repeat(64),
        name: "report.txt",
      },
    ]);
    const attachmentDelete = vi.fn().mockResolvedValue({ ok: true });
    const wrapper = mount(NotificationCenter, {
      global: {
        provide: {
          [apiKey as symbol]: { attachmentList, attachmentDelete },
        },
      },
    });

    const tab = wrapper.findAll(".notification-center__tab").find((button) => button.text().includes("Attachments"));
    expect(tab).toBeDefined();
    await tab!.trigger("click");
    await flushPromises();

    expect(attachmentList).toHaveBeenCalledWith({ workspaceId: "ws-a" });
    expect(wrapper.get("[data-role='workspace-attachments']").text()).toContain("report.txt");
    expect(wrapper.find(".workspace-attachments__body").exists()).toBe(true);
    await wrapper.get(".notification-center__tabmenu-toggle").trigger("click");
    expect(
      wrapper.findAll(".notification-center__tabmenu-item").some((item) => item.text().includes("Attachments")),
    ).toBe(true);

    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    await wrapper.get("[data-role='attachment-menu-trigger']").trigger("click");
    document.body.querySelector<HTMLButtonElement>(".workspace-attachments__menu-delete")!.click();
    await flushPromises();
    expect(attachmentDelete).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      transferId: "transfer-1",
      name: "report.txt",
    });
  });

  it("does not apply alert keyboard commands while the attachments tab is active", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "Needs input",
      kind: "waiting",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });

    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll(".notification-center__tab")
      .find((button) => button.text().includes("Attachments"))!
      .trigger("click");

    const event = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    wrapper.get(".notification-center").element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("leaves alert keyboard commands to a text field typed in inside the panel", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "Needs input",
      kind: "waiting",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });
    const markAllRead = vi.spyOn(notifStore, "markAllRead");
    const wrapper = mount(NotificationCenter);
    const note = document.createElement("textarea");
    wrapper.get(".notification-center").element.appendChild(note);

    for (const [key, shiftKey] of [
      ["A", true],
      ["s", false],
      ["j", false],
      ["d", false],
      ["Enter", false],
    ] as const) {
      const event = new KeyboardEvent("keydown", { key, shiftKey, cancelable: true, bubbles: true });
      note.dispatchEvent(event);
      expect(event.defaultPrevented, key).toBe(false);
    }
    expect(markAllRead).not.toHaveBeenCalled();
    expect(notifStore.sessions).toHaveLength(1);
  });
});

describe("NotificationCenter — Connections tab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("shows Telegram and phone management together and links to Mobile settings", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload({ telegram: { connections: [] } }) as AnyApi;
    notifStore.panelOpen = true;
    const openSettings = vi.spyOn(appStore, "openSettingsDialog").mockImplementation(() => undefined as AnyApi);
    const openRemoteAccess = vi.spyOn(appStore, "openRemoteAccessDialog").mockImplementation(() => undefined as AnyApi);
    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll(".notification-center__tab")
      .find((button) => button.text().includes("Connections"))!
      .trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("Telegram");
    expect(wrapper.text()).toContain("Phones");
    expect(wrapper.text()).toContain("No phones paired yet.");
    const connectionsBody = wrapper.find(".notification-center__body--connections");
    expect(connectionsBody.text().indexOf("Phones")).toBeLessThan(connectionsBody.text().indexOf("Telegram"));
    expect(connectionsBody.find('[aria-label="Mobile settings"]').attributes("title")).toBe(
      "Open Remote Access → Mobile",
    );
    expect(connectionsBody.find('[aria-label="Telegram settings"]').attributes("title")).toContain(
      "Open Settings → Telegram",
    );
    const connectionsTab = wrapper
      .findAll(".notification-center__tab")
      .find((button) => button.text().includes("Connections"))!;
    expect(connectionsTab.attributes("title")).toBe(
      "Telegram and paired phone connections, including access and session status.",
    );
    expect(connectionsTab.find("svg").exists()).toBe(true);
    await wrapper
      .findAll("button")
      .find((button) => button.attributes("aria-label") === "Mobile settings")!
      .trigger("click");
    expect(openRemoteAccess).toHaveBeenCalledWith({ mode: "mobile", mobileView: "phones" });
    await connectionsBody.find('[aria-label="Telegram settings"]').trigger("click");
    expect(openSettings).toHaveBeenCalledWith({ initialTab: "telegram" });
  });

  it("keeps phone management unavailable on remote transports", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload({ telegram: { connections: [] } }) as AnyApi;
    appStore.isRemoteTransport = true;
    notifStore.panelOpen = true;
    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll(".notification-center__tab")
      .find((button) => button.text().includes("Connections"))!
      .trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("Phone management is available in Remote Access on the desktop app.");
    expect(wrapper.find("[data-role='mobile-device-list']").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Mobile settings");
  });
});

describe("NotificationCenter — Snoozed reminders", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  function addQuestion() {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "AskUserQuestion",
      body: "AskUserQuestion",
      kind: "waiting",
      workspaceId: "ws-a",
      workspaceName: "Backend API",
      tabName: "Codex",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });
    return { notifStore, session: notifStore.sessions[0] };
  }

  function addSnoozedQuestion() {
    const { notifStore, session } = addQuestion();
    notifStore.snooze(session.id);
    return { notifStore, session };
  }

  it.each([30, 60])("snoozes a pending request for %i minutes using the arrow", async (minutes) => {
    const { notifStore, session } = addQuestion();
    const snooze = vi.spyOn(notifStore, "snooze");
    const wrapper = mount(NotificationCenter);
    const select = wrapper.get('button[aria-label="More snooze options"]');
    await select.trigger("click");
    expect(snooze).not.toHaveBeenCalled();
    expect(notifStore.panelOpen).toBe(true);
    const option = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.trim() === `Snooze ${minutes} min`,
    );
    expect(option).toBeTruthy();
    option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(snooze).toHaveBeenCalledExactlyOnceWith(session.id, minutes * 60_000);
    expect(wrapper.find("#notification-snoozed-items").exists()).toBe(true);
    wrapper.unmount();
  });

  it.each(["button", "shortcut"])("keeps the ten-minute default for the %s", async (action) => {
    const { notifStore, session } = addQuestion();
    const snooze = vi.spyOn(notifStore, "snooze");
    const wrapper = mount(NotificationCenter);
    if (action === "shortcut") await wrapper.get("aside").trigger("keydown", { key: "s" });
    else
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Snooze 10 min")!
        .trigger("click");
    expect(snooze).toHaveBeenCalledExactlyOnceWith(session.id, 600_000);
    wrapper.unmount();
  });

  it("updates the countdown without changing the exact reminder time", async () => {
    vi.useFakeTimers();
    try {
      addSnoozedQuestion();
      const wrapper = mount(NotificationCenter);
      const time = wrapper.get(".notification-snoozed-item__reminder");
      const exact = time.attributes("datetime");
      expect(time.text()).toContain("in 10 min");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(time.text()).toContain("in 8 min");
      expect(time.attributes("datetime")).toBe(exact);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a collapsed reminder and brings it back without resolving it", async () => {
    const { notifStore, session } = addSnoozedQuestion();
    const wrapper = mount(NotificationCenter, { attachTo: document.body });
    await nextTick();

    const toggle = wrapper.find(".notification-inbox__section--snoozed .notification-inbox__disclosure");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    const reminder = wrapper.get(`[data-notification-session="${session.id}"]`);
    expect(wrapper.get("#notification-snoozed-items").attributes("style")).toContain("display: none");

    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get("#notification-snoozed-items").attributes("style") || "").not.toContain("display: none");
    expect(reminder.text()).toContain("Backend API · Codex");
    expect(reminder.text()).toContain("Still waiting");
    expect(reminder.find("time").attributes("aria-label")).toContain("Reminder at");

    await reminder.get("button").trigger("click");
    await nextTick();
    expect(notifStore.sessions[0].snoozedUntil).toBe(0);
    expect(notifStore.sessions[0].state).toBe("waiting");
    expect(wrapper.find(".notification-inbox__section--snoozed").exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get(`[data-notification-session="${session.id}"]`).element);
    wrapper.unmount();
  });

  it("opens a snoozed target in the expanded group without waking it", async () => {
    const { notifStore, session } = addSnoozedQuestion();
    const wrapper = mount(NotificationCenter, { attachTo: document.body });
    await nextTick();
    notifStore.openPanelOnSession(session.id);
    await nextTick();
    await nextTick();

    const row = wrapper.get(`[data-notification-session="${session.id}"]`);
    expect(
      wrapper.find(".notification-inbox__section--snoozed .notification-inbox__disclosure").attributes("aria-expanded"),
    ).toBe("true");
    expect(document.activeElement).toBe(row.element);
    expect(notifStore.sessions[0].snoozedUntil).toBeGreaterThan(Date.now());
    expect(notifStore.sessions[0].state).toBe("waiting");
    wrapper.unmount();
  });
});

describe("NotificationCenter — work result status", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    useAppStore().payload = makePayload();
    useNotificationStore().panelOpen = true;
  });

  it("labels the agent turn, completed task, and exit-zero command, including after review", async () => {
    const store = useNotificationStore();
    const rows = [
      { viewId: "agent-stop", category: "terminal", reviewable: true, label: "Agent turn completed" },
      { viewId: "task-done", category: "task", reviewable: true, label: "Task completed" },
      { viewId: "command-exit-zero", category: "terminal", exitCode: 0, label: "Command succeeded" },
    ];
    for (const { viewId, category, reviewable, exitCode } of rows) {
      store.add({
        viewId,
        workspaceId: "ws-a",
        category,
        reviewable,
        title: "Work finished",
        kind: "completed",
        meta: { profileId: "p1", exitCode },
      });
    }

    const wrapper = mount(NotificationCenter);
    await nextTick();
    const review = wrapper.get(".notification-inbox__section--review");
    const activity = wrapper.get(".notification-inbox__section--activity");
    const showActivity = activity.get(".notification-inbox__disclosure");
    if (showActivity.attributes("aria-expanded") === "false") await showActivity.trigger("click");
    for (const { viewId, reviewable, label } of rows) {
      const row = (reviewable ? review : activity).get(`[data-notification-session="ws-a:${viewId}"]`);
      const icon = row.get(".notification-item__success-icon.lucide-circle-check");
      expect(icon.attributes("role")).toBe("img");
      expect(icon.attributes("aria-label")).toBe(label);
      expect(icon.attributes("aria-hidden")).toBeUndefined();
      expect(row.get(".notification-item__icon").attributes("title")).toBe(label);
    }

    const mark = review.get('[data-notification-session="ws-a:agent-stop"] [data-testid="notification-mark-reviewed"]');
    expect(mark.get(".lucide-check-check").attributes("aria-hidden")).toBe("true");
    expect(mark.attributes("aria-label")).toBe("Mark reviewed");
    await mark.trigger("click");
    expect(review.find('[data-notification-session="ws-a:agent-stop"]').exists()).toBe(false);
    const archived = activity.get('[data-notification-session="ws-a:agent-stop"]');
    expect(archived.classes()).toContain("notification-item--resolved");
    expect(archived.isVisible()).toBe(true);
    expect(archived.get(".notification-item__success-icon").attributes("aria-label")).toBe("Agent turn completed");
    wrapper.unmount();
  });

  it("keeps decisions, quiet events, unknown results, failures, and provider events out of the green status", async () => {
    const store = useNotificationStore();
    store.add({
      workspaceId: "ws-a",
      title: "Earlier turn finished",
      viewId: "question",
      kind: "completed",
      category: "terminal",
      reviewable: true,
    });
    const events = [
      { viewId: "question", kind: "question", category: "terminal" },
      { viewId: "quiet", kind: "info", category: "terminal", exitCode: 0 },
      { viewId: "unknown", kind: "completed", category: "terminal" },
      { viewId: "failed-command", kind: "completed", category: "terminal", exitCode: 1, reviewable: true },
      { viewId: "terminal-error", kind: "error", category: "terminal" },
      { viewId: "failed-task", kind: "waiting", category: "task", taskFailure: true },
      { viewId: "review", kind: "review", category: "review" },
      { viewId: "pipeline", kind: "completed", category: "review", exitCode: 0, metaKind: "pipeline" },
    ] as const;
    for (const event of events) {
      store.add({
        workspaceId: "ws-a",
        title: event.viewId,
        viewId: event.viewId,
        kind: event.kind,
        category: event.category,
        reviewable: "reviewable" in event ? event.reviewable : undefined,
        meta: {
          profileId: "p1",
          exitCode: "exitCode" in event ? event.exitCode : undefined,
          taskFailure: "taskFailure" in event ? event.taskFailure : undefined,
          kind: "metaKind" in event ? event.metaKind : undefined,
        },
      });
    }
    store.setState("ws-a:quiet", "resolved");
    const wrapper = mount(NotificationCenter);
    await nextTick();
    const row = (viewId: string) => wrapper.get(`[data-notification-session="ws-a:${viewId}"]`);
    for (const { viewId } of events) {
      expect(row(viewId).find(".notification-item__success-icon").exists()).toBe(false);
    }
    for (const viewId of ["failed-command", "failed-task", "terminal-error"]) {
      expect(row(viewId).classes()).toContain("notification-item--failed");
      expect(row(viewId).find(".notification-item__icon .lucide-circle-alert").exists()).toBe(true);
    }
    expect(row("question").find(".notification-item__icon .lucide-circle-question-mark").exists()).toBe(true);
    expect(row("question").find('[aria-label="Mark handled"] .lucide-circle-check').exists()).toBe(true);
    wrapper.unmount();
  });
});
