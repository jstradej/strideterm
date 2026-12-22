import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import AgentUsagePanel from "./AgentUsagePanel.vue";

const { readAgentUsage, addUsageAccountProfile, removeUsageAccountProfile, state } = vi.hoisted(() => ({
  readAgentUsage: vi.fn(),
  addUsageAccountProfile: vi.fn(),
  removeUsageAccountProfile: vi.fn(),
  state: { managementApiEnabled: true, remote: false, usageEnabled: true },
}));
vi.mock("../../stores/app.js", () => ({
  useAppStore: () => ({
    activeSessionId: "session-test",
    payload: { appState: { settings: { agentUsage: { enabled: state.usageEnabled } } } },
    getApi: () => ({
      readAgentUsage,
      isRemote: state.remote,
      ...(state.managementApiEnabled ? { addUsageAccountProfile, removeUsageAccountProfile } : {}),
    }),
  }),
}));
vi.mock("../../stores/notifications.js", () => ({
  useNotificationStore: () => ({ showError: vi.fn() }),
}));

describe("AgentUsagePanel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    readAgentUsage.mockReset();
    addUsageAccountProfile.mockReset();
    removeUsageAccountProfile.mockReset();
    state.managementApiEnabled = true;
    state.remote = false;
    state.usageEnabled = true;
  });
  afterEach(() => vi.useRealTimers());

  it("says checks are off and never reads usage while disabled", async () => {
    state.usageEnabled = false;
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Usage checks are off.");
    expect(wrapper.find(".agent-usage__refresh").exists()).toBe(false);
    expect(readAgentUsage).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("ages the shared check time without polling and keeps the local timestamp on hover", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      { provider: "claude", checkedAt: checkedAt - 60_000, windows: [] },
      { provider: "codex", checkedAt, windows: [] },
      { provider: "gemini", checkedAt: checkedAt + 60_000, windows: [] },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    const label = wrapper.get(".agent-usage__intro p[title]");
    expect(label.text()).toBe("Checked just now");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(label.text()).toBe("Checked 3 min ago");
    expect(label.attributes("title")).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(checkedAt),
    );
    expect(readAgentUsage).toHaveBeenCalledTimes(1);

    readAgentUsage.mockResolvedValue([{ provider: "codex", checkedAt: Date.now(), windows: [] }]);
    await wrapper.get(".agent-usage__refresh").trigger("click");
    await flushPromises();
    expect(label.text()).toBe("Checked just now");
    wrapper.unmount();
  });

  it.each([
    [-1, "just now"],
    [60, "1 hr ago"],
    [1440, "1 day ago"],
    [2880, "2 days ago"],
  ] as const)("formats a check from %i minutes ago", async (minutes, expected) => {
    readAgentUsage.mockResolvedValue([{ provider: "codex", checkedAt: Date.now() - minutes * 60_000, windows: [] }]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.get(".agent-usage__intro").text()).toContain(`Checked ${expected}`);
    wrapper.unmount();
  });

  it("renders per-provider windows with whole percentages and local reset times", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      {
        provider: "claude",
        checkedAt,
        windows: [
          { label: "Session", usedPercent: 0.04, resetsAt: checkedAt + 56 * 60_000 },
          { label: "Monthly", usedPercent: 80 },
          { label: "Weekly", usedPercent: 99.99 },
        ],
      },
      { provider: "gemini", checkedAt: new Date("2026-01-03T03:04:00Z").getTime(), windows: [] },
    ]);

    const wrapper = mount(AgentUsagePanel);
    await flushPromises();

    expect(readAgentUsage).toHaveBeenCalledTimes(1);
    expect(readAgentUsage).toHaveBeenCalledWith("session-test");
    expect(wrapper.text()).toContain("Claude Code");
    expect(wrapper.text()).toContain("Claude and Codex use the default CLI accounts on this computer.");
    expect(wrapper.text()).toContain("<1%");
    expect(wrapper.text()).toContain("80%");
    expect(wrapper.text()).toContain(">99%");
    expect(wrapper.findAll('[role="img"]')).toHaveLength(3);
    expect(wrapper.text()).toContain("Until reset");
    expect(wrapper.text()).not.toContain("Observed");
    wrapper.unmount();
  });

  it("shows provider-specific reasons when usage is unavailable", async () => {
    readAgentUsage.mockResolvedValue([
      { provider: "codex", checkedAt: 1000, windows: [], unavailable: "Sign in to Codex to view usage." },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toBe("Sign in to Codex to view usage.");
    wrapper.unmount();
  });

  it("shows extra accounts as clearly stale history and permits adding and removing tracked folders", async () => {
    const lastSeen = Date.now() - 12 * 60 * 60_000;
    readAgentUsage.mockResolvedValue([
      {
        provider: "claude",
        checkedAt: Date.now(),
        account: { key: "default", label: "Default profile" },
        windows: [{ label: "Session", usedPercent: 10 }],
        otherAccounts: [
          {
            id: "profile-1",
            label: "Work profile",
            status: "last-seen",
            checkedAt: lastSeen,
            windows: [{ label: "Weekly", usedPercent: 60, resetsAt: lastSeen - 1_000 }],
            removable: true,
          },
          {
            id: "profile-separate",
            label: "Default account folder",
            status: "separate-login",
            checkedAt: lastSeen,
            windows: [{ label: "Monthly", usedPercent: 100 }],
            sameAsDefault: true,
          },
          {
            id: "profile-zero",
            label: "Empty usage",
            status: "separate-login",
            checkedAt: lastSeen,
            windows: [{ label: "Today", usedPercent: 0, durationMinutes: 60, resetsAt: Date.now() + 30 * 60_000 }],
          },
          {
            id: "profile-no-quotas",
            label: "No active quota",
            status: "separate-login",
            checkedAt: lastSeen,
            windows: [],
          },
          { id: "listed-1", label: "Listed profile", status: "listed" },
        ],
      },
    ]);
    addUsageAccountProfile.mockResolvedValue(true);
    removeUsageAccountProfile.mockResolvedValue(undefined);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Default profile (default CLI)");
    await wrapper.get(".agent-usage__accounts summary").trigger("click");
    expect(wrapper.get(".agent-usage__accounts summary").text().replace(/\s+/g, " ")).toContain(
      "Other logins and profiles · 5",
    );
    expect(wrapper.text()).toContain("Last seen");
    expect(wrapper.text()).toContain(
      `Last seen ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(lastSeen)}`,
    );
    expect(wrapper.text()).toContain(
      `Separate login · checked ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(lastSeen)}`,
    );
    expect(wrapper.text()).toContain("Monthly: 100% used");
    expect(wrapper.text()).toContain("Same account as default.");
    expect(wrapper.text()).not.toContain("Limit reached");
    const zeroProfile = wrapper.findAll(".agent-usage__account").find((row) => row.text().includes("Empty usage"));
    expect(zeroProfile?.text()).toContain("Today: 0% used");
    expect(zeroProfile?.get('[role="img"]').attributes("aria-label")).toContain("Today: 0% used");
    expect(wrapper.text()).toContain("No active quota windows.");
    expect(wrapper.text()).toContain("Weekly: 60% used");
    expect(wrapper.text()).toContain("Reset");
    expect(wrapper.text()).toContain("Listed account · no quota data available.");
    expect(wrapper.text()).not.toContain("Even pace now");
    await wrapper.get(".agent-usage__add").trigger("click");
    expect(addUsageAccountProfile).toHaveBeenCalledWith("claude");
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    await wrapper.get(".agent-usage__remove").trigger("click");
    expect(removeUsageAccountProfile).toHaveBeenCalledWith("profile-1");
    expect(readAgentUsage).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });

  it("hides account management actions and setup hints when the transport does not support them", async () => {
    state.managementApiEnabled = false;
    state.remote = true;
    readAgentUsage.mockResolvedValue([
      {
        provider: "codex",
        checkedAt: Date.now(),
        windows: [],
        otherAccounts: [{ id: "candidate-a", label: "Codex config", status: "candidate" }],
      },
      { provider: "gemini", checkedAt: Date.now(), windows: [{ label: "Daily", usedPercent: 5 }] },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    await wrapper.get(".agent-usage__accounts summary").trigger("click");
    expect(wrapper.text()).toContain("Detected configuration folder");
    expect(wrapper.text()).toContain("paired desktop's default CLI accounts");
    expect(wrapper.text()).toContain("selected Gemini terminal on the paired desktop");
    expect(wrapper.text()).not.toContain("Check this folder to verify");
    expect(wrapper.find(".agent-usage__add").exists()).toBe(false);
    expect(wrapper.find(".agent-usage__remove").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("CODEX_HOME");
    wrapper.unmount();
  });

  it("does not show an empty profiles disclosure for a read-only single-account provider", async () => {
    state.managementApiEnabled = false;
    readAgentUsage.mockResolvedValue([
      { provider: "codex", checkedAt: Date.now(), windows: [{ label: "Weekly", usedPercent: 35 }] },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.find(".agent-usage__accounts").exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps detected folders unverified until checked and excludes their quota from advice", async () => {
    const checkedAt = Date.now();
    const initial = [
      {
        provider: "claude" as const,
        checkedAt,
        windows: [{ label: "Weekly", usedPercent: 100, resetsAt: checkedAt + 2 * 24 * 60 * 60_000 }],
        otherAccounts: [
          {
            id: "candidate-a",
            label: "Detected Codex home",
            status: "candidate" as const,
            windows: [{ label: "Weekly", usedPercent: 99 }],
          },
        ],
      },
      {
        provider: "codex" as const,
        checkedAt,
        windows: [
          { label: "Weekly", usedPercent: 2, durationMinutes: 7 * 24 * 60, resetsAt: checkedAt + 6 * 24 * 60 * 60_000 },
        ],
      },
    ];
    const verified = [
      {
        ...initial[0],
        otherAccounts: [
          {
            id: "candidate-a",
            label: "Detected Codex home",
            status: "last-seen" as const,
            checkedAt,
            windows: [{ label: "Weekly", usedPercent: 55 }],
          },
        ],
      },
      initial[1],
    ];
    readAgentUsage.mockResolvedValueOnce(initial).mockResolvedValueOnce(verified);
    addUsageAccountProfile.mockResolvedValue(true);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Use Codex for the next task");
    expect(wrapper.text()).toContain("Claude Code Weekly quota is exhausted.");
    expect(wrapper.text()).not.toContain("99% used");
    await wrapper.get(".agent-usage__accounts summary").trigger("click");
    const candidate = wrapper
      .findAll(".agent-usage__account")
      .find((row) => row.text().includes("Detected Codex home"));
    expect(candidate?.text()).toContain("Detected configuration folder");
    expect(candidate?.text()).toContain("Check this folder to verify its account and current usage.");
    expect(candidate?.text()).not.toContain("99% used");
    expect(candidate?.find('[role="img"]').exists()).toBe(false);
    await candidate?.get("button").trigger("click");
    expect(addUsageAccountProfile).toHaveBeenCalledWith("claude", "candidate-a");
    await flushPromises();
    expect(wrapper.text()).toContain("Weekly: 55% used");
    expect(wrapper.text()).toContain("Use Codex for the next task");
    wrapper.unmount();
  });

  it("avoids displaying rounded endpoints and keeps the last usage, marked, after a failed refresh", async () => {
    readAgentUsage
      .mockResolvedValueOnce([
        {
          provider: "codex",
          checkedAt: 1000,
          windows: [
            { label: "Short", usedPercent: 0.001 },
            { label: "Long", usedPercent: 99.999 },
          ],
        },
      ])
      .mockRejectedValueOnce(new Error("connection lost"));
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("<1%");
    expect(wrapper.text()).toContain(">99%");
    await wrapper.get(".agent-usage__refresh").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Could not read provider usage: connection lost");
    expect(wrapper.get(".usage-card__stale").text()).toContain("Showing the last reading");
    expect(wrapper.text()).toContain("Short");
    wrapper.unmount();
  });

  it("refreshes when a displayed quota window resets", async () => {
    readAgentUsage
      .mockResolvedValueOnce([
        {
          provider: "claude",
          checkedAt: Date.now(),
          windows: [{ label: "Session", usedPercent: 100, resetsAt: Date.now() + 1_000 }],
        },
      ])
      .mockResolvedValueOnce([]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1_250);
    await flushPromises();
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  describe("tooltips", () => {
    const DAY = 24 * 60 * 60_000;
    const tooltip = () => document.body.querySelector('[role="tooltip"]');
    const hover = async (target: { trigger(event: string): Promise<void> }) => {
      await target.trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(500);
    };
    afterEach(() => {
      document.body.innerHTML = "";
    });

    async function mountClaude(extra: Record<string, unknown> = {}) {
      const checkedAt = Date.now();
      readAgentUsage.mockResolvedValue([
        {
          provider: "claude",
          checkedAt,
          windows: [
            { label: "Weekly", usedPercent: 40, durationMinutes: 7 * 1440, resetsAt: checkedAt + 4 * DAY },
            { label: "5-hour", usedPercent: 9, durationMinutes: 300, resetsAt: checkedAt + 105 * 60_000 },
          ],
          ...extra,
        },
      ]);
      const wrapper = mount(AgentUsagePanel, { attachTo: document.body });
      await flushPromises();
      return wrapper;
    }

    it("explains an other-window row with its numbers and opens on focus", async () => {
      const wrapper = await mountClaude();
      const row = wrapper.get(".usage-row");
      expect(row.attributes("tabindex")).toBe("0");
      expect(row.find("[title]").exists()).toBe(false);
      await row.trigger("focusin");
      const text = tooltip()!.textContent!;
      expect(text).toContain("Claude Code · 5-hour");
      expect(text).toContain("Used so far 9%");
      expect(text).toContain("Even pace now 65%");
      expect(text).toContain("Room to use");
      expect(text).toContain("Resets");
      expect(text).toContain("in 1h 45m");
      expect(row.attributes("aria-describedby")).toBe(tooltip()!.id);
      expect(text).not.toContain("Click for full usage details");
      wrapper.unmount();
    });

    it("switches the shown window from the switcher and from an other-window row", async () => {
      const wrapper = await mountClaude();
      const label = () => wrapper.get(".usage-stat__l").text();
      const pressed = () => wrapper.get('.usage-switch [aria-pressed="true"]').text();
      expect(label()).toBe("Weekly used");
      expect(pressed()).toContain("Weekly");
      expect(wrapper.findAll(".usage-switch button").map((button) => button.text())).toEqual([
        expect.stringContaining("Weekly"),
        expect.stringContaining("5-hour"),
      ]);

      await wrapper.get(".usage-row").trigger("click");
      expect(label()).toBe("5-hour used");
      expect(pressed()).toContain("5-hour");
      expect(wrapper.get(".usage-row__name").text()).toBe("Weekly");

      await wrapper.get(".usage-row").trigger("keydown", { key: "Enter" });
      expect(label()).toBe("Weekly used");

      await wrapper.findAll(".usage-switch button")[1]!.trigger("click");
      expect(label()).toBe("5-hour used");
      wrapper.unmount();
    });

    it("falls back to the automatic window once the picked one is gone", async () => {
      const wrapper = await mountClaude();
      await wrapper.findAll(".usage-switch button")[1]!.trigger("click");
      expect(wrapper.get(".usage-stat__l").text()).toBe("5-hour used");

      const checkedAt = Date.now();
      readAgentUsage.mockResolvedValue([
        {
          provider: "claude",
          checkedAt,
          windows: [{ label: "Weekly", usedPercent: 41, durationMinutes: 7 * 1440, resetsAt: checkedAt + 4 * DAY }],
        },
      ]);
      await wrapper.get(".agent-usage__refresh").trigger("click");
      await flushPromises();
      expect(wrapper.get(".usage-stat__l").text()).toBe("Weekly used");
      expect(wrapper.find(".usage-switch").exists()).toBe(false);
      wrapper.unmount();
    });

    it("labels a kept reading with its age and why the refresh failed", async () => {
      const wrapper = await mountClaude();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      readAgentUsage.mockResolvedValue([
        { provider: "claude", checkedAt: Date.now(), windows: [], unavailable: "Could not read usage from the CLI." },
      ]);
      await wrapper.get(".agent-usage__refresh").trigger("click");
      await flushPromises();
      const notice = wrapper.get(".usage-card__stale").text();
      expect(notice).toContain("Showing the last reading, from 1h ago");
      expect(notice).toContain("Could not read usage from the CLI.");
      expect(wrapper.get(".usage-stat__l").text()).toBe("Weekly used");
      wrapper.unmount();
    });

    it("explains the status pill and how pace is computed", async () => {
      const wrapper = await mountClaude();
      const pill = wrapper.get(".usage-card__pill");
      expect(pill.attributes("tabindex")).toBe("0");
      await pill.trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(400);
      expect(tooltip()).toBeNull();
      await vi.advanceTimersByTimeAsync(100);
      const text = tooltip()!.textContent!;
      expect(text).toContain("Use more Claude");
      expect(text).toContain("there is room to spend more");
      expect(text).toContain("average use since the window began");
      wrapper.unmount();
    });

    it("explains the stat blocks", async () => {
      const wrapper = await mountClaude();
      const stats = wrapper.findAll(".usage-stat");
      await hover(stats[0]!);
      expect(tooltip()!.textContent).toContain("share of this window's quota used so far");
      await stats[0]!.trigger("mouseleave");
      vi.advanceTimersByTime(150);
      await nextTick();
      await stats[2]!.trigger("focusin");
      expect(tooltip()!.textContent).toContain("Usage drops back to 0% then.");
      wrapper.unmount();
    });

    it("explains the chart lines", async () => {
      const wrapper = await mountClaude();
      await hover(wrapper.get(".usage-card__chart"));
      const text = tooltip()!.textContent!;
      expect(text).toContain("How to read the chart");
      expect(text).toContain("straight line from the window start");
      expect(text).toContain("Projected use until the reset");
      expect(text).toContain("Even pace");
      expect(text).not.toContain("reset credit expires");
      wrapper.unmount();
    });

    it("lists the credit marker in the chart tooltip when a credit expires within the window", async () => {
      const wrapper = await mountClaude({ resetCredits: { available: 1, expiresAt: [Date.now() + 2 * DAY] } });
      await hover(wrapper.get(".usage-card__chart"));
      expect(tooltip()!.textContent).toContain("A reset credit expires at this point.");
      wrapper.unmount();
    });

    it("explains why the next task is routed to the other provider", async () => {
      const checkedAt = Date.now();
      readAgentUsage.mockResolvedValue([
        {
          provider: "claude",
          checkedAt,
          windows: [{ label: "Weekly", usedPercent: 100, resetsAt: checkedAt + 2 * DAY }],
        },
        {
          provider: "codex",
          checkedAt,
          windows: [{ label: "Weekly", usedPercent: 5, durationMinutes: 7 * 1440, resetsAt: checkedAt + 3.5 * DAY }],
        },
      ]);
      const wrapper = mount(AgentUsagePanel, { attachTo: document.body });
      await flushPromises();
      await hover(wrapper.get(".agent-usage__next-task .usage-tip"));
      const text = tooltip()!.textContent!;
      expect(text).toContain("Why Codex?");
      expect(text).toContain("Claude Code has used up its Weekly quota");
      wrapper.unmount();
    });

    it("explains reset credits and the before-reset badge", async () => {
      const wrapper = await mountClaude({
        provider: "codex",
        windows: [{ label: "Weekly", usedPercent: 95, durationMinutes: 7 * 1440, resetsAt: Date.now() + 3 * DAY }],
        resetCredits: { available: 1, expiresAt: [Date.now() + DAY] },
      });
      await hover(wrapper.get(".usage-resets__head"));
      expect(tooltip()!.textContent).toContain("clears this account's used quota once");
      await wrapper.get(".usage-resets__head").trigger("mouseleave");
      vi.advanceTimersByTime(150);
      await nextTick();
      await wrapper.get(".usage-resets__badge").trigger("focusin");
      expect(tooltip()!.textContent).toContain("expires earlier than this window resets");
      wrapper.unmount();
    });
  });

  it("announces exactly exhausted quota accessibly", async () => {
    readAgentUsage.mockResolvedValue([
      { provider: "codex", checkedAt: 1000, windows: [{ label: "Weekly", usedPercent: 100 }] },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Exhausted");
    expect(wrapper.get('[role="img"]').attributes("aria-label")).toContain("Limit reached — 100% used");
    expect(wrapper.get(".usage-card__pill").attributes("style")).toContain("--danger");
    wrapper.unmount();
  });

  it("front-loads a scoped pace recommendation and marks projected use on the bullet chart", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      {
        provider: "codex",
        checkedAt,
        windows: [
          {
            label: "Weekly",
            scope: "Codex pool",
            usedPercent: 80,
            durationMinutes: 2 * 24 * 60,
            resetsAt: checkedAt + 24 * 60 * 60_000,
          },
        ],
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Codex pool · Weekly");
    expect(wrapper.text()).toContain("Slow down");
    expect(wrapper.get(".usage-card__pill").attributes("title")).toBeUndefined();
    expect(wrapper.text()).toContain("would run out");
    expect(wrapper.text()).toMatch(/At your pace \(.*\/hour\)/);
    expect(wrapper.text()).toContain("To last, keep to");
    expect(wrapper.text()).toContain("Pace estimates use the average since each window began.");
    expect(wrapper.text()).toMatch(/1d 0hUntil reset/);
    expect(wrapper.get('[role="img"]').attributes("aria-label")).toContain("Even pace now 50%");
    expect(wrapper.find(".usage-chart").exists()).toBe(true);
    expect(wrapper.text()).toContain("limit ~");
    expect(wrapper.text()).toContain("projected");
    wrapper.unmount();
  });

  it("does not invent a Gemini forecast", async () => {
    readAgentUsage.mockResolvedValue([
      {
        provider: "gemini",
        checkedAt: Date.now(),
        windows: [{ label: "Daily", usedPercent: 35, resetsAt: Date.now() + 3_600_000 }],
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Rounded usage from the selected local Gemini terminal.");
    expect(wrapper.text()).not.toContain("No active usage window is available.");
    expect(wrapper.text()).not.toContain("Forecast");
    expect(wrapper.find(".usage-meter__tick").exists()).toBe(false);
    expect(wrapper.find(".usage-chart").exists()).toBe(false);
    expect(wrapper.text()).toContain("≈35%");
    expect(wrapper.text()).toContain("Observed");
    expect(wrapper.get('[role="img"]').attributes("aria-label")).toContain("Even pace unavailable");
    wrapper.unmount();
  });

  it("routes the next task to an underused provider when the other unscoped quota is exhausted", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      {
        provider: "claude",
        checkedAt,
        windows: [{ label: "Weekly", usedPercent: 100, resetsAt: checkedAt + 2 * 24 * 60 * 60_000 }],
      },
      {
        provider: "codex",
        checkedAt,
        windows: [
          {
            label: "Weekly",
            usedPercent: 2,
            durationMinutes: 7 * 24 * 60,
            resetsAt: checkedAt + 6 * 24 * 60 * 60_000,
          },
        ],
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.get(".agent-usage__next-task").text()).toContain("Use Codex for the next task");
    expect(wrapper.get(".agent-usage__next-task").text()).toContain("Claude Code Weekly quota is exhausted.");
    wrapper.unmount();
  });

  it("shows the remaining quota directly when a weekly window is less than an hour from reset", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      {
        provider: "claude",
        checkedAt,
        windows: [
          {
            label: "Weekly",
            usedPercent: 65,
            durationMinutes: 7 * 24 * 60,
            resetsAt: checkedAt + 30 * 60_000,
          },
        ],
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.text()).toContain("Available until reset: 35% of quota.");
    expect(wrapper.text()).not.toContain("% of quota per day");
    wrapper.unmount();
  });

  it("shows Codex reset credits with advice and without any way to redeem them", async () => {
    const checkedAt = Date.now();
    const day = 24 * 60 * 60_000;
    readAgentUsage.mockResolvedValue([
      {
        provider: "codex",
        checkedAt,
        windows: [{ label: "Weekly", usedPercent: 42, durationMinutes: 7 * 24 * 60, resetsAt: checkedAt + 5.5 * day }],
        resetCredits: { available: 4, expiresAt: [checkedAt + 3.5 * day, checkedAt + 4.6 * day, checkedAt + 14 * day] },
      },
      {
        provider: "claude",
        checkedAt,
        windows: [{ label: "Weekly", usedPercent: 10, durationMinutes: 7 * 24 * 60, resetsAt: checkedAt + 5 * day }],
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    const credits = wrapper.findAll(".usage-resets");
    expect(credits).toHaveLength(1);
    expect(credits[0]?.text()).toContain("4 resets available");
    expect(credits[0]?.findAll(".usage-resets__token")).toHaveLength(4);
    expect(credits[0]?.findAll(".usage-resets__token--soon")).toHaveLength(2);
    expect(credits[0]?.text()).toContain("a reset is worth it then");
    expect(credits[0]?.text()).toContain("2 expire before this window resets");
    expect(credits[0]?.find("button").exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows no reset block without available credits", async () => {
    const checkedAt = Date.now();
    readAgentUsage.mockResolvedValue([
      {
        provider: "codex",
        checkedAt,
        windows: [{ label: "Weekly", usedPercent: 42, durationMinutes: 7 * 24 * 60, resetsAt: checkedAt + 86_400_000 }],
        resetCredits: { available: 0, expiresAt: [] },
      },
    ]);
    const wrapper = mount(AgentUsagePanel);
    await flushPromises();
    expect(wrapper.find(".usage-resets").exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows spinners only while a read is in flight", async () => {
    let resolveRead!: (_value: []) => void;
    readAgentUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const wrapper = mount(AgentUsagePanel);
    await nextTick();
    expect(wrapper.get(".agent-usage__empty").text()).toContain("Checking provider usage…");
    expect(wrapper.findAll(".spinner").length).toBe(2);
    expect(wrapper.get(".agent-usage__refresh").attributes("disabled")).toBeDefined();
    resolveRead([]);
    await flushPromises();
    expect(wrapper.find(".spinner").exists()).toBe(false);
    wrapper.unmount();
  });

  it("refreshes every five minutes while mounted and does not overlap an in-flight read", async () => {
    let resolveRead!: (_value: []) => void;
    readAgentUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const wrapper = mount(AgentUsagePanel);
    expect(readAgentUsage).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(readAgentUsage).toHaveBeenCalledTimes(1);
    resolveRead([]);
    await flushPromises();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    // The read triggered on resume is pending; further interval ticks cannot overlap it.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(readAgentUsage).toHaveBeenCalledTimes(2);
  });
});
