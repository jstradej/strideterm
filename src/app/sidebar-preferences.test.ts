import { beforeEach, describe, expect, it, vi } from "vitest";

describe("sidebar preferences", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("loads valid boolean choices and defaults invalid or missing values", async () => {
    localStorage.setItem(
      "strideterm:sidebarPreferences",
      JSON.stringify({ runningAgents: false, inSplit: "no", unknown: false }),
    );
    const { sidebarPreferences } = await import("./sidebar-preferences.js");

    expect(sidebarPreferences).toMatchObject({
      runningAgents: false,
      devServers: true,
      inSplit: true,
      workspaceShortcuts: true,
      jiraInbox: true,
      availablePlugins: true,
    });
  });

  it("persists changes and restores the default choices", async () => {
    const preferences = await import("./sidebar-preferences.js");
    preferences.saveSidebarPreferences({ runningAgents: false });
    expect(JSON.parse(localStorage.getItem("strideterm:sidebarPreferences") || "{}").runningAgents).toBe(false);

    preferences.saveSidebarPreferences(preferences.DEFAULT_SIDEBAR_PREFERENCES);
    expect(preferences.sidebarPreferences.runningAgents).toBe(true);
    expect(JSON.parse(localStorage.getItem("strideterm:sidebarPreferences") || "{}").runningAgents).toBe(true);
  });

  it("keeps the previous in-memory choice when persistence fails", async () => {
    const { saveSidebarPreferences, sidebarPreferences } = await import("./sidebar-preferences.js");
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });

    expect(() => saveSidebarPreferences({ runningAgents: false })).toThrow("storage unavailable");
    expect(sidebarPreferences.runningAgents).toBe(true);
    setItem.mockRestore();
  });
});
