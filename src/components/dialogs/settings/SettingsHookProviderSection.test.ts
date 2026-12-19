import { describe, expect, test, vi } from "vitest";
import { mount } from "@vue/test-utils";
import SettingsHookProviderSection from "./SettingsHookProviderSection.vue";

function mountSection(
  status: string,
  missingHooks: string[] = [],
  warning: { status: string; text: string } | null = null,
  error = "",
) {
  return mount(SettingsHookProviderSection, {
    props: {
      provider: {
        id: "claude",
        title: "Claude Code",
        status,
        missingHooks,
        warningStatus: warning?.status,
        warningText: warning?.text,
        error,
        configureLabel: "Configure Claude Code",
        configureTitle: "configure",
        removeTitle: "remove",
        testTitle: "test",
        configJson: "{}",
        manual: { type: "single-path", before: "x", path: "y", after: ":" },
        configure: vi.fn(),
        remove: vi.fn(),
        test: vi.fn(),
        copyConfig: vi.fn(),
      },
      statusLabels: { partial: "Partial setup", configured: "Configured" },
      hookTestFailLabel: vi.fn(),
    },
  });
}

function testButton(wrapper: ReturnType<typeof mountSection>) {
  const button = wrapper.findAll("button").find((candidate) => candidate.text() === "Test hook");
  if (!button) throw new Error("Test hook button not found");
  return button;
}

describe("SettingsHookProviderSection partial emphasis", () => {
  test("partial with missing hooks names them and demotes Test hook", () => {
    const wrapper = mountSection("partial", ["SessionStart"]);
    const attention = wrapper.find(".hook-attention");
    expect(attention.exists()).toBe(true);
    expect(attention.text()).toContain("1 hook is missing");
    expect(attention.text()).toContain("Missing: SessionStart");
    expect(wrapper.find(".hook-status-badge").classes()).toContain("hook-status--partial");
    expect(testButton(wrapper).classes()).toContain("button--ghost");
  });

  test("partial without missing hooks says the installed hook is out of date", () => {
    const wrapper = mountSection("partial", []);
    expect(wrapper.find(".hook-attention").exists()).toBe(true);
    expect(wrapper.text()).toContain("The installed hook is out of date");
    expect(wrapper.find(".hook-attention__list").exists()).toBe(false);
  });

  test("configured shows no attention box and keeps Test hook primary", () => {
    const wrapper = mountSection("configured");
    expect(wrapper.find(".hook-attention").exists()).toBe(false);
    expect(testButton(wrapper).classes()).not.toContain("button--ghost");
  });

  test("not configured shows no attention box", () => {
    expect(mountSection("not-configured").find(".hook-attention").exists()).toBe(false);
  });
});

describe("SettingsHookProviderSection broken statuses", () => {
  test("a missing script gets the danger box and says how to restore it", () => {
    const wrapper = mountSection("script-missing");
    const attention = wrapper.find(".hook-attention");
    expect(attention.classes()).toContain("hook-attention--danger");
    expect(attention.text()).toContain("The hook script notify.mjs is missing");
  });

  test("the provider's own warning moves into the danger box", () => {
    const text = "Hooks are registered but the feature flag is not set.";
    const wrapper = mountSection("flag-missing", [], { status: "flag-missing", text });
    const attention = wrapper.find(".hook-attention--danger");
    expect(attention.exists()).toBe(true);
    expect(attention.text()).toContain(text);
  });

  test("an error status explains itself inside the danger box", () => {
    const unread = mountSection("error").find(".hook-attention--danger");
    expect(unread.text()).toContain("Could not check this agent's hook configuration.");

    const failed = mountSection("error", [], null, "settings-write-failed");
    expect(failed.find(".hook-attention--danger").text()).toContain("settings-write-failed");
    expect(failed.find(".hook-error").exists()).toBe(false);
  });

  test("an error outside a broken status still shows below the row", () => {
    const wrapper = mountSection("configured", [], null, "Removal failed.");
    expect(wrapper.find(".hook-error").text()).toBe("Removal failed.");
  });

  test("partial stays amber", () => {
    expect(mountSection("partial", ["SessionStart"]).find(".hook-attention--danger").exists()).toBe(false);
  });
});
