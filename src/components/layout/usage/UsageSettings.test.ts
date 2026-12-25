import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import UsageSettings from "./UsageSettings.vue";
import CustomSelect from "../../common/CustomSelect.vue";
import { setWindowBackend } from "../../../window-backend.js";

const { updateAgentUsageSettings, showError, state } = vi.hoisted(() => ({
  updateAgentUsageSettings: vi.fn(),
  showError: vi.fn(),
  state: { remote: false, agentUsage: undefined as Record<string, unknown> | undefined },
}));
vi.mock("../../../stores/app.js", () => ({
  useAppStore: () => ({
    payload: { appState: { settings: { agentUsage: state.agentUsage } } },
    getApi: () => ({ isRemote: state.remote, updateAgentUsageSettings }),
  }),
}));
vi.mock("../../../stores/notifications.js", () => ({
  useNotificationStore: () => ({ showError }),
}));

const mountSettings = () => mount(UsageSettings, { props: { usageStatusBarVisible: true } });

describe("UsageSettings", () => {
  beforeEach(() => {
    updateAgentUsageSettings.mockReset().mockResolvedValue({});
    showError.mockReset();
    state.remote = false;
    state.agentUsage = undefined;
    setWindowBackend({ kind: "local" });
  });

  it("shows the defaults and writes each change through the transport", async () => {
    const wrapper = mountSettings();
    expect((wrapper.get(".usage-settings__enabled").element as HTMLInputElement).checked).toBe(true);
    expect(wrapper.get(".usage-settings__interval").text()).toBe("5 min");
    expect((wrapper.get(".usage-settings__record").element as HTMLInputElement).checked).toBe(false);
    const { options } = wrapper.getComponent(CustomSelect).props() as { options: Array<{ label: string }> };
    expect(options.map((option) => option.label)).toEqual([
      "1 min",
      "2 min",
      "5 min",
      "10 min",
      "15 min",
      "30 min",
      "1 hour",
    ]);

    wrapper.getComponent(CustomSelect).vm.$emit("update:modelValue", 15);
    await flushPromises();
    await wrapper.get(".usage-settings__record").setValue(true);
    await wrapper.get(".usage-settings__enabled").setValue(false);
    expect(updateAgentUsageSettings.mock.calls).toEqual([
      [{ intervalMinutes: 15 }],
      [{ recordHistory: true }],
      [{ enabled: false }],
    ]);
    wrapper.unmount();
  });

  it("starts collapsed behind a summary and remembers when it is opened", async () => {
    window.localStorage.removeItem("strideterm.usageSettingsOpen");
    state.agentUsage = { enabled: true, intervalMinutes: 2, recordHistory: true };
    const wrapper = mountSettings();
    const toggle = wrapper.get(".usage-settings__toggle");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(toggle.text()).toContain("Every 2 min · history on");
    expect(wrapper.get(".usage-settings__body").attributes("style")).toContain("display: none");
    expect(wrapper.find(".usage-settings__body .usage-settings__view").exists()).toBe(false);

    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".usage-settings__body").attributes("style") ?? "").not.toContain("display: none");
    expect(window.localStorage.getItem("strideterm.usageSettingsOpen")).toBe("1");
    wrapper.unmount();
  });

  it("summarises switched-off checks", () => {
    state.agentUsage = { enabled: false, intervalMinutes: 5, recordHistory: true };
    const wrapper = mountSettings();
    expect(wrapper.get(".usage-settings__summary").text()).toBe("Checks off");
    wrapper.unmount();
  });

  it("disables the interval and the pin while usage is off", () => {
    state.agentUsage = { enabled: false, intervalMinutes: 5, recordHistory: false };
    const wrapper = mountSettings();
    expect(wrapper.get(".usage-settings__interval button").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".notification-center__usage-pin-checkbox").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("emits the pin preference and the history request", async () => {
    const wrapper = mountSettings();
    await wrapper.get(".notification-center__usage-pin-checkbox").setValue(false);
    await wrapper.get(".usage-settings__view").trigger("click");
    expect(wrapper.emitted("usage-status-bar-visibility")).toEqual([[false]]);
    expect(wrapper.emitted("open-history")).toHaveLength(1);
    wrapper.unmount();
  });

  it("writes the three limit warning settings", async () => {
    const wrapper = mountSettings();
    const warnAt = wrapper.findAllComponents(CustomSelect).find((select) => select.classes("usage-settings__warn-at"))!;
    expect(warnAt.text()).toBe("90%");
    warnAt.vm.$emit("update:modelValue", 80);
    await flushPromises();
    await wrapper.get(".usage-settings__snapshot").setValue(true);
    await wrapper.get(".usage-settings__warnings").setValue(false);
    expect(updateAgentUsageSettings.mock.calls).toEqual([
      [{ warnAtPercent: 80 }],
      [{ autoSnapshot: true }],
      [{ limitWarnings: false }],
    ]);
    expect(wrapper.text()).toContain("it never writes to an agent");
    wrapper.unmount();
  });

  it("disables the warning details while warnings are off", () => {
    state.agentUsage = { limitWarnings: false };
    const wrapper = mountSettings();
    expect(wrapper.get(".usage-settings__snapshot").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".usage-settings__warn-at button").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("toasts a failed write and restores the control", async () => {
    updateAgentUsageSettings.mockRejectedValue(new Error("disk full"));
    const wrapper = mountSettings();
    await wrapper.get(".usage-settings__record").setValue(true);
    await flushPromises();
    expect(showError).toHaveBeenCalledWith("Could not update usage settings", expect.any(Error));
    expect((wrapper.get(".usage-settings__record").element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it("explains the interval and history controls without toggling them", async () => {
    const wrapper = mount(UsageSettings, { props: { usageStatusBarVisible: true }, attachTo: document.body });
    const helps = wrapper.findAll(".help-tooltip__button");
    expect(helps.map((help) => help.attributes("aria-label"))).toEqual([
      "About check interval",
      "About local usage history",
    ]);
    expect(wrapper.get(".usage-settings__history-toggle").find(".help-tooltip").exists()).toBe(false);
    await helps[1]!.trigger("click");
    const open = document.body.querySelector(`#${helps[1]!.attributes("aria-describedby")}`)!;
    expect(open.textContent).toContain("SQLite");
    expect(open.textContent).toContain("180 days");
    expect((wrapper.get(".usage-settings__record").element as HTMLInputElement).checked).toBe(false);
    expect(updateAgentUsageSettings).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    ["a remote client", () => (state.remote = true)],
    ["a peer window", () => setWindowBackend({ kind: "peer", hostId: "host-1" } as never)],
  ])("is read-only on %s", (_name, arrange) => {
    arrange();
    const wrapper = mountSettings();
    expect(wrapper.find(".usage-settings__enabled").exists()).toBe(false);
    expect(wrapper.find(".usage-settings__interval").exists()).toBe(false);
    expect(wrapper.find(".usage-settings__record").exists()).toBe(false);
    expect(wrapper.find(".usage-settings__warnings").exists()).toBe(false);
    expect(wrapper.find(".usage-settings__snapshot").exists()).toBe(false);
    expect(wrapper.find(".usage-settings__view").exists()).toBe(false);
    expect(wrapper.get(".usage-settings__readonly").text()).toContain("every 5 min");
    expect(wrapper.find(".notification-center__usage-pin-checkbox").exists()).toBe(true);
    wrapper.unmount();
  });
});
