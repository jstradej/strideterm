import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref, type DefineComponent } from "vue";
import { quickOpenKey, searchSourcesKey } from "../../app/quick-open.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import SessionNavigator from "./SessionNavigator.vue";

describe("SessionNavigator", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("focuses search when opened and closes on Escape", async () => {
    const Navigator = SessionNavigator as DefineComponent<{ open: boolean }>;
    const wrapper = mount(Navigator, { props: { open: false }, attachTo: document.body });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await wrapper.setProps({ open: true });
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(wrapper.get("input").element);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });

  it("finds and activates a tab in another active-profile workspace, including branch and provider text", async () => {
    const store = useAppStore();
    store.payload = {
      appState: {
        profiles: [{ id: "profile-a", name: "A" }],
        windowSlots: [{ id: "window-1", profileId: "profile-a", activeWorkspaceId: "here" }],
        workspaces: [
          { id: "here", name: "Here", profileId: "profile-a", kind: "terminal", cwd: "/here", panels: [] },
          {
            id: "there",
            name: "There",
            profileId: "profile-a",
            kind: "terminal",
            cwd: "/repo",
            lastWorkedAt: "2026-12-22T12:00:00.000Z",
            panels: [{ id: "agent-tab", title: "Review worker", command: "codex", launch: { command: "codex" } }],
          },
          {
            id: "outside",
            name: "Outside",
            profileId: "profile-b",
            kind: "terminal",
            cwd: "/secret",
            panels: [{ id: "secret-tab", title: "Private", command: "claude" }],
          },
        ],
      },
      workspace: null,
      attention: {
        sessions: { "there:agent-tab": { programStatus: "question", lastActivity: "2026-12-23T09:00:00.000Z" } },
        alerts: [],
      },
      git: { workspaces: { there: { branch: "feature/azure-provider" } } },
    } as unknown as NonNullable<typeof store.payload>;
    const activateWorkspace = vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const activateView = vi.spyOn(store, "activateView").mockResolvedValue();
    const Navigator = SessionNavigator as DefineComponent<{ open: boolean }>;
    const wrapper = mount(Navigator, { props: { open: true } });
    await wrapper.get("input").setValue("azure-provider");
    const result = wrapper.findAll('[role="option"]').find((entry) => entry.text().includes("Review worker"));
    expect(result).toBeDefined();
    expect(result!.text()).toContain("There");
    expect(result!.text()).toContain("codex");
    expect(result!.get(".navigator__status").text()).toBe("question");
    expect(result!.get(".navigator__detail").text()).toBe("There · codex · feature/azure-provider");
    expect(result!.get("time").attributes("datetime")).toBe("2026-12-23T09:00:00.000Z");
    expect(wrapper.get("time").attributes("datetime")).toBe("2026-12-22T12:00:00.000Z");
    expect(wrapper.text()).not.toContain("Outside");
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    await wrapper.vm.$nextTick();
    expect(activateWorkspace).toHaveBeenCalledWith("there");
    expect(activateView).toHaveBeenCalledWith("there:agent-tab");
    await wrapper.get("input").setValue("codex");
    expect(wrapper.text()).toContain("Review worker");
    wrapper.unmount();
  });

  function seedWorkspace(store: ReturnType<typeof useAppStore>, activity: Record<string, object> = {}) {
    const panels = Object.keys(activity).map((id) => ({ id, title: id, command: "claude" }));
    const sessions = Object.fromEntries(
      Object.entries(activity).map(([id, signal]) => [
        `here:${id}`,
        { workspaceId: "here", agentLike: true, ...signal },
      ]),
    );
    store.payload = {
      appState: {
        profiles: [{ id: "profile-a", name: "A" }],
        windowSlots: [{ id: "window-1", profileId: "profile-a", activeWorkspaceId: "here" }],
        workspaces: [{ id: "here", name: "Here", profileId: "profile-a", kind: "terminal", cwd: "/repo", panels }],
      },
      workspace: null,
      attention: { sessions, alerts: [] },
      git: { workspaces: {} },
    } as unknown as NonNullable<typeof store.payload>;
  }

  const conversation = {
    workspaceId: "here",
    provider: "codex" as const,
    sessionId: "12345678-1234-1234-1234-123456789abc",
    cwd: "/repo",
    updatedAt: "2026-12-22T12:00:00.000Z",
  };

  it("labels sessions by origin and role, including automated tasks, and searches the original tab title", async () => {
    const store = useAppStore();
    seedWorkspace(store, { Agent: { activity: "running" } });
    const payload = store.payload!;
    const here = payload.appState.workspaces[0];
    store.payload = {
      ...payload,
      appState: {
        ...payload.appState,
        workspaces: [
          {
            ...here,
            panels: [
              ...here.panels,
              { id: "shell", command: "", title: "Shell" },
              { id: "remote", command: "", title: "Production", launch: { kind: "ssh" } },
            ],
          },
          {
            ...here,
            id: "auto",
            name: "test status",
            kind: "automation",
            automation: {
              parentWorkspaceId: "here",
              executor: { type: "agent", agent: { providerId: "claude", model: "opus" } },
            },
            panels: [{ id: "run", title: "Agent (Automation run 0a154ecb PROMPT.md)", command: "claude" }],
          },
          ...["here", "auto"].map((parentWorkspaceId) => ({
            ...here,
            id: "task-" + parentWorkspaceId,
            kind: "task",
            name: "Check changes",
            task: {
              parentWorkspaceId,
              workerPanelId: "work",
              judgePanelId: "check",
              workerProviderConfig: { providerId: "codex", model: "test" },
              judgeProviderConfig: { providerId: "claude", model: "opus" },
            },
            panels: [
              { id: "work", title: "Worker", command: "codex" },
              { id: "check", title: "Judge", command: "claude" },
            ],
          })),
        ],
      },
    } as unknown as NonNullable<typeof store.payload>;
    const wrapper = mount(SessionNavigator, { props: { open: true } });
    const kinds = () => wrapper.findAll(".navigator__kind").map((badge) => badge.text());
    expect(kinds()).toEqual([
      "Agent",
      "Terminal",
      "SSH",
      "Automation",
      "Task · Worker",
      "Task · Judge",
      "Automation · Worker",
      "Automation · Judge",
    ]);
    await wrapper.get("input").setValue("automation judge");
    expect(kinds()).toEqual(["Automation · Judge"]);
    await wrapper.get("input").setValue("0a154ecb");
    expect(wrapper.get(".navigator__title").text()).toBe("test status");
    expect(wrapper.get(".navigator__detail").text()).toBe("Here · claude opus");
    wrapper.unmount();
  });

  it("keeps the keyboard selection when another agent finishes under the pointer", async () => {
    const store = useAppStore();
    const running = { activity: "running" };
    seedWorkspace(store, { First: running, Second: running, Third: running });
    vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const activate = vi.spyOn(store, "activateView").mockResolvedValue();
    const wrapper = mount(SessionNavigator, { props: { open: true } });
    const input = wrapper.get("input");
    await input.trigger("keydown", { key: "ArrowDown" });
    await wrapper.get('[role="option"]').trigger("mouseenter");
    seedWorkspace(store, { First: { activity: "idle" }, Second: running, Third: running });
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[aria-selected="true"] .navigator__title').text()).toBe("Second");
    expect(input.attributes("aria-activedescendant")).toBe("session-option-0");
    await input.trigger("keydown", { key: "Enter" });
    await wrapper.vm.$nextTick();
    expect(activate).toHaveBeenCalledWith("here:Second");
    wrapper.unmount();
  });

  it("filters a relocated Primary by its source session and opens its visible tab", async () => {
    const store = useAppStore();
    seedWorkspace(store, { Agent: { activity: "running" } });
    const payload = store.payload!;
    const here = payload.appState.workspaces[0];
    store.payload = {
      ...payload,
      appState: {
        ...payload.appState,
        workspaces: [
          here,
          {
            ...here,
            id: "task",
            name: "Reviewer",
            kind: "task",
            task: { mode: "attached", state: "running", workerWorkspaceId: "here", workerPanelId: "Agent" },
            panels: [{ id: "review", title: "Reviewer", command: "codex" }],
          },
        ],
      },
    } as unknown as NonNullable<typeof store.payload>;
    const workspace = vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const activate = vi.spyOn(store, "activateView").mockResolvedValue();
    const wrapper = mount(SessionNavigator, { props: { open: true } });
    const input = wrapper.get("input");
    const options = () => wrapper.findAll('[role="option"]').map((row) => row.get(".navigator__title").text());
    await input.trigger("keydown", { key: "Tab" });
    expect(options()).toEqual(["Primary"]);
    expect(wrapper.get(".navigator__kind").text()).toBe("Task · Primary");
    const attention = store.payload!.attention!;
    store.payload = {
      ...store.payload!,
      attention: {
        ...attention,
        sessions: { "here:Agent": { ...attention.sessions["here:Agent"], programStatus: "question" } },
      },
    };
    await input.trigger("keydown", { key: "Tab" });
    expect(options()).toEqual(["Primary"]);
    expect(wrapper.get(".navigator__status").text()).toBe("question");
    await input.trigger("keydown", { key: "Enter" });
    await wrapper.vm.$nextTick();
    expect(workspace).toHaveBeenCalledWith("task");
    expect(activate).toHaveBeenCalledWith("attached-primary:task");
    wrapper.unmount();
  });

  it("filters to running terminals and to tabs that need the user", async () => {
    const store = useAppStore();
    seedWorkspace(store, {
      Busy: { activity: "running" },
      Asking: { activity: "running", alertKind: "question" },
      Finished: { activity: "idle" },
      Restarted: { activity: "running" },
      Quiet: { activity: "idle" },
    });
    const finished = (id: string) => ({
      id,
      workspaceId: "here",
      viewId: `here:${id}`,
      tabName: id,
      state: "finished",
      category: "terminal",
      meta: null,
      latestAt: "2026-12-22T12:00:00.000Z",
      snoozedUntil: 0,
      events: [{ id, reviewable: true, reviewed: false, body: "" }],
    });
    useNotificationStore().sessions = [finished("Finished"), finished("Restarted")] as never;
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    const rows = () =>
      wrapper
        .findAll('[role="option"]')
        .map((row) => `${row.get(".navigator__title").text()} ${row.get(".navigator__status").text()}`);
    const filter = () => wrapper.get('.navigator__filters [aria-pressed="true"]').text();
    expect(filter()).toBe("All");
    const headings = () => wrapper.findAll(".navigator__section").map((heading) => heading.text());
    expect(headings()).toEqual(["Running", "Finished · Needs review", "Needs action", "Other sessions"]);
    const titles = () => wrapper.findAll(".navigator__title").map((item) => item.text());
    expect(titles().slice(0, 4)).toEqual(["Busy", "Restarted", "Finished", "Asking"]);
    for (const title of ["Busy", "Restarted", "Finished", "Asking", "Quiet"])
      expect(titles().filter((item) => item === title)).toHaveLength(1);
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.get('[aria-selected="true"] .navigator__title').text()).toBe("Finished");
    await wrapper.get("input").trigger("keydown", { key: "Tab" });
    expect(headings()).toEqual([]);
    expect(filter()).toBe("Running 2");
    expect(rows()).toEqual(["Busy running", "Restarted running"]);
    await wrapper.get("input").trigger("keydown", { key: "Tab" });
    expect(filter()).toBe("Needs action 2");
    expect(rows()).toEqual(["Asking question", "Finished finished"]);
    await wrapper.get("input").setValue("nothing like this");
    expect(wrapper.text()).toContain("No matching session needs your action");
    await wrapper.get("input").trigger("keydown", { key: "Tab" });
    expect(filter()).toBe("Recently viewed");
    expect(wrapper.text()).toContain("No matching recently viewed tabs");
    await wrapper.get("input").trigger("keydown", { key: "Tab" });
    expect(filter()).toBe("All");
    wrapper.unmount();
  });

  it("opens on the overview, skips empty groups and keeps an explicit filter while searching", async () => {
    const store = useAppStore();
    const waiting = { Asking: { programStatus: "question" }, Quiet: { activity: "idle" } };
    seedWorkspace(store, { ...waiting, Busy: { activity: "running" } });
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    const filter = () => wrapper.get('.navigator__filters [aria-pressed="true"]').text();
    const headings = () => wrapper.findAll(".navigator__section").map((heading) => heading.text());
    expect(filter()).toBe("All");
    expect(headings()).toEqual(["Running", "Needs action", "Other sessions"]);
    expect(wrapper.get('[role="option"]').text()).toContain("Busy");
    await wrapper.get("input").setValue("Quiet");
    expect(headings()).toEqual([]);
    expect(wrapper.get('[role="option"]').text()).toContain("Quiet");
    await wrapper.get("input").setValue("");
    expect(headings()[0]).toBe("Running");
    await wrapper.get("input").trigger("keydown", { key: "Tab" });
    await wrapper.get("input").setValue("Quiet");
    expect(filter()).toBe("Running 0");
    await wrapper.setProps({ open: false });
    seedWorkspace(store, waiting);
    await wrapper.setProps({ open: true });
    expect(filter()).toBe("All");
    expect(headings()).toEqual(["Needs action", "Other sessions"]);
    expect(wrapper.get('[role="option"]').text()).toContain("Asking");
    await wrapper.setProps({ open: false });
    seedWorkspace(store, { Quiet: { activity: "idle" } });
    await wrapper.setProps({ open: true });
    expect(headings()).toEqual([]);
    expect(wrapper.get('[role="option"]').text()).toContain("Here");
    wrapper.unmount();
  });

  it("lists a workspace found only by its folder last and without its tabs", async () => {
    const store = useAppStore();
    seedWorkspace(store);
    const payload = store.payload!;
    const workspace = (id: string, name: string) => ({
      ...payload.appState.workspaces[0],
      id,
      name,
      cwd: "/tmp/demo",
      panels: [{ id: "agent", title: "Agent", command: "claude", cwd: "/tmp/demo" }],
    });
    store.payload = {
      ...payload,
      appState: { ...payload.appState, workspaces: [workspace("here", "Second"), workspace("named", "Demo")] },
    } as unknown as NonNullable<typeof store.payload>;
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    const rows = () =>
      wrapper
        .findAll('[role="option"]')
        .map((row) => `${row.get(".navigator__title").text()} | ${row.get(".navigator__detail").text()}`);
    await wrapper.get("input").setValue("demo");
    expect(rows()[0]).toMatch(/^Demo \| /u);
    expect(rows()).toContain("Agent | Demo · claude");
    expect(rows().filter((row) => row.includes("Second"))).toEqual([rows().at(-1)]);
    // With a word that names the tab, the folder still narrows the search.
    await wrapper.get("input").setValue("tmp/demo claude");
    expect(rows()).toEqual(["Agent | Second · claude", "Agent | Demo · claude"]);
    wrapper.unmount();
  });

  it("updates relative activity while open and keeps the exact time in the tooltip", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(conversation.updatedAt));
    const store = useAppStore();
    seedWorkspace(store);
    const workspace = store.payload!.appState.workspaces[0];
    workspace.lastWorkedAt = conversation.updatedAt;
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    try {
      expect(wrapper.get("time").text()).toBe("just now");
      expect(wrapper.get("time").attributes("title")).toContain("2026");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(wrapper.get("time").text()).toBe("2m ago");
      await wrapper.setProps({ open: false });
      await vi.advanceTimersByTimeAsync(180_000);
      await wrapper.setProps({ open: true });
      expect(wrapper.get("time").text()).toBe("5m ago");
      const payload = store.payload!;
      store.payload = {
        ...payload,
        appState: { ...payload.appState, workspaces: [{ ...workspace, lastWorkedAt: "invalid" }] },
      };
      await wrapper.vm.$nextTick();
      expect(wrapper.find("time").exists()).toBe(false);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("loads recent conversations on open and supports searchable keyboard navigation", async () => {
    const store = useAppStore();
    seedWorkspace(store);
    const list = vi.fn().mockResolvedValue([conversation]);
    vi.spyOn(store, "getApi").mockReturnValue({ listAgentConversations: list } as never);
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: false } });
    await wrapper.setProps({ open: true });
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await wrapper.get("input").setValue("12345678");
    expect(wrapper.text()).toContain("Recent agent conversations");
    expect(wrapper.get("time").attributes("datetime")).toBe(conversation.updatedAt);
    expect(wrapper.text()).toContain("codex");
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.findAll('[role="option"]')[0].attributes("aria-selected")).toBe("true");
    wrapper.unmount();
  });

  it("re-fetches before resuming and asks for confirmation", async () => {
    const store = useAppStore();
    seedWorkspace(store);
    const list = vi.fn().mockResolvedValue([conversation]);
    vi.spyOn(store, "getApi").mockReturnValue({ listAgentConversations: list } as never);
    const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const add = vi.spyOn(store, "quickAddTemplateTab").mockResolvedValue();
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    await vi.waitFor(() => expect(wrapper.text()).toContain("12345678"));
    await wrapper.findAll('[role="option"]').at(-1)!.trigger("click");
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
    expect(list).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith("codex resume " + conversation.sessionId, "Resume codex", "/repo", {
      workspaceId: "here",
      agentResume: true,
    });
    wrapper.unmount();
  });

  it("activates live conversations and hides the feature remotely", async () => {
    const store = useAppStore();
    seedWorkspace(store);
    const live = { ...conversation, liveViewId: "here:agent" };
    const list = vi.fn().mockResolvedValue([live]);
    vi.spyOn(store, "getApi").mockReturnValue({ listAgentConversations: list } as never);
    vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const activate = vi.spyOn(store, "activateView").mockResolvedValue();
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    await vi.waitFor(() => expect(wrapper.text()).toContain("12345678"));
    await wrapper.findAll('[role="option"]').at(-1)!.trigger("click");
    await vi.waitFor(() => expect(activate).toHaveBeenCalled());
    expect(activate).toHaveBeenCalledWith("here:agent");
    wrapper.unmount();

    const remote = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    vi.spyOn(store, "getApi").mockReturnValue({ isRemote: true, listAgentConversations: list } as never);
    await remote.vm.$nextTick();
    expect(remote.text()).not.toContain("Recent agent conversations");
    remote.unmount();
  });

  it("ignores a conversation that disappeared before selection", async () => {
    const store = useAppStore();
    seedWorkspace(store);
    const list = vi.fn().mockResolvedValueOnce([conversation]).mockResolvedValue([]);
    vi.spyOn(store, "getApi").mockReturnValue({ listAgentConversations: list } as never);
    const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, { props: { open: true } });
    await vi.waitFor(() => expect(wrapper.text()).toContain("12345678"));
    await wrapper.findAll('[role="option"]').at(-1)!.trigger("click");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(confirm).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  function mountWithSources() {
    const openSearch = vi.fn();
    const wrapper = mount(SessionNavigator as DefineComponent<{ open: boolean }>, {
      props: { open: true },
      attachTo: document.body,
      global: {
        provide: {
          [quickOpenKey as symbol]: openSearch,
          [searchSourcesKey as symbol]: ref([
            { value: "sessions", label: "Sessions" },
            { value: "files", label: "Files" },
            { value: "jira", label: "Jira" },
          ]),
        },
      },
    });
    const strip = () => wrapper.findAll('[aria-label="Search in"] button');
    return { wrapper, openSearch, strip };
  }

  it("shows the central search sources with Sessions selected", () => {
    const { wrapper, strip } = mountWithSources();
    expect(strip().map((button) => button.text())).toEqual(["Sessions", "Files", "Jira"]);
    expect(strip()[0].attributes("aria-pressed")).toBe("true");
    expect(wrapper.text()).toContain("Shift+Tab Next source");
    wrapper.unmount();
  });

  it("requests the next source on Shift+Tab even without results, without refocusing its own input", async () => {
    const { wrapper, openSearch } = mountWithSources();
    const input = wrapper.get("input");
    await input.setValue("no such session");
    (input.element as HTMLInputElement).blur();
    await input.trigger("keydown", { key: "Tab", shiftKey: true });
    expect(openSearch).toHaveBeenCalledExactlyOnceWith("files");
    expect(document.activeElement).not.toBe(input.element);
    expect(wrapper.emitted("close")).toBeUndefined();
    await input.trigger("keydown", { key: "Tab" });
    expect(document.activeElement).toBe(input.element);
    wrapper.unmount();
  });

  it("requests the clicked source and keeps its own", async () => {
    const { wrapper, openSearch, strip } = mountWithSources();
    await strip()[0].trigger("click");
    expect(openSearch).not.toHaveBeenCalled();
    await strip()[1].trigger("click");
    expect(openSearch).toHaveBeenCalledExactlyOnceWith("files");
    wrapper.unmount();
  });
});
