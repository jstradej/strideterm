import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import UsageLimitBanner from "./UsageLimitBanner.vue";
import { useAppStore } from "../../stores/app.js";
import type { UsageLimitWarning } from "../../../electron/shared/usage-limit-warning.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

const warning: UsageLimitWarning = {
  id: "w1",
  profileId: "default",
  provider: "claude",
  level: "near",
  windowLabel: "Weekly",
  usedPercent: 91,
  resetsAt: Date.now() + 3_600_000,
  since: "2026-11-20T10:00:00.000Z",
  sessions: [{ sessionId: "ws:agent", workspaceId: "ws" }],
  managedSessions: 1,
  alternatives: [],
};

function arrange(active: UsageLimitWarning[]) {
  const app = useAppStore();
  app.payload = { appState: { activeProfileId: "default" }, usageWarnings: { active } } as unknown as StatePayload;
  vi.spyOn(app, "getApi").mockReturnValue({ startAgentHandoff: vi.fn() } as never);
  return app;
}

beforeEach(() => {
  setActivePinia(createPinia());
  window.localStorage.clear();
});

describe("UsageLimitBanner", () => {
  it("says which limit, when it resets and how many agents, and opens the handoff", async () => {
    const app = arrange([warning]);
    const openDialog = vi.spyOn(app, "openDialog").mockImplementation(() => {});
    const wrapper = mount(UsageLimitBanner);
    expect(wrapper.text()).toContain("Claude Weekly limit 91% used");
    expect(wrapper.text()).toContain("Resets ");
    expect(wrapper.text()).toContain("2 agents on this sign-in");
    await wrapper.get(".usage-limit-banner__action").trigger("click");
    expect(openDialog).toHaveBeenCalledWith(
      "AgentHandoffDialog",
      expect.objectContaining({ sourceSessionIds: ["ws:agent"], warningId: "w1" }),
    );
  });

  it("offers no handoff when only task and automation tabs are affected", () => {
    arrange([{ ...warning, sessions: [] }]);
    const wrapper = mount(UsageLimitBanner);
    expect(wrapper.find(".usage-limit-banner__action").exists()).toBe(false);
    expect(wrapper.text()).toContain("wait for the reset by themselves");
  });

  it("remembers a dismissal by warning id, so used-up shows again", async () => {
    arrange([warning]);
    const first = mount(UsageLimitBanner);
    await first.get(".usage-limit-banner__close").trigger("click");
    expect(first.find(".usage-limit-banner").exists()).toBe(false);
    first.unmount();

    setActivePinia(createPinia());
    arrange([warning, { ...warning, id: "w2", level: "exhausted", usedPercent: 100 }]);
    const second = mount(UsageLimitBanner);
    expect(second.findAll(".usage-limit-banner")).toHaveLength(1);
    expect(second.text()).toContain("Claude Weekly limit used up");
  });
});
