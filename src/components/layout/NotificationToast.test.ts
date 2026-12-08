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
