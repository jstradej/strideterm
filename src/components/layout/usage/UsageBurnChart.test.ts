import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import UsageBurnChart from "./UsageBurnChart.vue";
import { assessUsagePace } from "../../../lib/usage-pace.js";
import type { UsageWindow } from "../../../../electron/shared/agent-usage.js";

const DAY = 24 * 60 * 60_000;
const now = Date.now();
const window: UsageWindow = {
  label: "Weekly",
  usedPercent: 30,
  durationMinutes: 7 * 1440,
  resetsAt: now + 5 * DAY,
  samples: [
    { t: now - 1.5 * DAY, used: 5 },
    { t: now - 0.5 * DAY, used: 20 },
  ],
};

const mountChart = (resetCredits?: { available: number; expiresAt: number[] }) =>
  mount(UsageBurnChart, {
    props: { window, pace: assessUsagePace(window, now), tone: "good", label: "chart", resetCredits },
  });

describe("UsageBurnChart", () => {
  afterEach(() => vi.restoreAllMocks());

  function stubAxisLabels(boxes: Record<string, [left: number, right: number]>): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const entry = Object.entries(boxes).find(([name]) => this.classList.contains(name));
      const [left, right] = entry?.[1] ?? [0, 0];
      return { left, right, width: right - left, top: 0, bottom: 12, height: 12, x: left, y: 0 } as DOMRect;
    });
  }

  it("hides the now label where it would run into the reset label", async () => {
    stubAxisLabels({
      "usage-chart__axis-start": [0, 50],
      "usage-chart__axis-now": [300, 320],
      "usage-chart__axis-end": [310, 400],
    });
    const wrapper = mountChart();
    await nextTick();
    expect(wrapper.get(".usage-chart__axis-now").attributes("style")).toContain("visibility: hidden");
  });

  it("shows the now label with room on both sides", async () => {
    stubAxisLabels({
      "usage-chart__axis-start": [0, 50],
      "usage-chart__axis-now": [120, 140],
      "usage-chart__axis-end": [310, 400],
    });
    const wrapper = mountChart();
    await nextTick();
    expect(wrapper.get(".usage-chart__axis-now").attributes("style")).not.toContain("visibility");
  });

  it("draws the used line through the recorded readings", () => {
    const points = mountChart().get(".usage-chart__used").attributes("points")!.split(" ");
    expect(points).toHaveLength(4);
    expect(points[0]).toBe("0,100");
  });

  it("marks reset credits that expire before the window resets", () => {
    const wrapper = mountChart({ available: 2, expiresAt: [now + 2 * DAY, now + 9 * DAY] });
    const badges = wrapper.findAll(".usage-chart__credit-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0]!.attributes("title")).toMatch(/^Reset credit expires /);
    expect(wrapper.findAll(".usage-chart__credit-line")).toHaveLength(1);
    expect(mountChart().find(".usage-chart__credit-badge").exists()).toBe(false);
  });
});
