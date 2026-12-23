/**
 * Component test for NotificationCenter — verifies that the profile label
 * element renders when a notification session has a known meta.profileId.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import { h, nextTick, ref } from "vue";
import NotificationCenter from "./NotificationCenter.vue";
import NotificationToast from "./NotificationToast.vue";
import RunningAgentsPanel from "./RunningAgentsPanel.vue";
import { collectSupervisedAgents } from "../../app/selectors.js";
import { buildActivityForest } from "../../app/workspace-activity-tree.js";
import { projectPresentedForest } from "../../app/sidebar-presented-rows.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { apiKey } from "../../types/keys.js";
import { windowBackend } from "../../window-backend.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

function makePayload(overrides: AnyApi = {}): AnyApi {
  return {
    meta: {
      appVersion: "0.0.0",
      platform: "test",
      repositoryUrl: "",
      versionCheck: {},
      recoveryCandidates: [],
    },
    appState: {
      activeWorkspaceId: "ws-a",
      profiles: [{ id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["ws-a"] }],
      workspaces: [
        {
          id: "ws-a",
          name: "WsA",
          profileId: "p1",
          panels: [{ id: "sh", title: "Shell", command: "" }],
          kind: "terminal",
          cwd: "/tmp/a",
        },
      ],
      windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
      settings: {},
      tabTemplates: [],
      ssh: {
        hosts: [],
        keys: [],
        certificates: [],
        knownHosts: {},
        settings: { defaultAgentMode: "inherit", importedSshConfig: false },
      },
      ...overrides.appState,
    },
    workspace: null,
    attention: { sessions: {}, alerts: [] },
    docker: {
      available: false,
      backend: null,
      contexts: [],
      containers: [],
      lazydocker: { available: false, backend: null, error: "" },
      error: "",
      lastUpdatedAt: null,
    },
    git: { workspaces: {}, activeWorkspace: null, connections: [] },
    azureDevops: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    github: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    reviewBridge: { sessions: {}, enabled: false },
    plugins: [],
    environment: {},
    remoteAccess: { enabled: false, host: "", port: 0, tunnel: { active: false, url: null, error: null } },
    taskRunner: {},
    ...overrides,
  };
}

describe("NotificationCenter — sessionProfileLabel render", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("does not render a profile label for the ACTIVE profile — the only one the dock shows", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    // Seed app store with a profile
    appStore.payload = makePayload() as AnyApi;

    // Open the panel so the aside renders
    notifStore.panelOpen = true;

    // Add a session stamped with the active profile id so it passes sessionInActiveProfile
    notifStore.add({
      title: "Task done",
      kind: "completed",
      workspaceId: "ws-a",
      viewId: "ws-a:other",
      meta: { profileId: "p1" },
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    // The card renders…
    expect(wrapper.find(".notification-item").exists()).toBe(true);
    // …but naming the profile the user is already in tells them nothing, so
    // the tag is gone. NotificationCenter.profile-label.test.ts covers the
    // foreign-profile case, which is the only one the tag is for.
    expect(wrapper.find(".notification-item__profile-label").exists()).toBe(false);
  });

  it("partitions Needs you ahead of Activity and clears only profile Activity", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "AskUserQuestion",
      body: "AskUserQuestion",
      kind: "waiting",
      urgency: "urgent",
      workspaceId: "ws-a",
      workspaceName: "Backend API",
      tabName: "Codex",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });
    notifStore.add({
      title: "Task finished",
      body: "Tests passed.",
      kind: "completed",
      workspaceId: "ws-a",
      workspaceName: "Backend API",
      tabName: "Build",
      viewId: "ws-a:other",
      meta: { profileId: "p1" },
    });
    for (let index = 0; index < 8; index += 1) {
      notifStore.add({
        title: `Older event ${index + 1}`,
        kind: "completed",
        category: "mobile",
        meta: { profileId: "p1" },
        viewId: `mobile:${index}`,
      });
    }

    const wrapper = mount(NotificationCenter);
    await nextTick();
    const titles = wrapper.findAll(".notification-item__title").map((title) => title.text());
    expect(titles[0]).toBe("Answer a question");
    expect(titles).toHaveLength(9);
    expect(wrapper.get("#notification-activity-items").attributes("style")).toContain("display: none");
    expect(wrapper.find(".notification-item--waiting .notification-item__context").text()).toBe("Backend API · Codex");
    expect(wrapper.text()).not.toContain("Nothing needs your attention.");
    expect(wrapper.text()).not.toContain("Your agent is waiting for your answer in the terminal.");
    const disclosure = wrapper.find(".notification-inbox__disclosure");
    expect(disclosure.attributes("aria-expanded")).toBe("false");
    const keyboardEvent = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });
    disclosure.element.dispatchEvent(keyboardEvent);
    expect(keyboardEvent.defaultPrevented).toBe(false);
    await disclosure.trigger("click");
    expect(disclosure.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get("#notification-activity-items").attributes("style") || "").not.toContain("display: none");
    await disclosure.trigger("click");
    expect(disclosure.attributes("aria-expanded")).toBe("false");
    await disclosure.trigger("click");
    expect(wrapper.findAll(".notification-item")).toHaveLength(9);
    await wrapper.find(".notification-inbox__more").trigger("click");
    expect(wrapper.findAll(".notification-item")).toHaveLength(10);

    await wrapper.find(".notification-center__action--danger").trigger("click");
    expect(notifStore.sessions).toHaveLength(1);
    expect(notifStore.sessions[0].state).toBe("waiting");
    expect(wrapper.text()).toContain("Answer a question");
  });

  it("keeps the keyboard on remaining requests after the selected one moves to history", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.pinned = true;
    for (const viewId of ["one", "two"]) {
      store.add({ viewId, workspaceId: "ws-a", title: viewId, kind: "question" });
    }
    const wrapper = mount(NotificationCenter);
    const panel = wrapper.get("aside");
    await panel.trigger("keydown", { key: "ArrowDown" });
    const selected = wrapper.get(".notification-item--selected").attributes("data-notification-session");
    if (!selected) throw new Error("The selected row must identify a notification session");
    store.markRead(selected);
    await nextTick();
    expect(wrapper.get(".notification-item--selected").attributes("data-notification-session")).not.toBe(selected);
    expect(wrapper.get(".notification-item--selected").text()).toContain("Answer a question");
    wrapper.unmount();
  });

  it("mutes a zero Needs you count and gives pending reviews their own badge", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    const wrapper = mount(NotificationCenter);
    const needsYou = wrapper.get(".notification-inbox__section--attention .notification-inbox__heading");
    expect(needsYou.get(".notification-inbox__count").text()).toBe("0");
    expect(needsYou.find(".notification-center__title-badge").exists()).toBe(false);

    store.add({ viewId: "build", workspaceId: "ws-a", title: "Build finished", kind: "completed", reviewable: true });
    store.add({ viewId: "ws-a:sh", workspaceId: "ws-a", title: "Answer a question", kind: "question" });
    await nextTick();

    expect(needsYou.get(".notification-center__title-badge").text()).toBe("1");
    expect(wrapper.get(".notification-inbox__section--review .notification-inbox__count--review").text()).toBe("1");
    wrapper.unmount();
  });

  it("puts unseen results before collapsed Activity and keeps them when Activity is cleared", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({
      viewId: "finished-build",
      workspaceId: "ws-a",
      title: "Tests finished",
      body: "12 tests passed",
      kind: "completed",
      reviewable: true,
      meta: { profileId: "p1", exitCode: 0 },
    });
    store.add({
      viewId: "failed-command",
      workspaceId: "ws-a",
      title: "Shell command finished",
      kind: "completed",
      reviewable: true,
      meta: { profileId: "p1", exitCode: 1 },
    });
    store.add({ viewId: "ordinary-activity", workspaceId: "ws-a", title: "Commit received", kind: "info" });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    const headings = wrapper.findAll(".notification-inbox__heading h3").map((heading) => heading.text());
    expect(headings).toEqual(["Needs you", "Ready to review", "Activity"]);
    expect(wrapper.get("#notification-activity-items").attributes("style")).toContain("display: none");
    expect(wrapper.get('[data-notification-session="ws-a:failed-command"]').text()).toContain("Failed · exit 1");
    await wrapper
      .get('[data-notification-session="ws-a:finished-build"] [data-testid="notification-open-result"]')
      .trigger("click");
    await flushPromises();
    // This historical terminal no longer exists, so navigation must not
    // consume the result. It can still be acknowledged from the row.
    expect(store.sessions.find((session) => session.viewId === "finished-build")?.events[0].reviewed).not.toBe(true);
    await wrapper
      .get('[data-notification-session="ws-a:finished-build"] [data-testid="notification-mark-reviewed"]')
      .trigger("click");
    await nextTick();
    expect(
      wrapper.find('.notification-inbox__section--review [data-notification-session="ws-a:finished-build"]').exists(),
    ).toBe(false);
    await wrapper.get(".notification-center__action--danger").trigger("click");
    expect(store.sessions.map((session) => session.viewId)).toContain("failed-command");
    expect(store.sessions.map((session) => session.viewId)).not.toContain("ordinary-activity");
    wrapper.unmount();
  });

  it("offers no snooze action or keyboard snooze for sandbox decisions", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({
      viewId: "sandbox-request",
      workspaceId: "ws-a",
      title: "Network access",
      kind: "question",
      category: "sandbox",
      meta: { profileId: "p1", deadlineAt: Date.now() + 90_000 },
    });
    const wrapper = mount(NotificationCenter);
    const panel = wrapper.get("aside");
    expect(wrapper.text()).not.toContain("Snooze 10 min");
    expect(wrapper.find('button[aria-label="More snooze options"]').exists()).toBe(false);
    await panel.trigger("keydown", { key: "s" });
    expect(store.sessions[0].snoozedUntil).toBe(0);
    wrapper.unmount();
  });

  it("advances one queue item at a time and retains its place when an unpinned panel returns", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({ viewId: "question-one", workspaceId: "ws-a", title: "First?", kind: "question" });
    store.add({ viewId: "question-two", workspaceId: "ws-a", title: "Second?", kind: "question" });
    store.add({
      viewId: "result",
      workspaceId: "ws-a",
      title: "Run finished",
      kind: "completed",
      reviewable: true,
    });
    const wrapper = mount(NotificationCenter, { attachTo: document.body });
    await nextTick();
    await wrapper.get('[data-testid="notification-next"]').trigger("click");
    const second = wrapper.get(".notification-item--selected").attributes("data-notification-session");
    expect(second).not.toBe("ws-a:result");
    store.closePanel();
    await nextTick();
    store.panelOpen = true;
    await nextTick();
    await wrapper.get('[data-testid="notification-next"]').trigger("click");
    expect(wrapper.get(".notification-item--selected").attributes("data-notification-session")).toBe("ws-a:result");
    wrapper.unmount();
  });

  it("routes a companion decision to its task dashboard and displays the actual question", async () => {
    const app = useAppStore();
    app.payload = makePayload();
    app.payload!.appState.workspaces[0].panels.push({
      id: "task-dashboard-id",
      title: "Dashboard",
      command: "__task-dashboard__",
    });
    const activateView = vi.spyOn(app, "activateView").mockResolvedValue(undefined);
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({
      viewId: "task-session",
      workspaceId: "ws-a",
      title: "Task failed",
      kind: "question",
      category: "task",
      meta: { profileId: "p1", companionQuestion: "Which deployment target should I use?" },
    });
    const wrapper = mount(NotificationCenter);
    await nextTick();
    expect(wrapper.get('[data-testid="notification-companion-question"]').text()).toBe(
      "Which deployment target should I use?",
    );
    expect(wrapper.get(".notification-item__title").text()).toBe("Your decision");
    await wrapper.get('[data-testid="notification-answer-companion"]').trigger("click");
    await flushPromises();
    expect(activateView).toHaveBeenCalledWith("task-dashboard:task-dashboard-id");
    wrapper.unmount();
  });

  it("opens a failed task on its dashboard and leaves it pending until the runner resumes", async () => {
    const app = useAppStore();
    app.payload = makePayload();
    app.payload!.appState.workspaces[0].panels.push({ id: "board", title: "Dashboard", command: "__task-dashboard__" });
    const activate = vi.spyOn(app, "activateView").mockResolvedValue(undefined);
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({
      viewId: "ws-a:sh",
      workspaceId: "ws-a",
      title: "Task failed",
      kind: "waiting",
      category: "task",
      meta: { profileId: "p1", taskFailure: true },
    });
    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Open task")!
      .trigger("click");
    await flushPromises();
    expect(activate).toHaveBeenCalledWith("task-dashboard:board");
    expect(store.sessions[0].state).toBe("waiting");
    wrapper.unmount();
  });

  it("opens the exact toast thread from collapsed history and leaves an outstanding request waiting", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    store.add({ workspaceId: "ws-a", viewId: "ws-a:sh", kind: "question", title: "Which test suite?" });
    const event = store.add({ category: "mobile", kind: "info", title: "Phone connected", viewId: "phone" });
    const panel = mount(NotificationCenter, { attachTo: document.body });
    const activeToast = ref<(typeof event & { category: string }) | null>(null);
    const toast = mount(
      { render: () => h(NotificationToast, { toast: activeToast.value }) },
      { attachTo: document.body },
    );
    await panel.get(".notification-inbox__disclosure").trigger("click");
    activeToast.value = { ...event, category: "mobile" };
    await nextTick();
    const open = toast.get(".notification-toast__open");
    await open.trigger("pointerdown");
    expect(store.panelOpen).toBe(true);
    await open.trigger("click");
    await flushPromises();
    expect(panel.get(".notification-inbox__disclosure").attributes("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(panel.get(".notification-item--activity").element);
    expect(store.sessions.find((session) => session.viewId === "ws-a:sh")?.state).toBe("waiting");
    toast.unmount();
    panel.unmount();
  });

  it("opens a Jira alert using its exact same-profile connection and reports disabled sources", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    const connections = [
      {
        id: "jira-target",
        profileId: "p1",
        enabled: true,
        label: "Target account",
        webUrl: "https://jira.example/jira",
        issueKeyPrefixes: [],
      },
      {
        id: "same-host-other-account",
        profileId: "p1",
        enabled: true,
        label: "Other account",
        webUrl: "https://jira.example/other",
        issueKeyPrefixes: ["ENG"],
      },
      {
        id: "foreign",
        profileId: "p2",
        enabled: true,
        label: "Foreign",
        webUrl: "https://foreign.example",
        issueKeyPrefixes: ["ENG"],
      },
      {
        id: "disabled",
        profileId: "p1",
        enabled: false,
        label: "Disabled",
        webUrl: "https://disabled.example",
        issueKeyPrefixes: ["ENG"],
      },
    ];
    notifStore.add({
      title: "ENG-9 updated",
      body: "Jira issue changed in a saved query.",
      kind: "jira",
      workspaceId: "ws-a",
      viewId: "ws-a:jira",
      category: "jira",
      meta: {
        profileId: "p1",
        jiraIssueRef: { provider: "jira", connectionId: "jira-target", issueId: "99", issueKey: "ENG-9" },
      },
    });
    notifStore.add({
      title: "ENG-10 updated",
      body: "Jira issue changed in a saved query.",
      kind: "jira",
      workspaceId: "ws-a",
      viewId: "ws-a:jira-disabled",
      category: "jira",
      meta: {
        profileId: "p1",
        jiraIssueRef: { provider: "jira", connectionId: "disabled", issueId: "100", issueKey: "ENG-10" },
      },
    });
    const wrapper = mount(NotificationCenter, {
      global: {
        provide: {
          [apiKey as symbol]: { listJiraConnections: vi.fn().mockResolvedValue(connections), openExternal },
        },
      },
    });
    await flushPromises();
    const link = wrapper.get(".notification-item__jira-link");
    expect(link.attributes("href")).toBe("https://jira.example/jira/browse/ENG-9");
    expect(link.attributes("target")).toBe("_blank");
    expect(link.attributes("rel")).toBe("noopener noreferrer");
    expect(wrapper.text()).toContain("Jira connection unavailable in this profile.");
    expect(wrapper.text()).not.toContain("Other account");
    await link.trigger("click");
    expect(openExternal).toHaveBeenCalledWith("https://jira.example/jira/browse/ENG-9");

    openExternal.mockRejectedValueOnce(new Error("Error invoking remote method 'shell:open-external': Error: blocked"));
    await link.trigger("click");
    await flushPromises();
    expect(notifStore.sessions.flatMap((session) => session.events).map((event) => event.body)).toContain("blocked");
  });

  it("does not render profile label when meta.profileId is absent", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;

    // Session with no profileId — sessionProfileLabel returns ""
    notifStore.add({
      title: "Task done",
      kind: "completed",
      workspaceId: "ws-a",
      viewId: "ws-a:sh2",
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    expect(wrapper.find(".notification-item__profile-label").exists()).toBe(false);
  });

  it("shows provider PR identity, ready state, and starts a basic review", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    const startPullRequestReview = vi.fn(async () => ({
      started: true as const,
      operationId: "review-op-1",
      replayed: false,
    }));
    const meta = {
      provider: "github",
      kind: "pr-new",
      reviewActionKind: "pr-new",
      prKey: "repo:17",
      profileId: "p1",
      draftState: "ready",
      headSha: "head-1",
    };
    notifStore.add({
      title: "New pull request in repo #17",
      body: "Improve startup",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "repo:17",
      meta,
    });

    const wrapper = mount(NotificationCenter, {
      global: { provide: { [apiKey]: { startPullRequestReview } as AnyApi } },
    });
    await nextTick();
    expect(wrapper.find('svg[aria-label="GitHub pull request"]').exists()).toBe(true);
    expect(wrapper.find(".notification-item__pr-state").text()).toBe("Ready");
    await wrapper.find(".notification-item__start-review").trigger("click");
    await flushPromises();
    expect(startPullRequestReview).toHaveBeenCalledWith({
      provider: "github",
      prKey: "repo:17",
      idempotencyKey: expect.any(String),
    });
    expect(wrapper.find(".notification-item__start-review").text()).toContain("Review starting");

    const activateProfile = vi.spyOn(appStore, "activateProfile");
    appStore.payload = makePayload({
      appState: {
        profiles: [
          { id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["ws-a"] },
          { id: "p2", name: "Profile Beta", color: "#fff", workspaceIds: [] },
        ],
        windowSlots: [{ id: "slot1", profileId: "p2", activeWorkspaceId: "", activeSessionId: "" }],
      },
      operations: {
        running: [],
        lastResults: [
          {
            operationId: "review-op-1",
            kind: "review.start",
            profileId: "p1",
            workspaceId: "ws-a",
            finishedAt: new Date().toISOString(),
            result: { workspaceId: "ws-a", provider: "github", prKey: "repo:17", agent: "Codex" },
          },
        ],
      },
    }) as AnyApi;
    await flushPromises();
    expect(activateProfile).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem("strideterm-pr-review-starts-v1") || "{}")).toMatchObject({
      "p1|github:repo:17:head-1": { operationId: "review-op-1" },
    });
  });

  it("lets a failed basic review start lead to the pull request it was for", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload({
      appState: {
        profiles: [{ id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["rev-ws"] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "", activeSessionId: "" }],
        workspaces: [
          {
            id: "rev-ws",
            name: "repo #17",
            kind: "terminal",
            profileId: "p1",
            panels: [],
            review: { provider: "github", connectionId: "gh-1", prKey: "repo:17" },
          },
        ],
      },
    }) as AnyApi;
    notifStore.panelOpen = true;
    const startPullRequestReview = vi.fn(async () => {
      throw new Error("The pull request is no longer in the synced list.");
    });
    notifStore.add({
      title: "New pull request in repo #17",
      body: "Improve startup",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "repo:17",
      meta: {
        provider: "github",
        connectionId: "gh-1",
        kind: "pr-new",
        reviewActionKind: "pr-new",
        prKey: "repo:17",
        profileId: "p1",
        draftState: "ready",
        headSha: "head-2",
      },
    });
    const wrapper = mount(NotificationCenter, {
      global: { provide: { [apiKey]: { startPullRequestReview } as AnyApi } },
    });
    await nextTick();
    await wrapper.find(".notification-item__start-review").trigger("click");
    await flushPromises();
    const failure = notifStore.sessions.find((session) => session.events[0]?.title === "Could not start review");
    expect(failure?.workspaceId).toBe("rev-ws");
  });

  it("reconciles a replayed terminal result once even while its workspace is not in the payload", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    const startedAt = new Date().toISOString();
    const startPullRequestReview = vi.fn(async () => ({
      started: true as const,
      operationId: "review-op-replayed",
      replayed: true,
      outcome: {
        operationId: "review-op-replayed",
        kind: "review.start",
        profileId: "p1",
        finishedAt: startedAt,
        result: { workspaceId: "review-workspace" },
      },
    }));
    notifStore.add({
      title: "New pull request in repo #18",
      body: "Improve startup",
      kind: "review",
      category: "review",
      workspaceId: "",
      viewId: "repo:18",
      meta: {
        provider: "github",
        kind: "pr-new",
        reviewActionKind: "pr-new",
        prKey: "repo:18",
        profileId: "p1",
        draftState: "ready",
        headSha: "head-18",
      },
    });
    const wrapper = mount(NotificationCenter, {
      global: { provide: { [apiKey]: { startPullRequestReview } as AnyApi } },
    });

    await wrapper.get(".notification-item__start-review").trigger("click");
    await flushPromises();
    const persisted = JSON.parse(window.localStorage.getItem("strideterm-pr-review-starts-v1") || "{}");
    expect(persisted["p1|github:repo:18:head-18"]).toMatchObject({
      operationId: "review-op-replayed",
      workspaceId: "review-workspace",
    });
  });

  it("names an entry with no tab by its own title, not the 'Workspace › Tab' placeholders", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;

    notifStore.showError("Couldn't open a path from the terminal", "File not found — C:\\tmp\\x.md", {
      profileId: "p1",
    });
    // Only the workspace id is known — its name comes from the payload.
    notifStore.showError("Pull request failed", "boom", { workspaceId: "ws-a" });

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    const titles = wrapper.findAll(".notification-item__title").map((el) => el.text());
    expect(titles).toHaveLength(2);
    expect(titles).toEqual(
      expect.arrayContaining(["Couldn't open a path from the terminal", "WsA › Pull request failed"]),
    );
    // Nothing is waiting on the user, so no Jump / Dismiss / Snooze row.
    expect(wrapper.find(".notification-item__quick-actions").exists()).toBe(false);
  });

  it("shows compact error history details and suppresses only errors represented in the active Alerts timeline", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    const wrapper = mount(NotificationCenter);
    await nextTick();

    notifStore.pushPersistentToast({
      title: "Couldn't remove workspace",
      body: "Workspace folder could not be removed. Another process may be using this folder.",
      kind: "error",
      profileId: "p1",
      workspaceId: "ws-a",
      copyPath: "C:\\work\\project",
      dedupeKey: "p1:workspace-delete:ws-a",
      details: {
        rawError: "EBUSY: resource busy or locked",
        workspaceTitle: "Project A",
        path: "C:\\work\\project",
      },
    });
    await nextTick();

    expect(notifStore.persistentToasts).toHaveLength(1);
    await wrapper.get('[aria-controls="notification-activity-items"]').trigger("click");
    expect(wrapper.text()).toContain("Workspace: Project A");
    expect(wrapper.text()).toContain("EBUSY: resource busy or locked");
    expect(wrapper.text()).toContain("Copy path");
    expect(notifStore.persistentToasts).toHaveLength(0);
    notifStore.openPanelOnSession(notifStore.sessions.find((s) => s.workspaceId === "ws-a")!.id);
    await nextTick();
    await nextTick();
    expect((wrapper.get(".notification-item__details").element as HTMLDetailsElement).open).toBe(true);

    notifStore.pushPersistentToast({
      title: "Couldn't remove workspace",
      body: "Workspace could not be removed.",
      kind: "error",
      profileId: "p2",
      workspaceId: "ws-a",
      dedupeKey: "p2:workspace-delete:ws-a",
      details: { rawError: "EACCES", workspaceTitle: "Project A" },
    });
    await nextTick();
    expect(notifStore.persistentToasts).toHaveLength(1);
  });

  it("does not render profile label when profileId references a deleted/unknown profile", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;

    // Session has profileId that is not in appStore.payload.appState.profiles
    notifStore.add({
      title: "Old task",
      kind: "completed",
      workspaceId: "ws-a",
      viewId: "ws-a:sh3",
      meta: { profileId: "p1" }, // passes sessionInActiveProfile
    });

    // Mutate the payload to have an EMPTY profiles list (simulates deleted profile)
    appStore.payload = makePayload({ appState: { profiles: [] } }) as AnyApi;

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    // sessionProfileLabel returns "" when profile is not found
    expect(wrapper.find(".notification-item__profile-label").exists()).toBe(false);
  });

  it("does not clear or resolve a cross-profile notification when switch confirmation is cancelled", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [
          { id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["ws-a"] },
          { id: "p2", name: "Profile Beta", color: "#fff", workspaceIds: ["ws-b"] },
        ],
        workspaces: [
          {
            id: "ws-a",
            name: "WsA",
            profileId: "p1",
            panels: [{ id: "sh", title: "Shell", command: "" }],
            kind: "terminal",
            cwd: "/tmp/a",
          },
          {
            id: "ws-b",
            name: "WsB",
            profileId: "p2",
            panels: [{ id: "sh", title: "Shell", command: "" }],
            kind: "terminal",
            cwd: "/tmp/b",
          },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
      },
    }) as AnyApi;
    notifStore.panelOpen = true;

    notifStore.add({
      title: "Needs input",
      kind: "waiting",
      workspaceId: "ws-b",
      viewId: "ws-b:sh",
      // Deliberately stale profile stamp so the row is visible in p1 while
      // the target workspace resolves to p2. This exercises the cancel path
      // without changing NotificationCenter's active-profile list filter.
      meta: { profileId: "p1" },
    });

    (appStore as AnyApi).confirmInApp = vi.fn(() => Promise.resolve(false));
    (appStore as AnyApi).activateProfile = vi.fn(() => Promise.resolve());
    const clearSpy = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    await wrapper.find(".quick-action").trigger("click");
    await nextTick();
    await Promise.resolve();

    expect((appStore as AnyApi).confirmInApp).toHaveBeenCalled();
    expect((appStore as AnyApi).activateProfile).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(notifStore.sessions[0].state).toBe("waiting");
  });

  it("jump: surfaces a toast and leaves the session unresolved when activateWorkspaceInGrid rejects", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["ws-a"] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          {
            id: "ws-a",
            name: "WsA",
            profileId: "p1",
            panels: [{ id: "sh", title: "Shell", command: "" }],
            kind: "terminal",
            cwd: "/tmp/a",
          },
          {
            id: "ws-b",
            name: "WsB",
            profileId: "p1",
            panels: [{ id: "sh", title: "Shell", command: "" }],
            kind: "terminal",
            cwd: "/tmp/b",
          },
        ],
      },
    }) as AnyApi;
    notifStore.panelOpen = true;

    notifStore.add({
      title: "Needs input",
      kind: "waiting",
      workspaceId: "ws-b",
      viewId: "ws-b:sh",
      meta: { profileId: "p1" },
    });

    (appStore as AnyApi).activateWorkspaceInGrid = vi.fn(() => Promise.reject(new Error("grid busy")));
    const clearSpy = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    await wrapper.find(".quick-action").trigger("click"); // Jump is the first quick action
    await nextTick();
    await Promise.resolve();
    await Promise.resolve();

    expect((appStore as AnyApi).activateWorkspaceInGrid).toHaveBeenCalledWith("ws-b");
    // A failed navigation must not be treated as "cleared" — session stays waiting.
    expect(clearSpy).not.toHaveBeenCalled();
    expect(notifStore.sessions.find((s) => s.viewId === "ws-b:sh")!.state).toBe("waiting");
    expect(notifStore.sessions.find((s) => s.category === "error")).toBeTruthy();
    const errorSession = notifStore.sessions.find((s) => s.category === "error")!;
    expect(errorSession.events[0].title).toBe("Open workspace failed");
    expect(errorSession.events[0].body).toBe("grid busy");
  });

  it("jump: surfaces a toast and leaves the session unresolved when activateView (open tab) rejects", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();

    appStore.payload = makePayload({
      appState: {
        activeWorkspaceId: "ws-a",
        profiles: [{ id: "p1", name: "Profile Alpha", color: "#fff", workspaceIds: ["ws-a"] }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-a", activeSessionId: "" }],
        workspaces: [
          {
            id: "ws-a",
            name: "WsA",
            profileId: "p1",
            panels: [{ id: "sh", title: "Shell", command: "" }],
            kind: "terminal",
            cwd: "/tmp/a",
          },
        ],
      },
    }) as AnyApi;
    notifStore.panelOpen = true;

    // Target the already-active workspace so the jump skips workspace activation
    // and goes straight to opening the tab (activateView).
    notifStore.add({
      title: "Needs input",
      kind: "waiting",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });

    (appStore as AnyApi).activateView = vi.fn(() => Promise.reject(new Error("tab boom")));
    const clearSpy = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    await wrapper.find(".quick-action").trigger("click"); // Jump is the first quick action
    await nextTick();
    await Promise.resolve();
    await Promise.resolve();

    expect((appStore as AnyApi).activateView).toHaveBeenCalledWith("ws-a:sh");
    // A failed tab open must not be treated as "cleared" — session stays waiting.
    expect(clearSpy).not.toHaveBeenCalled();
    expect(notifStore.sessions.find((s) => s.viewId === "ws-a:sh")!.state).toBe("waiting");
    const errorSession = notifStore.sessions.find((s) => s.category === "error")!;
    expect(errorSession.events[0].title).toBe("Open tab failed");
    expect(errorSession.events[0].body).toBe("tab boom");
  });

  it("keeps a failed Dismiss available until a retry succeeds", async () => {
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

    vi.spyOn(appStore, "activateView").mockResolvedValue(undefined);
    const clear = vi
      .spyOn(notifStore, "clearOnBackend")
      .mockRejectedValueOnce(new Error("backend unreachable"))
      .mockResolvedValue(true);

    const wrapper = mount(NotificationCenter);
    await nextTick();
    await nextTick();

    const button = wrapper.findAll(".quick-action").find((item) => item.text() === "Dismiss")!;
    await button.trigger("click");
    await flushPromises();
    expect(notifStore.sessions.find((s) => s.viewId === "ws-a:sh")?.state).toBe("waiting");
    expect(notifStore.panelOpen).toBe(true);
    const errorSession = notifStore.sessions.find((s) => s.category === "error");
    expect(errorSession).toBeTruthy();
    expect(errorSession!.events[0].title).toBe("Clear notification failed");
    expect(errorSession!.events[0].body).toBe("backend unreachable");
    await button.trigger("click");
    await flushPromises();
    expect(clear).toHaveBeenLastCalledWith("ws-a:sh", { dismissed: true });
    expect(notifStore.sessions.find((s) => s.viewId === "ws-a:sh")?.state).toBe("resolved");
    wrapper.unmount();
  });

  it("opens a pending terminal without acknowledging it, including in the pinned dock", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.pinned = true;
    notifStore.panelOpen = true;
    notifStore.add({
      title: "Needs input",
      kind: "question",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });
    const activateView = vi.spyOn(appStore, "activateView").mockResolvedValue(undefined);
    const clear = vi.spyOn(notifStore, "clearOnBackend");

    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll(".quick-action")
      .find((item) => item.text() === "Open terminal")!
      .trigger("click");
    await flushPromises();

    expect(activateView).toHaveBeenCalledWith("ws-a:sh");
    expect(clear).not.toHaveBeenCalled();
    expect(notifStore.sessions.find((session) => session.viewId === "ws-a:sh")?.state).toBe("waiting");
    expect(notifStore.pinned || notifStore.panelOpen).toBe(true);
    wrapper.unmount();
  });

  it("does not offer terminal decision actions for a passive app error with a view id", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = makePayload() as AnyApi;
    notifStore.panelOpen = true;
    notifStore.add({
      category: "error",
      title: "Background operation failed",
      kind: "error",
      workspaceId: "ws-a",
      viewId: "ws-a:sh",
      meta: { profileId: "p1" },
    });

    const wrapper = mount(NotificationCenter);
    await nextTick();

    const row = wrapper
      .findAll(".notification-item")
      .find((item) => item.text().includes("Background operation failed"));
    expect(row).toBeTruthy();
    expect(row!.text()).not.toContain("Open terminal");
    expect(row!.text()).not.toContain("Dismiss");
    expect(row!.text()).not.toContain("Snooze 10 min");
    wrapper.unmount();
  });

  it("keeps a new question that arrives while a previous question is being dismissed", async () => {
    useAppStore().payload = makePayload();
    const store = useNotificationStore();
    store.panelOpen = true;
    const terminal = { workspaceId: "ws-a", viewId: "ws-a:sh", kind: "question" } as const;
    store.add({ ...terminal, title: "Use the default region?" });
    let finish!: (matched: boolean) => void;
    vi.spyOn(store, "clearOnBackend").mockReturnValue(new Promise<boolean>((resolve) => (finish = resolve)));
    const wrapper = mount(NotificationCenter);
    await wrapper
      .findAll("button")
      .find((button) => button.attributes("aria-label") === "Mark handled")!
      .trigger("click");
    store.add({ ...terminal, title: "Which region should I use?" });
    finish(true);
    await flushPromises();
    expect(store.sessions[0].state).toBe("waiting");
    expect(store.sessions[0].events[0].title).toBe("Which region should I use?");
    wrapper.unmount();
  });
});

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
