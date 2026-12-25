import { beforeEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { useAppStore } from "./app.js";
import { needsNotificationAttention, useNotificationStore } from "./notifications.js";
import { useUsageWarningsStore } from "./usage-warnings.js";
import type { UsageLimitWarning } from "../../electron/shared/usage-limit-warning.js";
import type { StatePayload } from "../../electron/shared/types/state.js";

const warning: UsageLimitWarning = {
  id: "w1",
  profileId: "default",
  provider: "claude",
  level: "near",
  windowLabel: "5-hour",
  usedPercent: 92,
  since: "2026-11-20T10:00:00.000Z",
  sessions: [{ sessionId: "ws:agent", workspaceId: "ws" }],
  managedSessions: 0,
  alternatives: [],
};

function payload(active: UsageLimitWarning[]): StatePayload {
  return {
    meta: {},
    appState: { activeProfileId: "default", workspaces: [{ id: "ws", name: "Web", panels: [] }], settings: {} },
    usageWarnings: { active },
  } as unknown as StatePayload;
}

const entries = () => useNotificationStore().sessions.filter((session) => session.category === "usage-limit");

beforeEach(() => {
  setActivePinia(createPinia());
  window.localStorage.clear();
});

describe("usage-limit warnings", () => {
  it("raises one actionable entry per warning and resolves it when the warning goes away", async () => {
    const app = useAppStore();
    useUsageWarningsStore().start();
    app.payload = payload([warning]);
    await nextTick();
    app.payload = payload([{ ...warning, usedPercent: 94 }]);
    await nextTick();
    expect(entries()).toHaveLength(1);
    expect(entries()[0]!.events[0]!.title).toBe("Claude 5-hour limit 92% used");
    expect(needsNotificationAttention(entries()[0]!)).toBe(true);
    expect(useNotificationStore().latestToast).toBeNull();

    app.payload = payload([]);
    await nextTick();
    expect(entries()[0]!.state).toBe("resolved");

    app.payload = payload([warning]);
    await nextTick();
    expect(entries()[0]!.state).toBe("waiting");
  });

  it("raises used-up as a new entry and keeps an acknowledged one closed", async () => {
    const app = useAppStore();
    useUsageWarningsStore().start();
    app.payload = payload([warning]);
    await nextTick();
    useNotificationStore().setState(entries()[0]!.id, "resolved");
    app.payload = payload([warning, { ...warning, id: "w2", level: "exhausted", usedPercent: 100 }]);
    await nextTick();
    expect(entries().map((entry) => [entry.meta?.warningId, entry.state])).toEqual([
      ["w2", "waiting"],
      ["w1", "resolved"],
    ]);
    expect(entries()[0]!.events[0]!.title).toBe("Claude 5-hour limit used up");
  });

  it("shows nothing for another profile and names a model scope", async () => {
    const app = useAppStore();
    const store = useUsageWarningsStore();
    store.start();
    app.payload = payload([
      { ...warning, id: "other", profileId: "work" },
      { ...warning, id: "scoped", windowLabel: "5-hour (Spark)", scope: "Spark" },
    ]);
    await nextTick();
    expect(store.active.map((item) => item.id)).toEqual(["scoped"]);
    expect(entries().map((entry) => entry.events[0]!.title)).toEqual(["Claude 5-hour limit for Spark 92% used"]);
  });
});
