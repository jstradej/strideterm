import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import SettingsTerminalTab from "./SettingsTerminalTab.vue";
import SettingsAppearanceTab from "./SettingsAppearanceTab.vue";
import SettingsNotificationsTab from "./SettingsNotificationsTab.vue";
import SettingsAgentHooksTab from "./SettingsAgentHooksTab.vue";
import SettingsDiagnosticsTab from "./SettingsDiagnosticsTab.vue";
import { createSettingsForm } from "./settings-form.js";
import { useNotificationStore } from "../../../stores/notifications.js";

function provideForm() {
  return {
    provide: { settingsForm: reactive(createSettingsForm({ notifications: { agentHook: false } }, false, false)) },
  };
}

function mountTab(api: Record<string, unknown>, page: "terminal-links" | "terminal-paste") {
  return mount(SettingsTerminalTab, { props: { page, api }, global: provideForm() });
}

function findBrowseButton(wrapper: ReturnType<typeof mountTab>, titleFragment: string) {
  const btn = wrapper
    .findAll("button")
    .find((b) => b.text() === "Browse" && b.attributes("title")?.includes(titleFragment));
  if (!btn) throw new Error(`Browse button with title containing "${titleFragment}" not found`);
  return btn;
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("Settings pages — picker call sites", () => {
  test("browseEditor: a rejecting browseFile shows an error notification instead of throwing", async () => {
    const browseFile = vi.fn().mockRejectedValueOnce(new Error("picker crashed"));
    const wrapper = mountTab({ browseFile }, "terminal-links");

    await findBrowseButton(wrapper, "external editor binary").trigger("click");
    await flushPromises();

    expect(browseFile).toHaveBeenCalled();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
  });

  test("browseClipboardImageDir: a rejecting browseDirectory shows an error notification instead of throwing", async () => {
    const browseDirectory = vi.fn().mockRejectedValueOnce(new Error("picker crashed"));
    const wrapper = mountTab({ browseDirectory }, "terminal-paste");

    await findBrowseButton(wrapper, "pasted clipboard screenshots").trigger("click");
    await flushPromises();

    expect(browseDirectory).toHaveBeenCalled();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
  });
});

describe("Settings pages — theme control", () => {
  test("uses a compact labelled segmented control and preserves theme selection semantics", async () => {
    const wrapper = mount(SettingsAppearanceTab, { global: provideForm() });
    const group = wrapper.get('[role="group"][aria-label="Color theme"]');
    const dark = group.findAll("button").find((button) => button.text() === "Dark")!;
    const light = group.findAll("button").find((button) => button.text() === "Light")!;
    const system = group.findAll("button").find((button) => button.text() === "System")!;

    expect((dark.element as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
    expect((light.element as HTMLButtonElement).getAttribute("aria-pressed")).toBe("false");
    expect(system.attributes("title")).toBe("Follow the operating system appearance.");
    expect(group.findAll("svg")).toHaveLength(3);
    expect(group.findAll("svg").every((icon) => icon.attributes("aria-hidden") === "true")).toBe(true);

    await light.trigger("click");
    expect((dark.element as HTMLButtonElement).getAttribute("aria-pressed")).toBe("false");
    expect((light.element as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("Settings pages — page sections", () => {
  test("Appearance contains theme and palette only", () => {
    const wrapper = mount(SettingsAppearanceTab, { global: provideForm() });
    expect(wrapper.find('[aria-label="Color theme"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Color palette"]').exists()).toBe(true);
    expect(wrapper.find("#terminal-font-size").exists()).toBe(false);
    expect(wrapper.find('[aria-label="Application log level"]').exists()).toBe(false);
  });

  test("Agents and Notifications keep their controls on separate pages", () => {
    const agents = mount(SettingsAgentHooksTab, {
      global: provideForm(),
      props: { hookSettings: { providers: [], statusLabels: {}, hookTestFailLabel: vi.fn() } },
    });
    expect(agents.find('[data-testid="isolate-new-workspaces"]').exists()).toBe(false);
    expect(agents.text()).toContain("Agent notification hook");
    expect(agents.text()).not.toContain("Notify only from AI agents");

    const notifications = mount(SettingsNotificationsTab, { global: provideForm() });
    expect(notifications.text()).toContain("Prompt quiet (ms)");
    expect(notifications.text()).toContain("Notify only from AI agents");
    expect(notifications.text()).not.toContain("Debug logging");
    expect(notifications.text()).not.toContain("Agent notification hook");
    expect(notifications.find('[data-testid="isolate-new-workspaces"]').exists()).toBe(false);
  });

  test("converts milliseconds to seconds while typing and hides invalid previews", async () => {
    const wrapper = mount(SettingsNotificationsTab, { global: provideForm() });
    const timer = wrapper.get("#promptQuietMs");
    await timer.setValue("1250");
    expect(wrapper.text()).toContain("1.25 s");
    await timer.setValue("");
    expect(wrapper.text()).not.toContain("1.25 s");
    await wrapper.get("#alertCooldownMs").setValue("0");
    expect(wrapper.findAll(".settings-grid__label span").some((node) => node.text() === "0 s")).toBe(true);
  });

  test("Diagnostics groups application logs and notification debugging", () => {
    const wrapper = mount(SettingsDiagnosticsTab, {
      global: provideForm(),
      props: { hookSettings: { metricsSnapshot: null, refreshMetrics: vi.fn(), formatMetricsUptime: vi.fn() } },
    });
    expect(wrapper.find('[aria-label="Application log level"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Debug logging");
    expect(wrapper.find('[aria-label="Color theme"]').exists()).toBe(false);
  });
});
