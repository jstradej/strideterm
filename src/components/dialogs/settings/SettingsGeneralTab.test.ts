/**
 * Regression coverage: SettingsGeneralTab has three file/directory picker
 * call sites (browseEditor, browseCloudflared, browseClipboardImageDir) that
 * used to call api.browseFile/browseDirectory directly inside a click
 * handler with no try/catch. A rejected picker promise was an unhandled
 * rejection with no user feedback. They now go through pickPath(), which
 * surfaces an error toast.
 */
import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import SettingsGeneralTab from "./SettingsGeneralTab.vue";
import { useNotificationStore } from "../../../stores/notifications.js";

function buildForm() {
  return {
    theme: "dark",
    terminalFontSize: 13,
    externalEditor: "",
    externalPathOpener: { mode: "system", command: "" },
    clipboardImagePasteEnabled: true,
    clipboardImagePasteDir: "",
    logLevel: "info",
    notifications: {
      promptQuietMs: 900,
      agentQuietMs: 20000,
      agentQuietFastMs: 12000,
      alertCooldownMs: 15000,
      agentsOnly: true,
      subagentCompletion: false,
      shellIntegration: false,
      agentHook: false,
      debug: false,
    },
  };
}

function mountTab(api: Record<string, unknown>) {
  return mount(SettingsGeneralTab, {
    props: {
      page: "terminal",
      api,
      themes: ["dark", "light", "system"],
      logLevels: ["info", "debug"],
      hookSettings: { providers: [] },
    },
    global: {
      provide: { settingsForm: buildForm() },
    },
  });
}

function mountPage(page: "general" | "terminal" | "agents" | "notifications" | "diagnostics") {
  return mount(SettingsGeneralTab, {
    props: {
      page,
      api: null,
      themes: ["dark", "light", "system"],
      logLevels: ["info", "debug"],
      hookSettings: { providers: [], statusLabels: {} },
    },
    global: { provide: { settingsForm: reactive(buildForm()) } },
  });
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

describe("SettingsGeneralTab — picker call sites", () => {
  test("browseEditor: a rejecting browseFile shows an error notification instead of throwing", async () => {
    const browseFile = vi.fn().mockRejectedValueOnce(new Error("picker crashed"));
    const wrapper = mountTab({ browseFile });

    await findBrowseButton(wrapper, "external editor binary").trigger("click");
    await flushPromises();

    expect(browseFile).toHaveBeenCalled();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
  });

  test("browseClipboardImageDir: a rejecting browseDirectory shows an error notification instead of throwing", async () => {
    const browseDirectory = vi.fn().mockRejectedValueOnce(new Error("picker crashed"));
    const wrapper = mountTab({ browseDirectory });

    await findBrowseButton(wrapper, "pasted clipboard screenshots").trigger("click");
    await flushPromises();

    expect(browseDirectory).toHaveBeenCalled();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
  });
});

describe("SettingsGeneralTab — theme control", () => {
  test("uses a compact labelled segmented control and preserves theme selection semantics", async () => {
    const wrapper = mount(SettingsGeneralTab, {
      props: {
        page: "general",
        themes: ["dark", "light", "system"],
        logLevels: ["info"],
        hookSettings: { providers: [] },
      },
      global: { provide: { settingsForm: reactive(buildForm()) } },
    });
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

describe("SettingsGeneralTab — page sections", () => {
  test("Appearance contains theme and palette only", () => {
    const wrapper = mountPage("general");
    expect(wrapper.find('[aria-label="Color theme"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Color palette"]').exists()).toBe(true);
    expect(wrapper.find("#terminal-font-size").exists()).toBe(false);
    expect(wrapper.find('[aria-label="Application log level"]').exists()).toBe(false);
  });

  test("Agents and Notifications keep their controls on separate pages", () => {
    const agents = mountPage("agents");
    expect(agents.find('[data-testid="isolate-new-workspaces"]').exists()).toBe(true);
    expect(agents.text()).toContain("Agent notification hook");
    expect(agents.text()).not.toContain("Notify only from AI agents");

    const notifications = mountPage("notifications");
    expect(notifications.text()).toContain("Prompt quiet (ms)");
    expect(notifications.text()).toContain("Notify only from AI agents");
    expect(notifications.text()).not.toContain("Debug logging");
    expect(notifications.text()).not.toContain("Agent notification hook");
    expect(notifications.find('[data-testid="isolate-new-workspaces"]').exists()).toBe(false);
  });

  test("Diagnostics groups application logs and notification debugging", () => {
    const wrapper = mountPage("diagnostics");
    expect(wrapper.find('[aria-label="Application log level"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Debug logging");
    expect(wrapper.find('[aria-label="Color theme"]').exists()).toBe(false);
  });
});
