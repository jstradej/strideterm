import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { useNotificationStore } from "../stores/notifications.js";
import { useTunnelHealthNotice } from "./useTunnelHealthNotice.js";

const state = vi.hoisted(() => ({ degraded: null as { value: boolean } | null }));

vi.mock("./useRemoteConnection.js", async () => {
  const { ref: vueRef } = await import("vue");
  state.degraded = vueRef(false);
  return {
    useRemoteConnection: () => ({
      tunnelDegraded: state.degraded,
      tunnel: vueRef({ error: "The tunnel lost its connection." }),
    }),
  };
});

vi.mock("../stores/app.js", () => ({ useAppStore: () => ({ myActiveProfileId: "default" }) }));

describe("useTunnelHealthNotice", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setActivePinia(createPinia());
    state.degraded!.value = false;
  });

  test("raises one Notification Center entry per transition into degraded and clears the toast on recovery", async () => {
    const notifications = useNotificationStore();
    useTunnelHealthNotice();
    expect(notifications.persistentToasts).toHaveLength(0);

    state.degraded!.value = true;
    await nextTick();
    expect(notifications.persistentToasts).toHaveLength(1);
    expect(notifications.persistentToasts[0].action).toBe("open-tunnel-settings");
    expect(notifications.sessions).toHaveLength(1);

    state.degraded!.value = false;
    await nextTick();
    expect(notifications.persistentToasts).toHaveLength(0);
    expect(notifications.sessions).toHaveLength(1);

    state.degraded!.value = true;
    await nextTick();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events).toHaveLength(1);
    expect(notifications.persistentToasts).toHaveLength(1);
  });
});
