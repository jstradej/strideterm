import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import type { Ref } from "vue";
import NotificationBell from "./NotificationBell.vue";
import { heartbeatTargetCount, resetHeartbeatForTests } from "../../app/status-heartbeat.js";
import { ATTENTION_BURST_MS } from "../../composables/useAttentionBurst.js";

/**
 * The toolbar bell is a shared heartbeat target only during an attention burst
 * while the active profile has unread notifications. The count badge is the
 * static carrier of that state — the beat only says "look here".
 */

// The inbox array has to be a real Vue ref so badge updates exercise the same
// reactive path used by the live inbox composable.
const bellStore = vi.hoisted(() => ({ pinned: false, panelOpen: false, openPanelOnTab: vi.fn(), closePanel: vi.fn() }));
vi.mock("../../stores/notifications.js", () => {
  return {
    useNotificationStore: () => bellStore,
  };
});

vi.mock("../../composables/useNotificationInbox.js", async () => {
  const { ref } = await import("vue");
  const attentionSessions = ref<unknown[]>([]);
  const reviewSessions = ref<unknown[]>([]);
  return {
    useNotificationInbox: () => ({ attentionSessions, reviewSessions, activitySessions: ref([]) }),
    attentionForTests: attentionSessions,
    reviewForTests: reviewSessions,
  };
});

const inbox = (await import("../../composables/useNotificationInbox.js")) as unknown as {
  attentionForTests: Ref<unknown[]>;
  reviewForTests: Ref<unknown[]>;
};
const attention = inbox.attentionForTests;

describe("NotificationBell — shared heartbeat target", () => {
  beforeEach(() => {
    attention.value = [];
    inbox.reviewForTests.value = [];
    bellStore.pinned = false;
    bellStore.panelOpen = false;
    resetHeartbeatForTests();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  test.each([false, true])("opens Alerts or closes the open overlay (open=%s)", async (open) => {
    bellStore.panelOpen = open;
    const wrapper = mount(NotificationBell);
    const bell = wrapper.get("button");
    expect(bell.attributes("aria-expanded")).toBe(String(open));
    await bell.trigger("click");
    if (open) expect(bellStore.closePanel).toHaveBeenCalledOnce();
    else expect(bellStore.openPanelOnTab).toHaveBeenCalledWith("alerts");
    wrapper.unmount();
  });

  afterEach(() => {
    resetHeartbeatForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("no unread notifications means no heartbeat target", () => {
    const wrapper = mount(NotificationBell);

    expect(heartbeatTargetCount()).toBe(0);
    expect(wrapper.get("button").classes()).not.toContain("notification-bell--has-unread");
    expect(wrapper.get(".notification-bell__badge").text()).toBe("");

    wrapper.unmount();
  });

  test("counts and pulses for pending results even with the dock pinned", async () => {
    bellStore.pinned = true;
    inbox.reviewForTests.value = [{}, {}];
    const wrapper = mount(NotificationBell);
    expect(wrapper.get("button").attributes("aria-label")).toContain("2 results ready to review");
    expect(wrapper.get(".notification-bell__badge").text()).toBe("2");
    expect(heartbeatTargetCount()).toBe(1);
    await wrapper.get("button").trigger("click");
    expect(bellStore.openPanelOnTab).toHaveBeenCalledWith("alerts");
    attention.value = [{}];
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".notification-bell__badge").text()).toBe("3");
    expect(heartbeatTargetCount()).toBe(1);
    wrapper.unmount();
  });

  test("unread > 0 registers the bell and keeps the badge count visible", () => {
    attention.value = [{}, {}, {}];
    const wrapper = mount(NotificationBell);

    expect(heartbeatTargetCount()).toBe(1);
    expect(wrapper.get("button").classes()).toContain("notification-bell--has-unread");
    const badge = wrapper.get(".notification-bell__badge");
    expect(badge.text()).toBe("3");
    expect(badge.classes()).toContain("notification-bell__badge--visible");

    wrapper.unmount();
    expect(heartbeatTargetCount()).toBe(0);
  });

  test("unread dropping back to 0 deregisters the same element", async () => {
    attention.value = [{}, {}];
    const wrapper = mount(NotificationBell);
    const el = wrapper.get("button").element;
    expect(heartbeatTargetCount()).toBe(1);

    attention.value = [];
    await wrapper.vm.$nextTick();

    expect(heartbeatTargetCount()).toBe(0);
    // No remount — the binding, not a v-if, drives registration.
    expect(wrapper.get("button").element).toBe(el);
    expect(wrapper.get("button").classes()).not.toContain("notification-bell--has-unread");
    expect(wrapper.get(".notification-bell__badge").text()).toBe("");

    wrapper.unmount();
  });

  test("unread rising from 0 registers without a remount", async () => {
    const wrapper = mount(NotificationBell);
    const el = wrapper.get("button").element;
    expect(heartbeatTargetCount()).toBe(0);

    attention.value = [{}];
    await wrapper.vm.$nextTick();

    expect(heartbeatTargetCount()).toBe(1);
    expect(wrapper.get("button").element).toBe(el);

    wrapper.unmount();
  });

  test("the bell stops being a heartbeat target when the attention burst ends, the badge stays", async () => {
    vi.useFakeTimers();
    attention.value = [{}, {}, {}];
    const wrapper = mount(NotificationBell);
    expect(heartbeatTargetCount()).toBe(1);

    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    await wrapper.vm.$nextTick();

    expect(heartbeatTargetCount()).toBe(0);
    expect(wrapper.get("button").classes()).toContain("notification-bell--has-unread");
    expect(wrapper.get(".notification-bell__badge").text()).toBe("3");

    wrapper.unmount();
  });

  test("unread in an unfocused window is static until the window gains focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    attention.value = [{}, {}];
    const wrapper = mount(NotificationBell);
    expect(heartbeatTargetCount()).toBe(0);
    expect(wrapper.get(".notification-bell__badge").text()).toBe("2");

    window.dispatchEvent(new Event("focus"));
    await wrapper.vm.$nextTick();

    expect(heartbeatTargetCount()).toBe(1);

    wrapper.unmount();
    expect(heartbeatTargetCount()).toBe(0);
  });
});
