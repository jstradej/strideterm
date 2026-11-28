import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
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
