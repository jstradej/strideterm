import { beforeEach, describe, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAppStore } from "./app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

describe("activation leaves the dashboard", () => {
  let store: AnyApi;

  beforeEach(() => {
    setActivePinia(createPinia());
    store = useAppStore();
    store.dashboardOpen = true;
  });

  test("even when the workspace or view chosen is already the active one", async () => {
    // Neither call reaches a transport here: the point is that leaving happens first.
    void store.activateWorkspace(store.myActiveWorkspaceId).catch(() => {});
    expect(store.dashboardOpen).toBe(false);

    store.dashboardOpen = true;
    store.activeViewId = "ws:panel";
    await store.activateView("ws:panel");
    expect(store.dashboardOpen).toBe(false);
  });

  test("opening it closes an unpinned dock", async () => {
    const { useNotificationStore } = await import("./notifications.js");
    const close = vi.spyOn(useNotificationStore() as AnyApi, "closePanel");
    store.openDashboard();
    expect(close).toHaveBeenCalled();
  });
});
