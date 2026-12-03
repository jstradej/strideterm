import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, reactive } from "vue";
import { flushPromises, mount } from "@vue/test-utils";

const { readAgentUsage, state } = vi.hoisted(() => ({
  readAgentUsage: vi.fn(),
  state: { activeSessionId: "session-a" },
}));
const reactiveState = reactive(state);
vi.mock("../stores/app.js", () => ({
  useAppStore: () => Object.assign(reactiveState, { getApi: () => ({ readAgentUsage }) }),
}));

import { useAgentUsage } from "./useAgentUsage.js";

const Consumer = defineComponent({
  setup() {
    const usage = useAgentUsage();
    return () => h("output", String(usage.entries.value.length));
  },
});

describe("useAgentUsage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    readAgentUsage.mockReset();
    reactiveState.activeSessionId = "session-a";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });
  afterEach(() => vi.useRealTimers());

  it("shares an initial request across mounted consumers and retries on manual refresh", async () => {
    readAgentUsage
      .mockImplementationOnce(() => {
        throw new Error("Desktop bridge disconnected");
      })
      .mockResolvedValueOnce([]);
    const first = mount(Consumer);
    const second = mount(Consumer);
    await flushPromises();
    expect(readAgentUsage).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    first.unmount();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(readAgentUsage).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    second.unmount();

    readAgentUsage.mockResolvedValue([]);
    const retry = mount(
      defineComponent({
        setup() {
          const usage = useAgentUsage();
          return () => h("button", { onClick: () => void usage.refresh() }, "Refresh");
        },
      }),
    );
    await flushPromises();
    await retry.get("button").trigger("click");
    await flushPromises();
    expect(readAgentUsage).toHaveBeenCalledTimes(4);
    expect(readAgentUsage).toHaveBeenLastCalledWith("session-a", true);
    retry.unmount();
  });

  it("discards a previous session result and refreshes for the selected session", async () => {
    let resolveOld!: (value: []) => void;
    readAgentUsage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce([]);
    const wrapper = mount(Consumer);
    reactiveState.activeSessionId = "session-b";
    await flushPromises();
    expect(readAgentUsage).toHaveBeenNthCalledWith(2, "session-b");
    resolveOld([]);
    await flushPromises();
    wrapper.unmount();
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
  });

  it("removes session-bound Gemini usage immediately when the selected session changes", async () => {
    readAgentUsage.mockResolvedValueOnce([
      { provider: "gemini", checkedAt: 1, windows: [{ label: "Daily", usedPercent: 10 }] },
    ]);
    readAgentUsage.mockImplementationOnce(() => new Promise(() => {}));
    const wrapper = mount(Consumer);
    await flushPromises();
    expect(wrapper.text()).toBe("1");
    reactiveState.activeSessionId = "session-b";
    await nextTick();
    expect(wrapper.text()).toBe("0");
    expect(readAgentUsage).toHaveBeenLastCalledWith("session-b");
    wrapper.unmount();
  });

  it("filters windows that reset while a usage request was in flight", async () => {
    let resolveRead!: (
      value: [
        { provider: "claude"; checkedAt: number; windows: { label: string; usedPercent: number; resetsAt: number }[] },
      ],
    ) => void;
    readAgentUsage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const WindowConsumer = defineComponent({
      setup() {
        const usage = useAgentUsage();
        return () => h("output", String(usage.entries.value.reduce((total, entry) => total + entry.windows.length, 0)));
      },
    });
    const wrapper = mount(WindowConsumer);
    const startedAt = Date.now();
    await vi.advanceTimersByTimeAsync(1_500);
    resolveRead([
      {
        provider: "claude",
        checkedAt: startedAt,
        windows: [
          { label: "Already reset", usedPercent: 100, resetsAt: startedAt + 1_000 },
          { label: "Still active", usedPercent: 20, resetsAt: startedAt + 11_000 },
        ],
      },
    ]);
    await flushPromises();
    expect(wrapper.text()).toBe("1");
    await vi.advanceTimersByTimeAsync(9_501);
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("cleans up the polling timer after the final consumer unmounts", async () => {
    readAgentUsage.mockResolvedValue([]);
    const wrapper = mount(Consumer);
    await flushPromises();
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(readAgentUsage).toHaveBeenCalledTimes(1);
  });

  it("rechecks separate logins at reset and retains historical readings", async () => {
    const reset = Date.now() + 60_000;
    const quota = [{ label: "Weekly", usedPercent: 95, resetsAt: reset }];
    const entry = {
      provider: "claude",
      checkedAt: Date.now(),
      windows: [],
      otherAccounts: [
        { id: "profile", label: "Work", status: "separate-login", windows: quota },
        { id: "former", label: "Former", status: "last-seen", windows: quota },
      ],
    };
    readAgentUsage.mockResolvedValue([entry]);
    const wrapper = mount(
      defineComponent({
        setup() {
          const usage = useAgentUsage();
          return () =>
            h("output", usage.entries.value[0]?.otherAccounts?.map((account) => account.windows?.length).join("/"));
        },
      }),
    );
    try {
      await flushPromises();
      expect(wrapper.text()).toBe("1/1");
      await vi.advanceTimersByTimeAsync(60_002);
      expect(readAgentUsage).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).toBe("0/1");
    } finally {
      wrapper.unmount();
    }
  });

  it("requests new account data after an older refresh completes", async () => {
    let finish!: () => void;
    readAgentUsage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve([]);
          }),
      )
      .mockResolvedValueOnce([{ provider: "codex", windows: [], checkedAt: Date.now() }]);
    const wrapper = mount(
      defineComponent({
        setup() {
          const usage = useAgentUsage();
          return () =>
            h("button", { onClick: () => void usage.refreshAfterAccountChange() }, String(usage.entries.value.length));
        },
      }),
    );
    try {
      await wrapper.get("button").trigger("click");
      expect(readAgentUsage).toHaveBeenCalledTimes(1);
      finish();
      await flushPromises();
      expect(readAgentUsage).toHaveBeenNthCalledWith(2, "session-a", true);
      expect(wrapper.text()).toBe("1");
    } finally {
      wrapper.unmount();
    }
  });

  describe("a failed refresh", () => {
    const HOUR = 60 * 60_000;
    let shown: ReturnType<typeof useAgentUsage>["entries"];
    const Probe = defineComponent({
      setup() {
        const usage = useAgentUsage();
        shown = usage.entries;
        return () => h("button", { onClick: () => void usage.refresh() }, "Refresh");
      },
    });
    const good = (checkedAt: number) => [
      {
        provider: "claude",
        checkedAt,
        windows: [{ label: "5-hour", usedPercent: 19, durationMinutes: 300, resetsAt: checkedAt + 3 * HOUR }],
      },
      { provider: "codex", checkedAt, windows: [], unavailable: "Codex is not signed in." },
    ];

    it("keeps the last reading of a provider whose CLI read failed, with the reason", async () => {
      const firstAt = Date.now();
      readAgentUsage.mockResolvedValueOnce(good(firstAt));
      const wrapper = mount(Probe);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(HOUR);
      readAgentUsage.mockResolvedValueOnce([
        { provider: "claude", checkedAt: Date.now(), windows: [], unavailable: "Could not read usage from the CLI." },
        { provider: "codex", checkedAt: Date.now(), windows: [], unavailable: "Codex is not signed in." },
      ]);
      await wrapper.get("button").trigger("click");
      await flushPromises();
      const claude = shown.value.find((entry) => entry.provider === "claude")!;
      expect(claude).toMatchObject({ checkedAt: firstAt, refreshError: "Could not read usage from the CLI." });
      expect(claude.windows).toHaveLength(1);
      expect(claude.unavailable).toBeUndefined();
      expect(shown.value.find((entry) => entry.provider === "codex")).toMatchObject({
        unavailable: "Codex is not signed in.",
      });
      expect(shown.value.find((entry) => entry.provider === "codex")?.refreshError).toBeUndefined();

      readAgentUsage.mockResolvedValueOnce(good(Date.now()));
      await wrapper.get("button").trigger("click");
      await flushPromises();
      expect(shown.value.find((entry) => entry.provider === "claude")?.refreshError).toBeUndefined();
      wrapper.unmount();
    });

    it("keeps the last readings when the whole request fails", async () => {
      const firstAt = Date.now();
      readAgentUsage.mockResolvedValueOnce(good(firstAt));
      const wrapper = mount(Probe);
      await flushPromises();
      readAgentUsage.mockRejectedValueOnce(new Error("Desktop bridge disconnected"));
      await wrapper.get("button").trigger("click");
      await flushPromises();
      expect(shown.value).toHaveLength(1);
      expect(shown.value[0]).toMatchObject({
        provider: "claude",
        checkedAt: firstAt,
        refreshError: "Could not read provider usage: Desktop bridge disconnected",
      });
      wrapper.unmount();
    });

    it("stops showing a kept reading once its windows have reset", async () => {
      readAgentUsage.mockResolvedValueOnce(good(Date.now()));
      const wrapper = mount(Probe);
      await flushPromises();
      readAgentUsage.mockResolvedValue([
        { provider: "claude", checkedAt: Date.now(), windows: [], unavailable: "Could not read usage from the CLI." },
      ]);
      await wrapper.get("button").trigger("click");
      await flushPromises();
      expect(shown.value[0]?.refreshError).toBeDefined();
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      await wrapper.get("button").trigger("click");
      await flushPromises();
      expect(shown.value[0]).toMatchObject({ windows: [], unavailable: "Could not read usage from the CLI." });
      expect(shown.value[0]?.refreshError).toBeUndefined();
      wrapper.unmount();
    });
  });

  describe("usage settings", () => {
    const setSettings = (agentUsage?: Record<string, unknown>) => {
      (reactiveState as Record<string, unknown>).payload = { appState: { settings: { agentUsage } } };
    };
    afterEach(() => {
      (reactiveState as Record<string, unknown>).payload = undefined;
    });

    it("polls at the configured interval and re-arms when it changes", async () => {
      setSettings({ enabled: true, intervalMinutes: 10, recordHistory: false });
      readAgentUsage.mockResolvedValue([]);
      const wrapper = mount(Consumer);
      await flushPromises();
      expect(readAgentUsage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(readAgentUsage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readAgentUsage).toHaveBeenCalledTimes(2);

      setSettings({ enabled: true, intervalMinutes: 1, recordHistory: false });
      await nextTick();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readAgentUsage).toHaveBeenCalledTimes(3);
      wrapper.unmount();
    });

    it("keeps its timer when a state broadcast carries the same settings", async () => {
      setSettings({ enabled: true, intervalMinutes: 5, recordHistory: false });
      readAgentUsage.mockResolvedValue([]);
      const wrapper = mount(Consumer);
      await flushPromises();
      for (let minute = 0; minute < 5; minute++) {
        await vi.advanceTimersByTimeAsync(60_000);
        setSettings({ enabled: true, intervalMinutes: 5, recordHistory: false });
        await nextTick();
      }
      expect(readAgentUsage).toHaveBeenCalledTimes(2);
      wrapper.unmount();
    });

    it("does not poll while disabled, clears its entries, and resumes when enabled again", async () => {
      setSettings({ enabled: true, intervalMinutes: 1, recordHistory: false });
      readAgentUsage.mockResolvedValue([{ provider: "codex", windows: [], checkedAt: Date.now() }]);
      const wrapper = mount(Consumer);
      await flushPromises();
      expect(wrapper.text()).toBe("1");

      setSettings({ enabled: false, intervalMinutes: 1, recordHistory: false });
      await flushPromises();
      expect(wrapper.text()).toBe("0");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(readAgentUsage).toHaveBeenCalledTimes(1);

      setSettings({ enabled: true, intervalMinutes: 1, recordHistory: false });
      await flushPromises();
      expect(readAgentUsage).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).toBe("1");
      wrapper.unmount();
    });

    it("never reads usage when it is disabled from the start", async () => {
      setSettings({ enabled: false, intervalMinutes: 5, recordHistory: false });
      const wrapper = mount(Consumer);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(readAgentUsage).not.toHaveBeenCalled();
      wrapper.unmount();
    });
  });
});
