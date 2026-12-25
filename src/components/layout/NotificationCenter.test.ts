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
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { apiKey } from "../../types/keys.js";
import { type AnyApi, makePayload } from "../../../test/helpers/NotificationCenter-harness.js";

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
