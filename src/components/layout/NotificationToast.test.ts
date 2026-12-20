/**
 * A `question` toast is sticky: the agent is blocked until the user answers,
 * so it has no timer and goes away only on click, on close, or when the
 * question it shows is over.
 *
 * "Over" has to be decided per ALERT. The backend keeps one alert per panel,
 * so a second question replaces the first while the panel's thread stays
 * `waiting` — a toast watching the thread would then show a dead question
 * indefinitely (follow-up review, P2-6).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import { nextTick } from "vue";
import NotificationToast from "./NotificationToast.vue";
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function questionToast(overrides: Record<string, unknown> = {}): any {
  return {
    id: "evt-1",
    kind: "question",
    urgency: "urgent",
    category: "terminal",
    title: "Permission needed: Bash",
    body: "Bash: first",
    viewId: "ws-a:shell",
    sourceAlertId: "alert-1",
    ...overrides,
  };
}

/** A panel with an unanswered question — the thread stays `waiting`. */
function seedWaitingThread(store: ReturnType<typeof useNotificationStore>, sourceAlertId: string) {
  store.addAlertEvent({
    title: "Permission needed: Bash",
    body: "Bash: first",
    kind: "question",
    tier: 1,
    urgency: "urgent",
    workspaceId: "ws-a",
    workspaceName: "Alpha",
    tabName: "Claude Code",
    viewId: "ws-a:shell",
    category: "terminal",
    sourceAlertId,
    occurredAt: new Date().toISOString(),
  });
}

/**
 * App.vue binds `latestToast`, which is null until a toast arrives — the
 * component only becomes visible on that transition, so a test that mounts
 * with the toast already in place would render nothing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function mountWithToast(toast: any) {
  (window as unknown as { strideterm?: unknown }).strideterm = { startupFlags: { windowId: "toast-window" } };
  const appStore = useAppStore();
  if (!appStore.payload) {
    appStore.payload = {
      appState: {
        profiles: [{ id: "p1" }],
        workspaces: [],
        windowSlots: [{ id: "toast-window", profileId: "p1", activeWorkspaceId: "" }],
      },
    } as never;
  }
  const wrapper = mount(NotificationToast, { props: { toast: null } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await wrapper.setProps({ toast } as any);
  await nextTick();
  return wrapper;
}

describe("NotificationToast — sticky question lifecycle", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    window.localStorage.removeItem("strideterm-notifications-pinned");
  });

  it("stays while its own alert is still in the payload", async () => {
    const store = useNotificationStore();
    store.setLiveAlertIds(["alert-1"]);
    const wrapper = await mountWithToast(questionToast());

    expect(wrapper.find(".notification-toast").exists()).toBe(true);
    expect(wrapper.emitted("dismissed")).toBeUndefined();
  });

  it("closes when its alert is replaced by the panel's next question", async () => {
    const store = useNotificationStore();
    seedWaitingThread(store, "alert-1");
    store.setLiveAlertIds(["alert-1"]);
    const wrapper = await mountWithToast(questionToast());
    expect(wrapper.emitted("dismissed")).toBeUndefined();

    // Question B on the same panel: the thread is STILL waiting, and under the
    // old thread-state rule this toast would have stayed up forever.
    store.setLiveAlertIds(["alert-2"]);
    await nextTick();

    expect(store.sessions[0].state).toBe("waiting");
    expect(wrapper.emitted("dismissed")).toHaveLength(1);
    expect(wrapper.find(".notification-toast").exists()).toBe(false);
  });

  it("falls back to the thread state for a toast with no alert id", async () => {
    const store = useNotificationStore();
    seedWaitingThread(store, "alert-legacy");
    const wrapper = await mountWithToast(questionToast({ sourceAlertId: undefined }));
    expect(wrapper.emitted("dismissed")).toBeUndefined();

    store.setState(store.sessions[0].id, "resolved");
    await nextTick();

    expect(wrapper.emitted("dismissed")).toHaveLength(1);
  });

  it("uses failure styling for a reported nonzero exit even when the command completed", async () => {
    const wrapper = await mountWithToast(
      questionToast({
        kind: "completed",
        title: "Command failed",
        urgency: "normal",
        meta: { exitCode: 1 },
        sourceAlertId: undefined,
      }),
    );
    expect(wrapper.get(".notification-toast").classes()).toContain("notification-toast--error");
    expect(wrapper.get(".notification-toast").classes()).not.toContain("notification-toast--completed");
    expect(wrapper.find(".lucide-circle-check").exists()).toBe(false);
    wrapper.unmount();
  });

  it.each([
    ["terminal", true, {}, "Agent turn completed"],
    ["terminal", false, { exitCode: 0 }, "Command succeeded"],
    ["task", true, {}, "Task completed"],
    ["operation", false, {}, "Operation completed"],
    ["automation", false, { automationOutcome: "succeeded" }, "Automation succeeded"],
  ] as const)("marks a confirmed %s result with a labelled check (%s)", async (category, reviewable, meta, label) => {
    const wrapper = await mountWithToast({ kind: "completed", category, reviewable, meta });
    expect(wrapper.get(".notification-toast").classes()).toContain("notification-toast--success");
    expect(wrapper.get('[role="img"]').attributes("aria-label")).toBe(label);
    expect(wrapper.find(".lucide-circle-check").exists()).toBe(true);
    wrapper.unmount();
  });

  it.each([
    ["terminal", {}],
    ["task", { taskFailure: true }],
    ["automation", { automationOutcome: "cancelled" }],
    ["automation", { automationFailure: true }],
  ] as const)("keeps a %s event without a confirmed result neutral or failed (%o)", async (category, meta) => {
    const wrapper = await mountWithToast({ kind: "completed", category, meta });
    expect(wrapper.get(".notification-toast").classes()).not.toContain("notification-toast--success");
    expect(wrapper.find(".lucide-circle-check").exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps action errors visible while transient info toasts still expire", async () => {
    vi.useFakeTimers();
    try {
      const errorWrapper = await mountWithToast(questionToast({ kind: "error", sourceAlertId: undefined }));
      await vi.advanceTimersByTimeAsync(6000);
      expect(errorWrapper.find(".notification-toast").exists()).toBe(true);
      expect(errorWrapper.emitted("dismissed")).toBeUndefined();
      errorWrapper.unmount();

      const infoWrapper = await mountWithToast(questionToast({ kind: "info", sourceAlertId: undefined }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(infoWrapper.find(".notification-toast").exists()).toBe(false);
      expect(infoWrapper.emitted("dismissed")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NotificationToast — isolated tab waiting", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    window.localStorage.removeItem("strideterm-notifications-pinned");
  });

  it("stays sticky and a click opens its Notification Center entry", async () => {
    const store = useNotificationStore();
    const open = vi.spyOn(store, "openPanelOnSession");
    const wrapper = await mountWithToast(
      questionToast({
        category: "sandbox",
        sourceAlertId: undefined,
        viewId: "sandbox-network:ws-a",
        meta: { threadId: "ws-a:sandbox-network:ws-a" },
      }),
    );
    store.addAlertEvent({
      title: "An isolated tab is waiting for your answer",
      kind: "question",
      workspaceId: "ws-a",
      viewId: "sandbox-network:ws-a",
      category: "sandbox",
      sourceAlertId: "sandbox:req-1",
      occurredAt: new Date().toISOString(),
    });
    await nextTick();
    expect(wrapper.find(".notification-toast").exists()).toBe(true);

    await wrapper.get(".notification-toast").trigger("click");
    expect(open).toHaveBeenCalledWith("ws-a:sandbox-network:ws-a");
  });
});

describe("NotificationToast — opening the scoped alert", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    window.localStorage.removeItem("strideterm-notifications-pinned");
  });

  it("opens the exact ordinary question thread and keeps the command visible", async () => {
    const store = useNotificationStore();
    const { event } = store.addAlertEvent({
      title: "Permission needed: AskUserQuestion",
      body: "Bash: deploy the release?",
      kind: "question",
      workspaceId: "ws-a",
      workspaceName: "Alpha",
      tabName: "Claude Code",
      viewId: "ws-a:shell",
      category: "terminal",
      meta: { profileId: "p1" },
      sourceAlertId: "alert-question-1",
      occurredAt: new Date().toISOString(),
    });
    const sessionId = store.sessions[0].id;
    store.setLiveAlertIds(["alert-question-1"]);
    const open = vi.spyOn(store, "openPanelOnSession");
    const fallback = vi.spyOn(store, "openPanelOnTab");
    const wrapper = await mountWithToast({
      id: event.id,
      sourceAlertId: "alert-question-1",
      kind: "question",
      urgency: "urgent",
      category: "terminal",
      title: "Permission needed: AskUserQuestion",
      body: "Bash: deploy the release?",
      meta: { profileId: "p1" },
    });

    expect(wrapper.get(".notification-toast__title").text()).toBe("Answer a question");
    expect(wrapper.get(".notification-toast__body").text()).toBe("Bash: deploy the release?");
    const openInAlerts = wrapper
      .findAll(".notification-toast__open")
      .find((button) => button.text() === "Open in Alerts")!;
    expect(openInAlerts.element.tagName).toBe("BUTTON");
    await openInAlerts.trigger("click");

    expect(open).toHaveBeenCalledWith(sessionId);
    expect(fallback).not.toHaveBeenCalled();
    expect(store.sessions[0].state).toBe("waiting");
  });

  it.each([
    { companionQuestion: undefined, label: "Open terminal" },
    { companionQuestion: "Should I deploy the release?", label: "Answer" },
  ])("offers $label without clearing the question", async ({ companionQuestion, label }) => {
    const store = useNotificationStore();
    const { event } = store.addAlertEvent({
      title: "Permission needed: AskUserQuestion",
      body: companionQuestion || "Bash: deploy the release?",
      kind: "question",
      workspaceId: "ws-a",
      workspaceName: "Alpha",
      tabName: "Claude Code",
      viewId: "ws-a:shell",
      category: "terminal",
      meta: { profileId: "p1", companionQuestion },
      sourceAlertId: "alert-question-terminal-action",
      occurredAt: new Date().toISOString(),
    });
    const sessionId = store.sessions[0].id;
    store.setLiveAlertIds(["alert-question-terminal-action"]);
    const openTerminal = vi.spyOn(store, "requestOpenTerminalForSession");
    const openHistory = vi.spyOn(store, "openPanelOnSession");
    const wrapper = await mountWithToast({
      ...event,
      kind: "question",
      category: "terminal",
      sourceAlertId: "alert-question-terminal-action",
      meta: { profileId: "p1", companionQuestion },
    });

    expect(wrapper.get(".notification-toast__context").text()).toBe("Alpha · Claude Code");
    expect(wrapper.get(".notification-toast__open").text()).toBe(label);
    await wrapper.get(".notification-toast__open").trigger("click");

    expect(openTerminal).toHaveBeenCalledWith(sessionId, event.id);
    expect(openHistory).not.toHaveBeenCalled();
    expect(store.sessions[0].state).toBe("waiting");
    expect(store.sessions[0].snoozedUntil).toBe(0);
  });

  it("opens the exact review thread by its event identity", async () => {
    const store = useNotificationStore();
    const entry = store.add({
      title: "New comment",
      body: "Please update this.",
      kind: "review",
      category: "review",
      viewId: "github:pr-42",
      meta: {
        provider: "github",
        prKey: "github:pr-42",
        connectionId: "gh-main",
        profileId: "p1",
        sourceEventId: "review-event-42",
      },
    });
    const sessionId = store.sessions[0].id;
    const open = vi.spyOn(store, "openPanelOnSession");
    const wrapper = await mountWithToast({
      ...entry,
      category: "review",
      meta: {
        provider: "github",
        prKey: "github:pr-42",
        connectionId: "gh-main",
        profileId: "p1",
        sourceEventId: "review-event-42",
      },
    });

    await wrapper.get(".notification-toast").trigger("click");
    expect(open).toHaveBeenCalledWith(sessionId);
  });

  it("does not open a same-view source thread from a different profile", async () => {
    setActivePinia(createPinia());
    (window as unknown as { strideterm?: unknown }).strideterm = { startupFlags: { windowId: "toast-window" } };
    const appStore = useAppStore();
    appStore.payload = {
      appState: {
        profiles: [{ id: "p1" }, { id: "p2" }],
        workspaces: [
          { id: "ws-p1", profileId: "p1" },
          { id: "ws-p2", profileId: "p2" },
        ],
        windowSlots: [{ id: "toast-window", profileId: "p2", activeWorkspaceId: "ws-p2" }],
      },
    } as never;
    const store = useNotificationStore();
    const p1 = store.addAlertEvent({
      title: "Question from P1",
      kind: "question",
      workspaceId: "ws-p1",
      viewId: "same-panel",
      category: "terminal",
      meta: { profileId: "p1" },
      sourceAlertId: "alert-p1",
      occurredAt: new Date().toISOString(),
    });
    store.addAlertEvent({
      title: "Question from P2",
      kind: "question",
      workspaceId: "ws-p2",
      viewId: "same-panel",
      category: "terminal",
      meta: { profileId: "p2" },
      sourceAlertId: "alert-p2",
      occurredAt: new Date().toISOString(),
    });
    store.setLiveAlertIds(["alert-p1", "alert-p2"]);
    const open = vi.spyOn(store, "openPanelOnSession");
    const openTab = vi.spyOn(store, "openPanelOnTab");
    const wrapper = await mountWithToast({
      id: p1.event.id,
      sourceAlertId: "alert-p1",
      kind: "question",
      category: "terminal",
      title: "P1 question",
      meta: { profileId: "p1" },
      viewId: "same-panel",
    });

    await wrapper.get(".notification-toast").trigger("click");
    expect(open).not.toHaveBeenCalled();
    expect(openTab).toHaveBeenCalledWith("alerts");
  });

  it("opens Alerts when the toast has no unique scoped thread identity", async () => {
    const store = useNotificationStore();
    store.add({ title: "Unrelated", kind: "info", category: "terminal", viewId: "same-view" });
    const open = vi.spyOn(store, "openPanelOnSession");
    const openTab = vi.spyOn(store, "openPanelOnTab");
    const toggle = vi.spyOn(store, "togglePanel");
    const wrapper = await mountWithToast({
      id: "unknown-event",
      kind: "info",
      category: "terminal",
      title: "An update",
      viewId: "same-view",
    });

    await wrapper.get(".notification-toast").trigger("click");
    expect(open).not.toHaveBeenCalled();
    expect(openTab).toHaveBeenCalledWith("alerts");
    expect(toggle).not.toHaveBeenCalled();
  });

  it("clicking the question card requests its exact terminal without toggling an already-open dock", async () => {
    const store = useNotificationStore();
    const { event } = store.addAlertEvent({
      title: "Permission needed: Bash",
      body: "Bash: run tests",
      kind: "question",
      workspaceId: "ws-a",
      viewId: "ws-a:shell",
      category: "terminal",
      meta: { profileId: "p1" },
      sourceAlertId: "alert-question-open",
      occurredAt: new Date().toISOString(),
    });
    const sessionId = store.sessions[0].id;
    store.setLiveAlertIds(["alert-question-open"]);
    store.panelOpen = true;
    const open = vi.spyOn(store, "requestOpenTerminalForSession");
    const toggle = vi.spyOn(store, "togglePanel");
    const wrapper = await mountWithToast({
      id: event.id,
      sourceAlertId: "alert-question-open",
      kind: "question",
      category: "terminal",
      title: "Permission needed: Bash",
      body: "Bash: run tests",
      meta: { profileId: "p1" },
    });

    await wrapper.get(".notification-toast").trigger("click");
    expect(open).toHaveBeenCalledWith(sessionId, event.id);
    expect(toggle).not.toHaveBeenCalled();
    expect(store.panelOpen).toBe(true);
  });
});

describe("NotificationToast — pull request", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("names the PR, and does not repeat its title in the event line", async () => {
    const wrapper = await mountWithToast({
      id: "evt-pr",
      kind: "review",
      category: "review",
      title: "New pull request: ACME_CORE / orders-core — Fix login",
      body: "#33007 by Doe, Jane",
      meta: { provider: "azure-devops", kind: "pr-new", pullRequestTitle: "Fix login" },
    });

    expect(wrapper.get(".notification-toast__title").text()).toBe("New pull request: ACME_CORE / orders-core");
    expect(wrapper.get(".notification-toast__pr-title").text()).toBe("Fix login");
    expect(wrapper.get(".notification-toast__body").text()).toBe("#33007 by Doe, Jane");
  });
});

describe("NotificationToast provider accents", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it.each([
    ["azure-devops", "notification-toast--review-azure", "Azure DevOps pull request"],
    ["github", "notification-toast--review-github", "GitHub pull request"],
    ["gitlab", "notification-toast--review-gitlab", "GitLab merge request"],
  ])("%s toast carries %s and the aria label %s", async (provider, cssClass, label) => {
    const wrapper = await mountWithToast({
      id: "evt-pr",
      kind: "review",
      urgency: "normal",
      category: "review",
      title: "New pull request",
      body: "Improve startup",
      viewId: "pr-1",
      meta: { provider, kind: "pr-new", reviewActionKind: "pr-new", prKey: "pr-1" },
    });
    expect(wrapper.find(".notification-toast").classes()).toContain(cssClass);
    expect(wrapper.find(`svg[aria-label="${label}"]`).exists()).toBe(true);
  });

  it("an unknown provider gets no provider accent and no Azure label", async () => {
    const wrapper = await mountWithToast({
      id: "evt-pr",
      kind: "review",
      urgency: "normal",
      category: "review",
      title: "New pull request",
      body: "x",
      viewId: "pr-1",
      meta: { provider: "bitbucket", kind: "pr-new", reviewActionKind: "pr-new", prKey: "pr-1" },
    });
    expect(wrapper.find(".notification-toast").classes().join(" ")).not.toContain("review-azure");
    expect(wrapper.find('svg[aria-label="Pull request"]').exists()).toBe(true);
  });
});
