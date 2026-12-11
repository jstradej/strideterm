import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import WorkspaceSandboxSection from "./WorkspaceSandboxSection.vue";
import { apiKey } from "../../types/keys.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import type { SandboxDestinationEntry, SandboxStatus } from "../../../electron/shared/sandbox.js";

const missing: SandboxStatus = {
  platform: "linux",
  ready: false,
  prerequisites: [
    { id: "node", label: "Node.js", ok: true, installable: false },
    { id: "bubblewrap", label: "bubblewrap", ok: false, installable: true },
  ],
  notes: ["Agents run inside WSL2."],
  gateway: "available",
  agents: [],
};
const ready: SandboxStatus = {
  ...missing,
  ready: true,
  prerequisites: missing.prerequisites.map((item) => ({ ...item, ok: true })),
};

function mountSection(api: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return mount(WorkspaceSandboxSection, {
    props: { locked: false, enabled: true, ...props } as never,
    global: { provide: { [apiKey]: api } },
  });
}

describe("WorkspaceSandboxSection", () => {
  beforeEach(() => setActivePinia(createPinia()));

  test("says what isolation does not protect, and never calls it safe", async () => {
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => ready) });
    await flushPromises();
    const text = wrapper.get('[data-testid="sandbox-not-protected"]').text();
    expect(text).toContain("workspace contents");
    expect(text).toContain("sign-in");
    expect(text).toContain("not a virtual machine");
    expect(wrapper.text().toLowerCase()).not.toMatch(/\bsafe\b|\bsecure\b/u);
  });

  test("shows the prerequisites and offers to install what is missing", async () => {
    const getSandboxStatus = vi.fn(async () => missing);
    const wrapper = mountSection({ getSandboxStatus });
    await flushPromises();
    expect(wrapper.get('[data-testid="sandbox-status"]').text()).toContain("bubblewrap");
    expect(wrapper.find('[data-testid="sandbox-ready"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sandbox-install"]').exists()).toBe(true);
  });

  test("keeps ready diagnostics collapsed with their status visible", async () => {
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => ready) }, { automation: true });
    await flushPromises();
    expect(wrapper.get(".sandbox-section__summary").text()).toContain("Ready");
    expect(wrapper.get("details.sandbox-section__details").attributes("open")).toBeUndefined();
    expect(wrapper.get(".sandbox-option").text()).toContain("Run in isolation");
    expect(wrapper.get(".sandbox-option").text()).not.toContain("Worker and Judge");
  });

  test("expands the diagnostics when isolation needs setup", async () => {
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => missing) });
    await flushPromises();
    expect(wrapper.get(".sandbox-section__summary").text()).toContain("Setup required");
    expect(wrapper.get("details.sandbox-section__details").attributes("open")).toBeDefined();
    expect(wrapper.find('[data-testid="sandbox-install"]').exists()).toBe(true);
  });

  test("installs only when the user presses the button, then shows the new status, the log and the manual commands", async () => {
    const installSandboxPrerequisites = vi.fn(async () => ({
      status: ready,
      log: ["> Install bubblewrap", "done"],
      manual: ["sudo apt-get install bubblewrap"],
      failed: false,
    }));
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => missing), installSandboxPrerequisites });
    await flushPromises();
    expect(installSandboxPrerequisites).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="sandbox-install"]').trigger("click");
    await flushPromises();
    expect(installSandboxPrerequisites).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="sandbox-install-log"]').text()).toContain("Install bubblewrap");
    expect(wrapper.get('[data-testid="sandbox-manual"]').text()).toContain("sudo apt-get install bubblewrap");
    expect(wrapper.find('[data-testid="sandbox-ready"]').exists()).toBe(true);
  });

  test("a failed install reaches the user as an error toast", async () => {
    const wrapper = mountSection({
      getSandboxStatus: vi.fn(async () => missing),
      installSandboxPrerequisites: vi.fn(async () => {
        throw new Error("wsl.exe failed");
      }),
    });
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await flushPromises();
    await wrapper.get('[data-testid="sandbox-install"]').trigger("click");
    await flushPromises();
    expect(showError).toHaveBeenCalled();
  });

  test("a failed status check reaches the user as an error toast", async () => {
    const showError = vi.spyOn(useNotificationStore(), "showError");
    mountSection({
      getSandboxStatus: vi.fn(async () => {
        throw new Error("probe failed");
      }),
    });
    await flushPromises();
    expect(showError).toHaveBeenCalled();
  });

  test("checks the machine when isolation is switched on, not before", async () => {
    const getSandboxStatus = vi.fn(async () => ready);
    const wrapper = mountSection({ getSandboxStatus }, { enabled: false });
    await flushPromises();
    expect(getSandboxStatus).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="sandbox-checkbox"]').setValue(true);
    await flushPromises();
    expect(getSandboxStatus).toHaveBeenCalledTimes(1);
  });

  test("a remote client sees the switch disabled with a desktop-only hint and never asks the machine", async () => {
    const getSandboxStatus = vi.fn();
    const wrapper = mountSection({ getSandboxStatus }, { locked: true });
    await flushPromises();
    expect(wrapper.get('[data-testid="sandbox-checkbox"]').attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("Desktop only");
    expect(wrapper.find('[data-testid="sandbox-status"]').exists()).toBe(false);
    expect(getSandboxStatus).not.toHaveBeenCalled();
  });

  describe("network destinations", () => {
    const entry = (overrides: Partial<SandboxDestinationEntry>): SandboxDestinationEntry => ({
      destination: "a.example.com",
      rule: "ask",
      count: null,
      lastAt: null,
      pending: false,
      ...overrides,
    });

    test("lists each destination with its rule and its count only when one is known", async () => {
      const listSandboxDestinations = vi.fn(async () => [
        entry({ destination: "wait.example.com", pending: true, count: 2 }),
        entry({ destination: "ok.example.com", rule: "allow" }),
        entry({ destination: "no.example.com", rule: "block", count: 5 }),
      ]);
      const wrapper = mountSection(
        { getSandboxStatus: vi.fn(async () => ready), listSandboxDestinations },
        { workspaceId: "w1" },
      );
      await flushPromises();
      expect(listSandboxDestinations).toHaveBeenCalledWith({ workspaceId: "w1" });
      const rows = wrapper.findAll('[data-testid="sandbox-destination-row"]');
      expect(rows).toHaveLength(3);
      expect(rows[0]!.text()).toContain("Asks each time");
      expect(rows[0]!.text()).toContain("2× since start");
      expect(rows[0]!.text()).toContain("waiting for your answer");
      expect(rows[1]!.text()).toContain("Always allowed");
      expect(rows[1]!.text()).not.toContain("×");
      expect(rows[2]!.text()).toContain("Always denied");
      expect(rows[1]!.get('[data-testid="sandbox-rule-allow"]').attributes("aria-pressed")).toBe("true");
      expect(rows[1]!.get('[data-testid="sandbox-rule-allow"]').attributes("disabled")).toBeUndefined();
      expect(rows[1]!.get('[data-testid="sandbox-rule-block"]').attributes("aria-pressed")).toBe("false");
      expect(wrapper.get('[data-testid="sandbox-domains"]').text()).toContain("Changes apply immediately");
    });

    test("clicking the rule that is already selected makes no call", async () => {
      const setSandboxDestinationRule = vi.fn(async () => ({ ok: true }));
      const wrapper = mountSection(
        {
          getSandboxStatus: vi.fn(async () => ready),
          listSandboxDestinations: vi.fn(async () => [entry({ rule: "allow" })]),
          setSandboxDestinationRule,
        },
        { workspaceId: "w1" },
      );
      await flushPromises();
      await wrapper.get('[data-testid="sandbox-rule-allow"]').trigger("click");
      expect(setSandboxDestinationRule).not.toHaveBeenCalled();
    });

    test("shows the empty state, and no list for a workspace that does not exist yet", async () => {
      const listSandboxDestinations = vi.fn(async () => []);
      const wrapper = mountSection(
        { getSandboxStatus: vi.fn(async () => ready), listSandboxDestinations },
        { workspaceId: "w1" },
      );
      await flushPromises();
      expect(wrapper.get('[data-testid="sandbox-domains-empty"]').text()).toContain("No destinations yet.");
      const unsaved = mountSection({ getSandboxStatus: vi.fn(async () => ready), listSandboxDestinations });
      await flushPromises();
      expect(unsaved.find('[data-testid="sandbox-domains"]').exists()).toBe(false);
      expect(unsaved.get('[data-testid="sandbox-domains-later"]').text()).toContain("once the workspace exists");
    });

    test("a click sets the rule, then reloads the list; a failure is an error toast", async () => {
      let rule: SandboxDestinationEntry["rule"] = "ask";
      const listSandboxDestinations = vi.fn(async () => [entry({ rule })]);
      const setSandboxDestinationRule = vi.fn(async (payload: { rule: SandboxDestinationEntry["rule"] }) => {
        rule = payload.rule;
        return { ok: true };
      });
      const wrapper = mountSection(
        { getSandboxStatus: vi.fn(async () => ready), listSandboxDestinations, setSandboxDestinationRule },
        { workspaceId: "w1" },
      );
      const showError = vi.spyOn(useNotificationStore(), "showError");
      await flushPromises();
      await wrapper.get('[data-testid="sandbox-rule-block"]').trigger("click");
      await flushPromises();
      expect(setSandboxDestinationRule).toHaveBeenCalledWith({
        workspaceId: "w1",
        destination: "a.example.com",
        rule: "block",
      });
      expect(wrapper.get('[data-testid="sandbox-destination-row"]').text()).toContain("Always denied");
      expect(showError).not.toHaveBeenCalled();

      setSandboxDestinationRule.mockRejectedValueOnce(new Error("limit reached"));
      await wrapper.get('[data-testid="sandbox-rule-allow"]').trigger("click");
      await flushPromises();
      expect(showError).toHaveBeenCalledWith(expect.stringContaining("a.example.com"), expect.any(Error));
    });

    test("reloads when a sandbox asks or is answered, and stops listening when it goes away", async () => {
      const handlers: Array<() => void> = [];
      const off = vi.fn();
      const listSandboxDestinations = vi.fn(async () => []);
      const wrapper = mountSection(
        {
          getSandboxStatus: vi.fn(async () => ready),
          listSandboxDestinations,
          onSandboxDenied: (handler: () => void) => (handlers.push(handler), off),
          onSandboxDeniedSettled: (handler: () => void) => (handlers.push(handler), off),
        },
        { workspaceId: "w1" },
      );
      await flushPromises();
      listSandboxDestinations.mockClear();
      for (const handler of handlers) handler();
      await flushPromises();
      expect(listSandboxDestinations).toHaveBeenCalledTimes(2);
      wrapper.unmount();
      expect(off).toHaveBeenCalledTimes(2);
    });

    test("a remote client reads the stored lists, without buttons and without asking the machine", async () => {
      const appStore = useAppStore();
      (appStore as unknown as { payload: unknown }).payload = {
        appState: {
          workspaces: [
            { id: "w1", sandboxAllowedDomains: ["a.example.com"], sandboxBlockedDomains: ["b.example.com"] },
          ],
        },
      };
      const listSandboxDestinations = vi.fn();
      const wrapper = mountSection({ listSandboxDestinations }, { locked: true, workspaceId: "w1" });
      await flushPromises();
      const text = wrapper.get('[data-testid="sandbox-domains"]').text();
      expect(text).toContain("a.example.com");
      expect(text).toContain("Always allowed");
      expect(text).toContain("b.example.com");
      expect(text).toContain("Always denied");
      expect(text).toContain("Desktop only");
      expect(wrapper.find('[data-testid="sandbox-rule-allow"]').exists()).toBe(false);
      expect(listSandboxDestinations).not.toHaveBeenCalled();
    });
  });

  test("on Windows, a workspace on a drive is told it is slower than one inside WSL", async () => {
    const win: SandboxStatus = { ...ready, platform: "win32" };
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => win) }, { workspacePath: "C:/work/app" });
    await flushPromises();
    expect(wrapper.get('[data-testid="sandbox-slow-drive"]').text()).toContain("slower file system");
    const linux = mountSection({ getSandboxStatus: vi.fn(async () => ready) }, { workspacePath: "C:/work/app" });
    await flushPromises();
    expect(linux.find('[data-testid="sandbox-slow-drive"]').exists()).toBe(false);
  });

  test("offers to move a Windows-drive workspace into WSL: the picker starts in the distro's home and the choice replaces the path", async () => {
    const win: SandboxStatus = { ...ready, platform: "win32", wslHome: "\\\\wsl.localhost\\Ubuntu\\home\\me" };
    const wslFolder = "\\\\wsl.localhost\\Ubuntu\\home\\me\\app";
    const browseDirectory = vi.fn(async (_initial?: string) => wslFolder);
    const getSandboxStatus = vi.fn(async () => win);
    const wrapper = mountSection({ getSandboxStatus, browseDirectory }, { workspacePath: "C:/work/app" });
    await flushPromises();
    await wrapper.get('[data-testid="sandbox-choose-wsl"]').trigger("click");
    await flushPromises();
    expect(browseDirectory).toHaveBeenCalledWith("\\\\wsl.localhost\\Ubuntu\\home\\me");
    expect(wrapper.emitted("update:workspacePath")?.[0]).toEqual([wslFolder]);
    // The prerequisites are checked again, in the distro the new folder lives in, once the dialog has taken the path.
    await wrapper.setProps({ workspacePath: wslFolder } as never);
    await flushPromises();
    expect(getSandboxStatus).toHaveBeenLastCalledWith({ force: true, distro: "Ubuntu" });
  });

  test("refuses a folder outside WSL with a visible error, and changes nothing when the picker is cancelled", async () => {
    const win: SandboxStatus = { ...ready, platform: "win32" };
    const showError = vi.spyOn(useNotificationStore(), "showError");
    const browseDirectory = vi.fn(async () => "D:\\other");
    const wrapper = mountSection(
      { getSandboxStatus: vi.fn(async () => win), browseDirectory },
      { workspacePath: "C:/work/app" },
    );
    await flushPromises();
    await wrapper.get('[data-testid="sandbox-choose-wsl"]').trigger("click");
    await flushPromises();
    expect(showError).toHaveBeenCalledWith("That folder is not inside WSL", expect.stringContaining("WSL"));
    expect(wrapper.emitted("update:workspacePath")).toBeUndefined();
    browseDirectory.mockResolvedValueOnce(null as never);
    await wrapper.get('[data-testid="sandbox-choose-wsl"]').trigger("click");
    await flushPromises();
    expect(wrapper.emitted("update:workspacePath")).toBeUndefined();
  });

  test("lists which agent CLIs were found, with the reason for one that was not", async () => {
    const status: SandboxStatus = {
      ...ready,
      agents: [
        { id: "claude", ok: true },
        {
          id: "gemini",
          ok: false,
          detail: "Installed on Windows only. Isolated tabs run inside WSL — install it there.",
        },
      ],
    };
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => status) });
    await flushPromises();
    const text = wrapper.get('[data-testid="sandbox-agents"]').text();
    expect(text).toContain("✓ claude");
    expect(text).toContain("✗ gemini");
    expect(text).toContain("Installed on Windows only");
    expect(wrapper.find('[data-testid="sandbox-ready"]').exists()).toBe(true);
  });

  test("shows no agent list when none was probed", async () => {
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => ready) });
    await flushPromises();
    expect(wrapper.find('[data-testid="sandbox-agents"]').exists()).toBe(false);
  });

  test("shows no WSL offer without a folder picker (a remote client)", async () => {
    const win: SandboxStatus = { ...ready, platform: "win32" };
    const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => win) }, { workspacePath: "C:/work/app" });
    await flushPromises();
    expect(wrapper.find('[data-testid="sandbox-choose-wsl"]').exists()).toBe(false);
  });

  test("asks about, and installs into, the distro a WSL workspace lives in", async () => {
    const getSandboxStatus = vi.fn(async () => missing);
    const installSandboxPrerequisites = vi.fn(async () => ({ status: ready, log: [], manual: [], failed: false }));
    const wrapper = mountSection(
      { getSandboxStatus, installSandboxPrerequisites },
      { workspacePath: String.raw`\\wsl$\Debian\home\me\app` },
    );
    await flushPromises();
    expect(getSandboxStatus).toHaveBeenCalledWith({ force: false, distro: "Debian" });
    await wrapper.get('[data-testid="sandbox-install"]').trigger("click");
    await flushPromises();
    expect(installSandboxPrerequisites).toHaveBeenCalledWith({ distro: "Debian" });
  });

  describe("reading the Keychain", () => {
    const mac: SandboxStatus = { ...ready, platform: "darwin" };
    const checkbox = (wrapper: ReturnType<typeof mountSection>) =>
      wrapper.get('[data-testid="sandbox-keychain-checkbox"]');

    test("is offered on macOS under isolation, is read-only in its copy, and adds a line to what is not protected", async () => {
      const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => mac) }, { keychainRead: true });
      await flushPromises();
      expect(checkbox(wrapper).attributes("disabled")).toBeUndefined();
      expect(wrapper.get('[data-testid="sandbox-keychain-option"]').text()).toContain("Read-only");
      expect(wrapper.get('[data-testid="sandbox-not-protected"]').text()).toContain("Keychain items macOS gives out");
      await wrapper.setProps({ keychainRead: false } as never);
      expect(wrapper.get('[data-testid="sandbox-not-protected"]').text()).not.toContain("Keychain");
    });

    test("is hidden without isolation and for a task or automation", async () => {
      const api = { getSandboxStatus: vi.fn(async () => mac) };
      expect(mountSection(api, { enabled: false }).find('[data-testid="sandbox-keychain-option"]').exists()).toBe(
        false,
      );
      expect(mountSection(api, { task: true }).find('[data-testid="sandbox-keychain-option"]').exists()).toBe(false);
      expect(mountSection(api, { automation: true }).find('[data-testid="sandbox-keychain-option"]').exists()).toBe(
        false,
      );
    });

    test.each([
      ["linux", "Not available on Linux"],
      ["win32", "Not available in WSL"],
    ] as const)("is disabled with its reason on %s", async (platform, reason) => {
      const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => ({ ...ready, platform })) });
      await flushPromises();
      expect(checkbox(wrapper).attributes("disabled")).toBeDefined();
      expect(wrapper.get('[data-testid="sandbox-keychain-reason"]').text()).toContain(reason);
    });

    test("is disabled for a remote client, which can only change it at the desktop", async () => {
      const wrapper = mountSection({ getSandboxStatus: vi.fn(async () => mac) }, { locked: true, keychainRead: true });
      await flushPromises();
      expect(checkbox(wrapper).attributes("disabled")).toBeDefined();
      expect(wrapper.get('[data-testid="sandbox-keychain-option"]').text()).toContain("Desktop only");
    });
  });
});

describe("WorkspaceSandboxSection host commands", () => {
  beforeEach(() => setActivePinia(createPinia()));
  const api = { getSandboxStatus: vi.fn(async () => ready) };
  const command = { name: "admin", program: "/usr/bin/admin", fixedArgs: [], blockedArgs: [] };

  test("is shown only for an isolated workspace, not for a task or automation", async () => {
    expect(mountSection(api).find('[data-testid="sandbox-host-commands"]').exists()).toBe(true);
    expect(mountSection(api, { enabled: false }).find('[data-testid="sandbox-host-commands"]').exists()).toBe(false);
    expect(mountSection(api, { task: true }).find('[data-testid="sandbox-host-commands"]').exists()).toBe(false);
    expect(mountSection(api, { automation: true }).find('[data-testid="sandbox-host-commands"]').exists()).toBe(false);
  });

  test("adds, edits and removes rows through the model", async () => {
    const updates: unknown[] = [];
    const wrapper = mountSection(api, {
      hostCommands: [],
      "onUpdate:hostCommands": (value: unknown) => updates.push(value),
    });
    await wrapper.get('[data-testid="sandbox-host-add"]').trigger("click");
    expect(updates.at(-1)).toEqual([{ name: "", program: "", fixedArgs: [], blockedArgs: [] }]);
    await wrapper.setProps({ hostCommands: [command] } as never);
    await wrapper.get('[data-testid="sandbox-host-fixed"]').setValue("a.js\n\nb");
    expect(updates.at(-1)).toEqual([{ ...command, fixedArgs: ["a.js", "b"] }]);
    await wrapper.get('[data-testid="sandbox-host-blocked"]').setValue("config show");
    expect(updates.at(-1)).toEqual([{ ...command, blockedArgs: ["config show"] }]);
    await wrapper.get('[data-testid="sandbox-host-remove"]').trigger("click");
    expect(updates.at(-1)).toEqual([]);
  });

  test("shows the validation error inline", async () => {
    const wrapper = mountSection(api, { hostCommands: [{ ...command, name: "bash" }] });
    expect(wrapper.get('[data-testid="sandbox-host-error"]').text()).toContain("cannot be a host command name");
    await wrapper.setProps({ hostCommands: [{ ...command, program: "node" }] } as never);
    expect(wrapper.get('[data-testid="sandbox-host-error"]').text()).toContain("script");
    await wrapper.setProps({ hostCommands: [command] } as never);
    expect(wrapper.find('[data-testid="sandbox-host-error"]').exists()).toBe(false);
  });

  test("is read-only with the desktop-only note when locked", async () => {
    const wrapper = mountSection(api, { locked: true, hostCommands: [command] });
    const section = wrapper.get('[data-testid="sandbox-host-commands"]');
    expect(section.text()).toContain("Desktop only — change it in the desktop app.");
    expect(section.get('[data-testid="sandbox-host-name"]').attributes("disabled")).toBeDefined();
    expect(section.find('[data-testid="sandbox-host-add"]').exists()).toBe(false);
    expect(section.find('[data-testid="sandbox-host-remove"]').exists()).toBe(false);
  });

  test("lists host commands among what isolation does not protect", async () => {
    const without = mountSection(api, { hostCommands: [] });
    expect(without.get('[data-testid="sandbox-not-protected"]').text()).not.toContain("Host commands:");
    const withOne = mountSection(api, { hostCommands: [command] });
    expect(withOne.get('[data-testid="sandbox-not-protected"]').text()).toContain(
      "Host commands: they run outside isolation with your full rights.",
    );
  });
});
