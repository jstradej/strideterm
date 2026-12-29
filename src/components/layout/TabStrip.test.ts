import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import TabStrip from "./TabStrip.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { isMobileViewport } from "../../composables/useIsNarrow.js";
import type { PanelLaunch, StatePayload } from "../../../electron/shared/types/state.js";

beforeEach(() => {
  setActivePinia(createPinia());
  window.localStorage.removeItem("strideterm-notifications-v2");
  isMobileViewport.value = false;
});

interface SessionInput {
  id: string;
  panelId?: string;
  title: string;
  status?: string;
  tone?: string;
  activity?: string;
  lastExitCode?: number | null;
  lastCommandFinishedAt?: number;
  persistent?: boolean;
  closable?: boolean;
  launch?: PanelLaunch;
}

function makePayload(sessions: SessionInput[]): StatePayload {
  return {
    workspace: {
      workspace: {
        id: "ws1",
        kind: "terminal",
        panels: sessions.map((s) => ({ id: s.panelId || s.id, title: s.title, command: "", launch: s.launch })),
      },
      sessions: sessions.map((s) => ({
        sessionId: s.id,
        panelId: s.panelId || s.id,
        title: s.title,
        status: s.status || "idle",
        tone: s.tone || "ok",
        activity: s.activity || "idle",
        lastExitCode: s.lastExitCode ?? null,
        lastCommandFinishedAt: s.lastCommandFinishedAt || 0,
        persistent: s.persistent || false,
        closable: s.closable !== false,
      })),
    },
    appState: {
      workspaces: [{ id: "ws1", kind: "terminal", panels: [], profileId: "default", activeProfileId: "default" }],
      activeProfileId: "default",
    },
  } as unknown as StatePayload;
}

describe("TabStrip", () => {
  test("decorates agent tabs without changing titles or doubling a custom icon", async () => {
    const store = useAppStore();
    const payload = makePayload([
      { id: "ws1:a", panelId: "a", title: "CVE", launch: { command: "claude --model opus" } },
      { id: "ws1:b", panelId: "b", title: "TTL" },
      { id: "ws1:c", panelId: "c", title: "⚙️ Build", launch: { command: "codex" } },
      { id: "ws1:d", panelId: "d", title: "Shell" },
    ]);
    payload.attention = {
      sessions: { "ws1:b": { topicAgent: "codex", tabTitle: { primary: "TTL", suffix: "Live TTL" } } },
    } as unknown as StatePayload["attention"];
    store.payload = payload;
    const wrapper = mount(TabStrip);
    const icons = () => wrapper.findAll("[data-agent-icon]").map((icon) => icon.attributes("data-agent-icon"));
    expect(icons()).toEqual(["🤖", "🧠"]);
    expect(wrapper.get('[data-view-id="ws1:b"] > span').text()).toBe("TTL (Live TTL)");
    store.payload = {
      ...payload,
      appState: {
        ...payload.appState,
        tabTemplates: [
          { id: "codex", title: "Codex", command: "codex", icon: "🌊" },
          { id: "claude", title: "Claude", command: "claude", icon: "bot" },
        ],
      },
    } as StatePayload;
    await flushPromises();
    expect(icons()).toEqual(["🤖", "🌊"]);
    wrapper.unmount();
  });

  test("mutes the agent topic suffix and leads the tooltip with the full title", async () => {
    const store = useAppStore();
    const payload = makePayload([{ id: "ws1:a", panelId: "a", title: "Backend", status: "running" }]);
    payload.attention = {
      sessions: { "ws1:a": { tabTitle: { primary: "Backend", suffix: "Oprava loginu" } } },
    } as unknown as StatePayload["attention"];
    store.payload = payload;
    const wrapper = mount(TabStrip);
    await flushPromises();
    const tab = wrapper.get('[data-view-id="ws1:a"]');
    expect(tab.get("span").text()).toBe("Backend (Oprava loginu)");
    expect(tab.get(".tab__title-suffix").text()).toBe("(Oprava loginu)");
    expect(tab.attributes("title")).toBe("Backend (Oprava loginu)\nDouble click to edit. Drag to reorder.");
    wrapper.unmount();
  });

  test("hovering a dragged Files path switches to the destination terminal without submitting", async () => {
    vi.useFakeTimers();
    const store = useAppStore();
    store.payload = makePayload([
      { id: "ws1:a", title: "A", status: "running" },
      { id: "ws1:b", title: "B", status: "running" },
    ]);
    const activate = vi.spyOn(store, "activateView").mockResolvedValue(undefined);
    const wrapper = mount(TabStrip);
    try {
      const tab = wrapper.find('[data-view-id="ws1:b"]');
      const dataTransfer = { types: ["application/x-strideterm-paths"] };
      await tab.trigger("dragenter", { dataTransfer });
      await tab.trigger("dragleave");
      await vi.advanceTimersByTimeAsync(500);
      expect(activate).not.toHaveBeenCalled();
      await tab.trigger("dragenter", { dataTransfer });
      await vi.advanceTimersByTimeAsync(500);
      expect(activate).toHaveBeenCalledWith("ws1:b");
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });
  test("keeps an inactive automation grid cell's dashboard first and opens its canonical view", async () => {
    const store = useAppStore();
    const payload = makePayload([]);
    payload.appState.workspaces.push({
      id: "auto",
      kind: "automation",
      activeViewId: "automation-dashboard:dash",
      panels: [
        { id: "agent", title: "Agent", command: "claude" },
        { id: "dash", title: "Dashboard", command: "__automation-dashboard__" },
      ],
    } as never);
    store.payload = payload;
    vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);
    const activate = vi.spyOn(store, "activateView").mockResolvedValue(undefined);
    const wrapper = mount(TabStrip, { props: { compact: true, workspaceId: "auto" } });
    const tabs = wrapper.findAll(".tab");
    expect(tabs.map((tab) => tab.attributes("data-view-id"))).toEqual(["automation-dashboard:dash", "auto:agent"]);
    expect(tabs[0]!.classes()).toContain("tab--active");
    await tabs[0]!.trigger("click");
    await flushPromises();
    expect(activate).toHaveBeenCalledWith("automation-dashboard:dash");
    wrapper.unmount();
  });
  test("renders tab title and leaves status chip empty while session is idle", () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell", status: "running" }]);
    const wrapper = mount(TabStrip);
    const tab = wrapper.find(".tab");
    expect(tab.exists()).toBe(true);
    expect(tab.find("span").text()).toBe("Shell");
    // A live PTY with no active command shows no chip text — the old always-on
    // "running" label was misleading. CSS preserves the status row's height.
    expect(tab.find("small").text()).toBe("");
  });

  test("identifies the saved tmux target and access mode on its tab", () => {
    useAppStore().payload = makePayload([
      {
        id: "ws1:build",
        panelId: "build",
        title: "Build",
        launch: { kind: "ssh", sshHostId: "host-1", tmux: { name: "build jobs", readOnly: true } },
      },
    ]);
    const wrapper = mount(TabStrip);
    expect(wrapper.get(".tab__tmux").text()).toBe("tmux");
    expect(wrapper.get(".tab").attributes("title")).toContain("build jobs · Read-only on connect");
    wrapper.unmount();
  });

  test("shows 'running' chip while a command is active", () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell", activity: "running" }]);
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab small").text()).toBe("running");
    expect(wrapper.find(".tab").classes()).toContain("tab--running");
  });

  test("shows '✓ done' chip after successful command finish", () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell", activity: "done", lastExitCode: 0 }]);
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab small").text()).toBe("✓ done");
    expect(wrapper.find(".tab").classes()).toContain("tab--running");
  });

  test("shows '✗ exit N' chip after non-zero exit", () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell", activity: "done", lastExitCode: 2 }]);
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab small").text()).toBe("✗ exit 2");
    expect(wrapper.find(".tab").classes()).toContain("tab--error");
  });

  test("shows a spinner on the Git tab while its refresh is in flight", async () => {
    const store = useAppStore();
    store.payload = {
      ...makePayload([]),
      git: { workspaces: { ws1: { available: true, branch: "main", dirty: true, dirtyCount: 6 } } },
    } as unknown as StatePayload;
    const refreshing = vi.spyOn(store, "isGitActivationRefreshing").mockReturnValue(true);
    const wrapper = mount(TabStrip);
    const gitTab = () => wrapper.get('[data-view-id="git:ws1"]');
    expect(gitTab().find(".tab__spinner").exists()).toBe(true);
    expect(gitTab().find("small").text()).toBe("6 dirty");

    refreshing.mockReturnValue(false);
    store.payload = { ...store.payload } as StatePayload;
    await flushPromises();
    expect(gitTab().find(".tab__spinner").exists()).toBe(false);
  });

  test("shows the Git tab with a loading spinner before the first snapshot arrives", async () => {
    const store = useAppStore();
    const base = makePayload([]);
    (base.workspace as unknown as { workspace: { cwd: string } }).workspace.cwd = "C:/repo";
    store.payload = { ...base, git: { workspaces: {} } } as unknown as StatePayload;
    const wrapper = mount(TabStrip);
    const gitTab = () => wrapper.get('[data-view-id="git:ws1"]');
    expect(gitTab().find(".tab__spinner").attributes("aria-label")).toBe("Loading");
    expect(gitTab().find("small").text()).toBe("loading");

    // The first inspect publishes a cold-refresh placeholder before its result: still loading.
    store.payload = {
      ...base,
      git: { workspaces: { ws1: { available: false, refreshing: true, stale: true, error: "" } } },
    } as unknown as StatePayload;
    await flushPromises();
    expect(gitTab().find(".tab__spinner").attributes("aria-label")).toBe("Loading");
    expect(gitTab().find("small").text()).toBe("loading");

    store.payload = {
      ...base,
      git: { workspaces: { ws1: { available: true, branch: "main", dirty: false, dirtyCount: 0 } } },
    } as unknown as StatePayload;
    await flushPromises();
    expect(gitTab().find(".tab__spinner").exists()).toBe(false);
    expect(gitTab().find("small").text()).toBe("clean");
  });

  test("spins the Git tab beside its cached status while a restored snapshot is being verified", async () => {
    const store = useAppStore();
    const base = makePayload([]);
    (base.workspace as unknown as { workspace: { cwd: string } }).workspace.cwd = "C:/repo";
    const snapshot = { available: true, branch: "main", dirty: true, dirtyCount: 2 };
    store.payload = {
      ...base,
      git: { workspaces: { ws1: { ...snapshot, stale: true, verified: false } } },
    } as unknown as StatePayload;
    const wrapper = mount(TabStrip);
    const gitTab = () => wrapper.get('[data-view-id="git:ws1"]');
    expect(gitTab().find(".tab__spinner").exists()).toBe(true);
    expect(gitTab().find("small").text()).toBe("2 dirty");
    expect(gitTab().find(".tab__status-text").attributes("title")).toContain("last known Git data");

    store.payload = {
      ...base,
      git: { workspaces: { ws1: { ...snapshot, stale: false, verified: true } } },
    } as unknown as StatePayload;
    await flushPromises();
    expect(gitTab().find(".tab__spinner").exists()).toBe(false);
  });

  test("does not spin the Git tab for a stale snapshot whose refresh failed", () => {
    const store = useAppStore();
    const base = makePayload([]);
    (base.workspace as unknown as { workspace: { cwd: string } }).workspace.cwd = "C:/repo";
    store.payload = {
      ...base,
      git: {
        workspaces: {
          ws1: {
            available: true,
            branch: "main",
            dirty: true,
            dirtyCount: 2,
            stale: true,
            refreshError: "disk unavailable",
          },
        },
      },
    } as unknown as StatePayload;
    const wrapper = mount(TabStrip);
    const gitTab = wrapper.get('[data-view-id="git:ws1"]');
    expect(gitTab.find(".tab__spinner").exists()).toBe(false);
    expect(gitTab.find("small").text()).toBe("2 dirty");
  });

  test("marks active tab with tab--active class", () => {
    const store = useAppStore();
    store.payload = makePayload([
      { id: "ws1:shell", title: "Shell" },
      { id: "ws1:log", title: "Log" },
    ]);
    store.activeViewId = "ws1:shell";
    const wrapper = mount(TabStrip);
    const tabs = wrapper.findAll(".tab");
    expect(tabs[0].classes()).toContain("tab--active");
    expect(tabs[1].classes()).not.toContain("tab--active");
  });

  test("does not underline split siblings when the split is collapsed to one visible pane", () => {
    const store = useAppStore();
    store.payload = makePayload([
      { id: "ws1:shell", title: "Shell" },
      { id: "ws1:claude", title: "Claude Code" },
    ]);
    store.activeViewId = "ws1:shell";
    store.splitGroup = { layout: "cols", viewIds: ["ws1:shell", "ws1:claude"] };
    isMobileViewport.value = true;

    const wrapper = mount(TabStrip);
    const tabs = wrapper.findAll(".tab");

    expect(tabs[0].classes()).toContain("tab--active");
    expect(tabs[0].classes()).not.toContain("tab--grouped");
    expect(tabs[1].classes()).not.toContain("tab--active");
    expect(tabs[1].classes()).not.toContain("tab--grouped");
  });

  test("marks only the matching tab until its result is reviewed", async () => {
    const store = useAppStore();
    store.payload = makePayload([
      { id: "ws1:shell", title: "Shell" },
      { id: "ws1:a", title: "Codex" },
      { id: "ws1:b", title: "Codex" },
    ]);
    store.activeViewId = "ws1:shell";
    const inbox = useNotificationStore();
    inbox.add({ title: "Done", kind: "completed", reviewable: true, workspaceId: "ws1", viewId: "ws1:b" });
    const wrapper = mount(TabStrip);
    expect(wrapper.findAll(".tab__attention")).toHaveLength(1);
    expect(wrapper.get('[data-view-id="ws1:b"] .tab__attention').attributes("title")).toContain("ready to review");
    inbox.markNotificationReviewed(inbox.sessions[0].id);
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".tab__attention").exists()).toBe(false);
    wrapper.unmount();
  });

  test("shows the terminal's request until the user snoozes it", async () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell" }]);
    const inbox = useNotificationStore();
    inbox.add({ title: "Which test?", kind: "question", workspaceId: "ws1", viewId: "ws1:shell" });
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab__attention").exists()).toBe(true);
    inbox.snooze(inbox.sessions[0].id);
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".tab__attention").exists()).toBe(false);
    wrapper.unmount();
  });

  test("shows a role-aware linked badge on the Primary tab when a companion loop is attached to it", () => {
    const store = useAppStore();
    const payload = makePayload([{ id: "ws1:shell", title: "Claude Code" }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload.appState as any).workspaces.push({
      id: "ws-companion",
      kind: "task",
      parentWorkspaceId: "ws1",
      profileId: "default",
      panels: [],
      task: {
        mode: "attached",
        workerWorkspaceId: "ws1",
        workerPanelId: "shell",
        companionRole: "planner",
        state: "running",
        currentRound: 2,
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload as any).taskRunner = { "ws-companion": { state: "running", currentRound: 2 } };
    store.payload = payload;
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab__task-badge").text()).toBe("Plan R2");
  });

  test("clicking the linked companion badge jumps to the companion loop instead of just activating the tab", async () => {
    const store = useAppStore();
    const payload = makePayload([{ id: "ws1:shell", title: "Claude Code" }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload.appState as any).workspaces.push({
      id: "ws-companion",
      kind: "task",
      parentWorkspaceId: "ws1",
      profileId: "default",
      panels: [],
      task: {
        mode: "attached",
        workerWorkspaceId: "ws1",
        workerPanelId: "shell",
        companionRole: "planner",
        state: "running",
        currentRound: 2,
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload as any).taskRunner = { "ws-companion": { state: "running", currentRound: 2 } };
    store.payload = payload;
    store.activateWorkspace = vi.fn(async () => {});
    store.activateView = vi.fn(async () => {});
    const wrapper = mount(TabStrip);

    const badge = wrapper.find(".tab__task-badge--linked");
    expect(badge.exists()).toBe(true);
    expect(badge.attributes("title")).toContain("Back to Plan loop");
    await badge.trigger("click");
    await flushPromises();

    expect(store.activateWorkspace).toHaveBeenCalledWith("ws-companion");
    // Clicking the badge must not also activate the underlying tab (the
    // click is stopped before it bubbles to the tab's own handler).
    expect(store.activateView).not.toHaveBeenCalled();
  });

  test("shows 'Waiting for you' on the Primary tab while its companion loop is awaiting-user", () => {
    const store = useAppStore();
    const payload = makePayload([{ id: "ws1:shell", title: "Claude Code" }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload.appState as any).workspaces.push({
      id: "ws-companion",
      kind: "task",
      parentWorkspaceId: "ws1",
      profileId: "default",
      panels: [],
      task: {
        mode: "attached",
        workerWorkspaceId: "ws1",
        workerPanelId: "shell",
        companionRole: "reviewer",
        state: "awaiting-user",
        currentRound: 1,
      },
    });
    store.payload = payload;
    const wrapper = mount(TabStrip);
    expect(wrapper.find(".tab__task-badge").text()).toBe("Waiting for you");
  });

  test("clicking a tab that fails to activate surfaces an error toast instead of an unhandled rejection", async () => {
    const store = useAppStore();
    store.payload = makePayload([{ id: "ws1:shell", title: "Shell" }]);
    vi.spyOn(store, "activateView").mockRejectedValueOnce(new Error("session gone"));

    const wrapper = mount(TabStrip);
    await wrapper.find(".tab").trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Switch tab failed");
    expect(notifications.sessions[0].events[0].body).toBe("session gone");
  });
});

describe("TabStrip — relocated Companion Primary", () => {
  const SOURCE = {
    id: "ws-source",
    name: "Live conversation",
    kind: "terminal",
    profileId: "default",
    panels: [
      { id: "panel-primary", title: "Claude", command: "claude" },
      { id: "panel-other", title: "Shell", command: "bash" },
    ],
    activeViewId: "ws-source:panel-primary",
  };

  function task(state: string) {
    return {
      id: "ws-task",
      name: "Reviewer: Live conversation",
      kind: "task",
      profileId: "default",
      activeViewId: "attached-primary:ws-task",
      panels: [
        { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__" },
        { id: "panel-judge", title: "Reviewer", command: "codex" },
      ],
      task: {
        mode: "attached",
        state,
        workerWorkspaceId: "ws-source",
        workerPanelId: "panel-primary",
        judgePanelId: "panel-judge",
        companionRole: "reviewer",
      },
    };
  }

  function relocationPayload(state: string, activeWorkspaceId: string): StatePayload {
    const workspaces = [SOURCE, task(state)];
    const active = workspaces.find((w) => w.id === activeWorkspaceId)!;
    return {
      workspace: {
        workspace: active,
        sessions: (active.panels || [])
          .filter((p) => p.command !== "__task-dashboard__")
          .map((p) => ({
            sessionId: `${active.id}:${p.id}`,
            panelId: p.id,
            title: p.title,
            status: "idle",
            activity: "idle",
            lastExitCode: null,
          })),
      },
      appState: { workspaces, activeWorkspaceId, activeProfileId: "default", windowSlots: [] },
      attention: { sessions: {}, byWorkspace: {} },
      taskRunner: {},
    } as unknown as StatePayload;
  }

  test("the active task workspace strip shows Dashboard, Primary and the Companion", () => {
    const store = useAppStore();
    store.payload = relocationPayload("running", "ws-task");
    const wrapper = mount(TabStrip);
    expect(wrapper.findAll(".tab").map((t) => t.find("span").text())).toEqual(["Dashboard", "Primary", "Reviewer"]);
  });

  test("the borrowed Primary is neither draggable nor marked persistent", () => {
    const store = useAppStore();
    store.payload = relocationPayload("running", "ws-task");
    const wrapper = mount(TabStrip);
    const primary = wrapper.findAll(".tab")[1];
    expect(primary.attributes("data-view-id")).toBe("attached-primary:ws-task");
    expect(primary.attributes("data-persistent")).toBe("false");
    expect(primary.attributes("draggable")).toBe("false");
  });

  test("a Jira tab always renders its spinner slot, so a sync never changes the tab's width", async () => {
    const store = useAppStore();
    const jiraPayload = (syncState: "idle" | "syncing") =>
      ({
        workspace: { workspace: { id: "jira-ws", kind: "jira", profileId: "default", panels: [] }, sessions: [] },
        appState: {
          workspaces: [{ id: "jira-ws", kind: "jira", profileId: "default", panels: [] }],
          activeWorkspaceId: "jira-ws",
          activeProfileId: "default",
        },
        jiraWorkspaceViews: {
          "jira-ws": {
            workspaceId: "jira-ws",
            profileId: "default",
            views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
            activeViewId: "issues",
            syncByViewId: { issues: { state: syncState } },
          },
        },
      }) as unknown as StatePayload;
    store.payload = jiraPayload("idle");
    const wrapper = mount(TabStrip);
    const spinner = () => wrapper.get('[data-view-id="jira:jira-ws"] .tab__spinner');
    expect(spinner().classes()).toContain("tab__spinner--idle");
    expect(spinner().attributes("aria-hidden")).toBe("true");

    store.payload = jiraPayload("syncing");
    await flushPromises();
    expect(spinner().classes()).not.toContain("tab__spinner--idle");
    expect(spinner().attributes("aria-label")).toBe("Loading");
  });

  test("saved Jira view tabs support desktop rename and reorder while Issues remains fixed", async () => {
    const store = useAppStore();
    store.payload = {
      workspace: {
        workspace: { id: "jira-ws", kind: "jira", profileId: "default", panels: [] },
        sessions: [],
      },
      appState: {
        workspaces: [{ id: "jira-ws", kind: "jira", profileId: "default", panels: [] }],
        activeWorkspaceId: "jira-ws",
        activeProfileId: "default",
      },
      jiraWorkspaceViews: {
        "jira-ws": {
          workspaceId: "jira-ws",
          profileId: "default",
          views: [
            { viewId: "issues", kind: "issues", title: "Issues" },
            {
              viewId: "board-1",
              kind: "board",
              connectionId: "jira-c1",
              boardId: 7,
              boardName: "Platform",
              title: "Platform",
              mode: "issues",
              sprintId: null,
              quickFilterIds: [],
              assignee: null,
              doneWithinDays: null,
              createdAt: 1,
              updatedAt: 1,
            },
            {
              viewId: "board-2",
              kind: "board",
              connectionId: "jira-c1",
              boardId: 8,
              boardName: "Delivery",
              title: "Delivery",
              mode: "issues",
              sprintId: null,
              quickFilterIds: [],
              assignee: null,
              doneWithinDays: null,
              createdAt: 2,
              updatedAt: 2,
            },
          ],
          activeViewId: "issues",
          syncByViewId: {},
        },
      },
    } as unknown as StatePayload;
    const wrapper = mount(TabStrip);
    const tabs = wrapper.findAll(".tab");
    expect(tabs).toHaveLength(3);
    expect(tabs.map((tab) => tab.attributes("draggable"))).toEqual(["false", "true", "true"]);
    await tabs[1].trigger("dblclick");
    expect(wrapper.emitted("edit-tab")?.[0]).toEqual(["jira:jira-ws:view:board-1"]);
    expect(tabs[1].attributes("title")).toContain("Double click to edit");

    const reorder = vi.spyOn(store, "reorderJiraWorkspaceViews").mockResolvedValue();
    const dataTransfer = { effectAllowed: "", dropEffect: "none", setData: vi.fn(), getData: vi.fn() };
    await tabs[2].trigger("dragstart", { dataTransfer });
    expect(dataTransfer.effectAllowed).toBe("move");
    expect(dataTransfer.setData).toHaveBeenCalled();

    const dragover = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperties(dragover, {
      dataTransfer: { value: dataTransfer },
      clientX: { value: -1 },
    });
    tabs[0].element.dispatchEvent(dragover);
    expect(dragover.defaultPrevented).toBe(true);
    expect(dataTransfer.dropEffect).toBe("move");

    // Both the tab and the strip listen for drop. Vue Test Utils timestamps
    // the event so Vue lets it bubble even in the same millisecond as mount.
    await tabs[0].trigger("drop", { dataTransfer, clientX: -1 });
    await flushPromises();
    expect(reorder).toHaveBeenCalledExactlyOnceWith(["board-2", "board-1"]);

    await store.activateView("jira:jira-ws:view:board-1");
    const compact = mount(TabStrip, { props: { compact: true } });
    expect(compact.find(".tab-strip-compact-picker__label").text()).toBe("Platform");
    compact.unmount();
  });

  test("a compact grid cell uses the same projection as the main strip", async () => {
    const store = useAppStore();
    // Active workspace is the SOURCE, so the task cell takes the compact path
    // that used to rebuild tabs straight from wsEntry.panels.
    store.payload = relocationPayload("running", "ws-source");
    const wrapper = mount(TabStrip, { props: { compact: true, workspaceId: "ws-task" } });
    await flushPromises();
    expect(wrapper.findAll(".tab").map((t) => t.find("span").text())).toEqual(["Dashboard", "Primary", "Reviewer"]);
  });

  test("the source workspace's compact cell drops the relocated tab", async () => {
    const store = useAppStore();
    store.payload = relocationPayload("running", "ws-task");
    const wrapper = mount(TabStrip, { props: { compact: true, workspaceId: "ws-source" } });
    await flushPromises();
    expect(wrapper.findAll(".tab").map((t) => t.find("span").text())).toEqual(["Shell"]);
  });

  test("a finished loop restores the source tab and drops the alias everywhere", async () => {
    const store = useAppStore();
    store.payload = relocationPayload("completed", "ws-task");
    const wrapper = mount(TabStrip);
    expect(wrapper.findAll(".tab").map((t) => t.find("span").text())).toEqual(["Dashboard", "Reviewer"]);

    const compact = mount(TabStrip, { props: { compact: true, workspaceId: "ws-source" } });
    await flushPromises();
    expect(compact.findAll(".tab").map((t) => t.find("span").text())).toEqual(["Claude", "Shell"]);
  });
});

describe("TabStrip — isolated agent tabs", () => {
  function isolatedPayload(sandboxEnabled: boolean, launched: Record<string, boolean> = { "ws1:agent": true }) {
    const payload = makePayload([
      { id: "ws1:agent", panelId: "agent", title: "Claude" },
      { id: "ws1:shell", panelId: "shell", title: "Shell" },
    ]);
    const workspace = (payload.workspace as unknown as { workspace: Record<string, unknown> }).workspace;
    workspace.sandboxEnabled = sandboxEnabled;
    (payload as unknown as { attention: unknown }).attention = { sessions: {}, byWorkspace: {}, isolation: launched };
    workspace.panels = [
      { id: "agent", title: "Claude", command: "claude --model opus" },
      { id: "shell", title: "Shell", command: "" },
    ];
    return payload;
  }

  test("labels the agent tab of an isolated workspace, and only that tab", () => {
    useAppStore().payload = isolatedPayload(true);
    const wrapper = mount(TabStrip);
    const badges = wrapper.findAll('[data-testid="tab-isolated"]');
    expect(badges).toHaveLength(1);
    expect(wrapper.get('[data-view-id="ws1:agent"]').find('[data-testid="tab-isolated"]').text()).toBe("isolated");
    expect(wrapper.get('[data-view-id="ws1:shell"]').find('[data-testid="tab-isolated"]').exists()).toBe(false);
  });

  test("says what the label means and does not claim the tab is safe", () => {
    useAppStore().payload = isolatedPayload(true);
    const title = mount(TabStrip).get('[data-testid="tab-isolated"]').attributes("title") || "";
    expect(title).toContain("sandbox");
    expect(title).toContain("does not protect");
    expect(title.toLowerCase()).not.toMatch(/\bsafe\b|\bsecure\b/u);
  });

  test("does not call a tab isolated that was started before isolation was turned on", () => {
    useAppStore().payload = isolatedPayload(true, { "ws1:agent": false });
    const wrapper = mount(TabStrip);
    expect(wrapper.find('[data-testid="tab-isolated"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="tab-restart-to-isolate"]').text()).toBe("restart to isolate");
  });

  test("labels nothing for a tab that has not been launched yet", () => {
    useAppStore().payload = isolatedPayload(true, {});
    const wrapper = mount(TabStrip);
    expect(wrapper.find('[data-testid="tab-isolated"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tab-restart-to-isolate"]').exists()).toBe(false);
  });

  test("shows no label in a workspace that did not opt in", () => {
    useAppStore().payload = isolatedPayload(false, { "ws1:agent": false });
    expect(mount(TabStrip).find('[data-testid="tab-isolated"]').exists()).toBe(false);
  });
  test("keeps the actual process label when isolation is disabled for future launches", () => {
    useAppStore().payload = isolatedPayload(false, { "ws1:agent": true });
    const wrapper = mount(TabStrip);
    expect(wrapper.get('[data-testid="tab-isolated"]').text()).toBe("isolated");
    expect(wrapper.find('[data-testid="tab-restart-to-isolate"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
