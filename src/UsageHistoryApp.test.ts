import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageHistoryPoint, UsageHistorySeries } from "../electron/shared/agent-usage.js";
import CustomSelect from "./components/common/CustomSelect.vue";
import UsageHistoryApp from "./UsageHistoryApp.vue";
import { useAppStore } from "./stores/app.js";
import { useNotificationStore } from "./stores/notifications.js";
import { apiKey } from "./types/keys.js";

const listUsageHistorySeries = vi.fn();
const queryUsageHistory = vi.fn();

const series = (over: Partial<UsageHistorySeries>): UsageHistorySeries => ({
  provider: "claude",
  accountKey: "acct-1",
  accountLabel: "me@example.test",
  windowLabel: "7-day",
  scope: "",
  durationMinutes: 10080,
  firstCheckedAt: Date.now() - 3 * 86_400_000,
  lastCheckedAt: Date.now(),
  count: 4,
  ...over,
});

const drawnSeries = () =>
  new Set(wrapper.findAll("path[data-series]").map((path) => path.attributes("data-series"))).size;

const threeSeries = () => [
  series({ windowLabel: "5-hour", durationMinutes: 300 }),
  series({}),
  series({ provider: "codex", accountKey: "c", accountLabel: "codex-acct", windowLabel: "Weekly" }),
];

const NOW = Date.now();
const points: UsageHistoryPoint[] = [
  { t: NOW - 3 * 3_600_000, until: NOW - 2 * 3_600_000, used: 10, resetsAt: NOW + 86_400_000, credits: null },
  { t: NOW - 3_600_000, until: NOW, used: 25, resetsAt: NOW + 86_400_000, credits: null },
];

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}

let wrapper: VueWrapper;
let pinia: ReturnType<typeof createPinia>;

async function mountApp(recordHistory = true) {
  useAppStore().payload = {
    appState: { settings: { agentUsage: { enabled: true, intervalMinutes: 5, recordHistory } } },
  } as never;
  wrapper = mount(UsageHistoryApp, {
    global: {
      plugins: [pinia],
      provide: { [apiKey]: { listUsageHistorySeries, queryUsageHistory } },
    },
  });
  await flushPromises();
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  listUsageHistorySeries.mockReset();
  queryUsageHistory.mockReset();
});

afterEach(() => {
  wrapper?.unmount();
  vi.unstubAllGlobals();
});

describe("UsageHistoryApp", () => {
  it("explains that recording is off when there is no data", async () => {
    listUsageHistorySeries.mockResolvedValue([]);
    await mountApp(false);
    expect(wrapper.text()).toContain("Recording is off");
    expect(queryUsageHistory).not.toHaveBeenCalled();
  });

  it("says no history exists yet when recording is on", async () => {
    listUsageHistorySeries.mockResolvedValue([]);
    await mountApp(true);
    expect(wrapper.text()).toContain("No history yet");
    expect(wrapper.text()).toContain("Recording every 5 min");
  });

  it("lists overviews above every series and queries each member of the default overview", async () => {
    listUsageHistorySeries.mockResolvedValue([
      series({ windowLabel: "5-hour", durationMinutes: 300 }),
      series({}),
      series({ provider: "codex", accountKey: "c", accountLabel: "codex-acct", windowLabel: "Weekly" }),
    ]);
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();

    const { options } = wrapper.findComponent(CustomSelect).props() as { options: Array<{ label: string }> };
    expect(options.map((option) => option.label)).toEqual([
      "All apps — overview",
      "Claude Code · me@example.test — all windows",
      "Claude Code · me@example.test · 7-day",
      "Claude Code · me@example.test · 5-hour",
      "Codex · codex-acct · Weekly",
    ]);

    expect(queryUsageHistory).toHaveBeenCalledTimes(3);
    const queries = queryUsageHistory.mock.calls.map((call) => call[0]);
    expect(queries.map((query) => query.windowLabel).sort()).toEqual(["5-hour", "7-day", "Weekly"]);
    expect(queries.every((query) => query.maxPoints <= 2000 && query.to > query.from)).toBe(true);
    expect(wrapper.find("svg[role='img']").exists()).toBe(true);
    expect(wrapper.text()).toContain("Consumption per day");
  });

  it("shows one chart line, a stats row and a compare card per window in the all-apps overview", async () => {
    listUsageHistorySeries.mockResolvedValue(threeSeries());
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();

    expect(drawnSeries()).toBe(3);
    expect(wrapper.findAll("tr.uh-stats__row")).toHaveLength(3);
    expect(wrapper.findAll("tr.uh-stats__group").map((row) => row.text())).toEqual([
      "Claude Code · me@example.test",
      "Codex · codex-acct",
    ]);
    expect(wrapper.findAll(".uh-compare__item")).toHaveLength(2);
    expect(wrapper.text()).toContain("Each app has its own quota, so values are compared, not added.");
    expect(wrapper.find("tr.uh-stats__row").text()).toContain("25%");
  });

  it("hides a series from the chart and the daily bars with the legend", async () => {
    listUsageHistorySeries.mockResolvedValue(threeSeries());
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();
    const barsPerDay = () => wrapper.findAll(".uh-gdaily__col")[0]!.findAll(".uh-gdaily__bar").length;
    expect(barsPerDay()).toBe(3);

    const toggle = wrapper.findAll("button.uh-multi__toggle")[0]!;
    expect(toggle.attributes("aria-pressed")).toBe("true");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-pressed")).toBe("false");
    expect(drawnSeries()).toBe(2);
    expect(barsPerDay()).toBe(2);
    expect(wrapper.findAll("tr.uh-stats__row")).toHaveLength(3);
  });

  it("shows a failed member query inline and as a toast", async () => {
    listUsageHistorySeries.mockResolvedValue(threeSeries());
    queryUsageHistory.mockRejectedValue(new Error("database is locked"));
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await mountApp();
    expect(wrapper.find("[role='alert']").text()).toContain("database is locked");
    expect(showError).toHaveBeenCalled();
  });

  it("switches from an overview to a single series with its summary tiles", async () => {
    listUsageHistorySeries.mockResolvedValue(threeSeries());
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();
    queryUsageHistory.mockClear();

    const picker = wrapper.findComponent(CustomSelect);
    const options = (picker.props() as { options: Array<{ value: string; label: string }> }).options;
    picker.vm.$emit("update:modelValue", options.find((o) => o.label.endsWith("· Weekly"))!.value);
    await flushPromises();

    expect(queryUsageHistory).toHaveBeenCalledTimes(1);
    expect(queryUsageHistory.mock.calls[0]![0]).toMatchObject({ provider: "codex", windowLabel: "Weekly" });
    expect(wrapper.find("path[data-series]").exists()).toBe(false);
    expect(wrapper.find("tr.uh-stats__row").exists()).toBe(false);
    expect(wrapper.text()).toContain("Avg. used at reset");
    expect(wrapper.text()).toContain("Limit hit");
  });

  it("defaults to the account overview when one provider has several windows", async () => {
    listUsageHistorySeries.mockResolvedValue([series({}), series({ windowLabel: "5-hour", durationMinutes: 300 })]);
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();
    expect(queryUsageHistory).toHaveBeenCalledTimes(2);
    expect(wrapper.find(".uh-compare").exists()).toBe(false);
    expect(wrapper.findAll("tr.uh-stats__row")).toHaveLength(2);
  });

  it("re-queries with the other series and the chosen range", async () => {
    listUsageHistorySeries.mockResolvedValue([series({}), series({ windowLabel: "5-hour", durationMinutes: 300 })]);
    queryUsageHistory.mockResolvedValue(points);
    await mountApp();

    const picker = wrapper.findComponent(CustomSelect);
    const second = (picker.props() as { options: Array<{ value: string; label: string }> }).options.find((option) =>
      option.label.endsWith("· 5-hour"),
    )!.value;
    picker.vm.$emit("update:modelValue", second);
    await flushPromises();
    expect(queryUsageHistory.mock.calls.at(-1)![0]).toMatchObject({ windowLabel: "5-hour" });

    const day = wrapper.findAll("button.uh-head__chip").find((chip) => chip.text() === "24 h")!;
    await day.trigger("click");
    await flushPromises();
    const last = queryUsageHistory.mock.calls.at(-1)![0];
    expect(last.to - last.from).toBeCloseTo(86_400_000, -4);
  });

  it("shows an empty range with a way back to everything", async () => {
    listUsageHistorySeries.mockResolvedValue([series({})]);
    queryUsageHistory.mockResolvedValue([]);
    await mountApp();
    expect(wrapper.text()).toContain("Nothing recorded in this range");
    await wrapper.find(".uh__action").trigger("click");
    await flushPromises();
    expect(wrapper.find(".uh-head__chip.is-active").text()).toBe("All");
  });

  it("shows a failed load inline and as a toast", async () => {
    listUsageHistorySeries.mockResolvedValue([series({})]);
    queryUsageHistory.mockRejectedValue(new Error("database is locked"));
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await mountApp();
    expect(wrapper.find("[role='alert']").text()).toContain("database is locked");
    expect(wrapper.find("[role='alert']").text()).toContain("Try again");
    expect(showError).toHaveBeenCalled();
  });
});
