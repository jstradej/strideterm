import { describe, test, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import EditTabDialog from "./EditTabDialog.vue";
import { useAppStore } from "../../stores/app.js";
import { useSshStore } from "../../stores/ssh.js";
import CustomSelect from "../common/CustomSelect.vue";
import SshKeyTransferDialog from "../ssh/SshKeyTransferDialog.vue";

beforeEach(() => {
  setActivePinia(createPinia());
});

function mountDialog(props: Record<string, unknown> = {}) {
  return mount(EditTabDialog, { props });
}

describe("EditTabDialog", () => {
  test("switching a Claude Code template to SSH keeps its command and title", async () => {
    const wrapper = mountDialog({
      mode: "new",
      title: "🤖 Claude Code",
      command: "claude --dangerously-skip-permissions",
    });
    await flushPromises();
    const sshButton = wrapper.findAll(".new-tab-kind button").find((b) => b.text().includes("SSH"));
    await sshButton!.trigger("click");
    await flushPromises();
    const commandField = wrapper.find("input[placeholder='e.g. claude'], input[placeholder='e.g. hostname']");
    expect((commandField.element as HTMLInputElement).value).toBe("claude --dangerously-skip-permissions");
    expect((wrapper.find(".title-input").element as HTMLInputElement).value).toBe("🤖 Claude Code");
  });

  test("an untouched new tab closes without a discard prompt", async () => {
    const app = useAppStore();
    const confirm = vi.spyOn(app, "confirmInApp");
    const wrapper = mountDialog({ mode: "new", title: "💻 Shell" });
    await flushPromises();
    await wrapper.get("button.button--ghost").trigger("click");
    expect(confirm).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  test("the initial snapshot is captured before SSH-store loading and does not swallow edits made while loading", async () => {
    const app = useAppStore();
    const confirm = vi.spyOn(app, "confirmInApp").mockResolvedValue(false);
    let finishLoad!: () => void;
    vi.spyOn(useSshStore(), "load").mockReturnValue(new Promise<void>((resolve) => (finishLoad = resolve)));
    const wrapper = mountDialog({ mode: "new", title: "💻 Shell" });
    await wrapper.get(".title-input").setValue("Edited during load");
    await wrapper.get("button.button--ghost").trigger("click");
    expect(confirm).toHaveBeenCalledTimes(1);
    finishLoad();
    await flushPromises();
  });

  test("a changed value prompts on cancel, but reverting it closes without a prompt", async () => {
    const app = useAppStore();
    const confirm = vi.spyOn(app, "confirmInApp").mockResolvedValue(false);
    const wrapper = mountDialog({ mode: "new", title: "💻 Shell" });
    await flushPromises();
    const title = wrapper.get(".title-input");
    await title.setValue("Temporary");
    await title.setValue("💻 Shell");
    await wrapper.get("button.button--ghost").trigger("click");
    expect(confirm).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  test("cancel asks before discarding actual edits", async () => {
    const app = useAppStore();
    const confirm = vi.spyOn(app, "confirmInApp").mockResolvedValue(false);
    const wrapper = mountDialog({ mode: "new", title: "💻 Shell" });
    await flushPromises();
    await wrapper.get(".title-input").setValue("Changed shell");
    await wrapper.get("button.button--ghost").trigger("click");
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard unsaved tab changes?" }));
    expect(wrapper.emitted("cancel")).toBeFalsy();
  });

  test("SSH tools opt-in is available only for direct Claude/Codex local launches and submits its default-off value", async () => {
    const wrapper = mountDialog({ mode: "new", title: "Claude Code" });
    await flushPromises();
    const advanced = wrapper.get(".advanced-options");
    (advanced.element as HTMLDetailsElement).open = true;
    await advanced.trigger("toggle");
    const command = wrapper.get("input[placeholder='optional boot command']");
    await command.setValue("claude");
    expect(wrapper.text()).toContain("SSH tools for this tab");
    expect((wrapper.get(".ssh-tools-toggle input").element as HTMLInputElement).checked).toBe(false);
    expect((wrapper.get(".ssh-tools-toggle input").element as HTMLInputElement).disabled).toBe(false);
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")?.[0][0]).toMatchObject({ sshMcpEnabled: false });
    wrapper.unmount();

    const unsupported = mountDialog({ mode: "new", title: "Shell" });
    await flushPromises();
    (unsupported.get(".advanced-options").element as HTMLDetailsElement).open = true;
    await unsupported.get(".advanced-options").trigger("toggle");
    await unsupported.get("input[placeholder='optional boot command']").setValue("npm run dev");
    expect(unsupported.text()).toContain("SSH tools for this tab");
    expect((unsupported.get(".ssh-tools-toggle input").element as HTMLInputElement).disabled).toBe(true);
    expect(unsupported.text()).toContain("Set Command to claude or codex to enable SSH tools.");
  });

  test("SSH tools hint says when the workspace setting already covers the tab", async () => {
    const wrapper = mountDialog({
      mode: "edit",
      title: "Claude Code",
      command: "claude",
      workspaceSshMcpEnabled: true,
    });
    await flushPromises();
    expect(wrapper.text()).toContain("On for every agent tab through the workspace setting");
    const input = wrapper.get(".ssh-tools-toggle input").element as HTMLInputElement;
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")?.[0]?.[0]).toMatchObject({ sshMcpEnabled: false });
  });

  test("SSH tools explain and disable the option for WSL and hide it in remote sessions", async () => {
    const local = mountDialog({ mode: "new", title: "Claude Code", command: "claude" });
    await flushPromises();
    (local.get(".advanced-options").element as HTMLDetailsElement).open = true;
    await local.get(".advanced-options").trigger("toggle");
    await local.get(".run-wsl-toggle input").setValue(true);
    expect((local.get(".ssh-tools-toggle input").element as HTMLInputElement).disabled).toBe(true);
    expect(local.text()).toContain("Available for local Claude Code / Codex tabs; WSL is not supported yet.");
    local.unmount();

    useAppStore().isRemoteTransport = true;
    const remote = mountDialog({ mode: "new", title: "Claude Code", command: "claude" });
    await flushPromises();
    (remote.get(".advanced-options").element as HTMLDetailsElement).open = true;
    await remote.get(".advanced-options").trigger("toggle");
    expect(remote.text()).not.toContain("SSH tools for this tab");
  });

  test("remote editing preserves an existing opt-in without exposing controls, and remote creation defaults off", async () => {
    const app = useAppStore();
    app.isRemoteTransport = true;
    const existing = mountDialog({ mode: "edit", title: "Claude Code", command: "claude", sshMcpEnabled: true });
    await flushPromises();
    expect(existing.text()).not.toContain("SSH tools for this tab");
    await existing.get(".title-input").setValue("Remote edit");
    await existing.get("form").trigger("submit");
    expect(existing.emitted("submit")?.[0][0]).toMatchObject({ sshMcpEnabled: true });

    const created = mountDialog({ mode: "new", title: "Claude Code", command: "claude" });
    await flushPromises();
    await created.get("form").trigger("submit");
    expect(created.text()).not.toContain("SSH tools for this tab");
    expect(created.emitted("submit")?.[0][0]).toMatchObject({ sshMcpEnabled: false });
  });

  test("SSH tools opt-in is submitted only when selected for a supported local launch", async () => {
    const wrapper = mountDialog({ mode: "new", title: "Claude Code" });
    await flushPromises();
    (wrapper.get(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.get(".advanced-options").trigger("toggle");
    await wrapper.get("input[placeholder='optional boot command']").setValue("codex --full-auto");
    await wrapper.get(".ssh-tools-toggle input").setValue(true);
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")?.[0][0]).toMatchObject({ sshMcpEnabled: true });
  });

  test("a checked opt-in blocks unsupported command changes until explicitly turned off", async () => {
    const wrapper = mountDialog({ mode: "edit", title: "Claude Code", command: "claude", sshMcpEnabled: true });
    await flushPromises();
    await wrapper.get("input[placeholder='optional boot command']").setValue("npm run dev");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")).toBeFalsy();
    expect(wrapper.text()).toContain("SSH tools require a direct local Claude Code or Codex command.");

    await wrapper.get(".ssh-tools-toggle input").setValue(false);
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("submit")?.[0][0]).toMatchObject({ sshMcpEnabled: false });
  });

  test("custom launch configuration explains why SSH tools are unavailable", async () => {
    const wrapper = mountDialog({ mode: "edit", title: "Claude Code", command: "claude", hasCustomLaunch: true });
    await flushPromises();
    (wrapper.get(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.get(".advanced-options").trigger("toggle");
    expect((wrapper.get(".ssh-tools-toggle input").element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.text()).toContain("Custom launch settings are not supported.");
  });

  test("new local shell tab: typing a plain command and submitting emits it verbatim", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.find(".title-input").setValue("My Shell");
    // The default command field stays visible outside Advanced.
    await wrapper.find(".edit-tab-dialog__form input[placeholder='optional boot command']").setValue("htop");
    await wrapper.find("form").trigger("submit");
    const submitted = wrapper.emitted("submit");
    expect(submitted).toBeTruthy();
    expect(submitted![0][0]).toMatchObject({ title: "My Shell", command: "htop" });
  });

  test("quick-connect test uses current details, omits the startup command, and does not save a host", async () => {
    const app = useAppStore();
    const openSubDialog = vi.spyOn(app, "openSubDialog");
    const saveHost = vi.fn();
    useSshStore().saveHost = saveHost;
    const wrapper = mountDialog({ mode: "new", presetTabType: "ssh", presetSshMode: "quick" });
    await flushPromises();
    await wrapper.find('input[placeholder="bastion.example.com"]').setValue("test.example.com");
    await wrapper.find('input[placeholder="e.g. hostname"]').setValue("should-not-run");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");

    expect(saveHost).not.toHaveBeenCalled();
    expect(openSubDialog).toHaveBeenCalledWith(
      "SshConnectionTestDialog",
      expect.objectContaining({ draft: expect.objectContaining({ host: "test.example.com" }) }),
    );
    const props = openSubDialog.mock.calls[0][1] as { draft: Record<string, unknown> };
    expect((props.draft.advanced as Record<string, unknown>).command).toBeUndefined();
    expect(wrapper.emitted("cancel")).toBeFalsy();
    wrapper.unmount();
  });

  test("SSH target stays visible outside Advanced while local settings remain disclosed", async () => {
    const ssh = mountDialog({ mode: "new", presetTabType: "ssh", presetSshMode: "quick" });
    await flushPromises();
    expect(ssh.find(".ssh-connection-content").exists()).toBe(true);
    expect(ssh.find(".advanced-options").exists()).toBe(false);
    expect(ssh.find('input[placeholder="bastion.example.com"]').exists()).toBe(true);
    expect(ssh.find(".quick-advanced summary").text()).toBe("Advanced connection options");
    ssh.unmount();

    const local = mountDialog({ mode: "new" });
    await flushPromises();
    expect(local.find(".advanced-options summary").text()).toContain("Advanced");
    expect(local.find(".ssh-connection-content").exists()).toBe(false);
  });

  test("Advanced has the WSL checkbox while the basic command stays visible", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.find(".title-input").setValue("WSL tab");
    (wrapper.find(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.find(".advanced-options").element.dispatchEvent(new Event("toggle"));
    await flushPromises();
    expect(wrapper.find(".advanced-options").attributes("open")).toBeDefined();
    expect(wrapper.text()).toContain("SSH");
    expect(wrapper.text()).toContain("Run in WSL");
    expect(wrapper.findAll('[aria-label="Launch mode"]')).toHaveLength(0);
    expect(wrapper.find("input[placeholder='optional boot command']").exists()).toBe(true);
    expect(wrapper.find(".advanced-options .run-wsl-toggle input").exists()).toBe(true);
  });

  test("selecting WSL wraps the basic command only when submitting", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.find(".title-input").setValue("WSL tab");
    const basicCommand = wrapper.find("input[placeholder='optional boot command']");
    await basicCommand.setValue("claude");
    expect((basicCommand.element as HTMLInputElement).value).toBe("claude");
    (wrapper.find(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.find(".advanced-options").element.dispatchEvent(new Event("toggle"));
    await wrapper.find(".run-wsl-toggle input").setValue(true);
    await wrapper.find("input[placeholder='/home/you']").setValue("/home/me");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("submit")![0][0]).toMatchObject({
      command: 'wsl -- bash -lic "cd /home/me && claude; exec bash"',
    });
  });

  test("turning WSL off submits the preserved inner command", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.find(".title-input").setValue("Shell tab");
    const basicCommand = wrapper.find("input[placeholder='optional boot command']");
    await basicCommand.setValue("npm run dev");
    (wrapper.find(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.find(".advanced-options").element.dispatchEvent(new Event("toggle"));
    const toggle = wrapper.find(".run-wsl-toggle input");
    await toggle.setValue(true);
    await wrapper.find("input[placeholder='/home/you']").setValue("/work");
    await toggle.setValue(false);
    expect((basicCommand.element as HTMLInputElement).value).toBe("npm run dev");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("submit")![0][0]).toMatchObject({ command: "npm run dev" });
  });

  test("an empty command still opens a WSL shell", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.find(".title-input").setValue("WSL shell");
    (wrapper.find(".advanced-options").element as HTMLDetailsElement).open = true;
    await wrapper.find(".advanced-options").element.dispatchEvent(new Event("toggle"));
    await wrapper.find(".run-wsl-toggle input").setValue(true);
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("submit")![0][0]).toMatchObject({ command: 'wsl -- bash -lic "exec bash"' });
  });

  test("editing a WSL tab (preset wsl wrapper command) re-opens with structured fields pre-filled", async () => {
    const wrapper = mountDialog({
      mode: "edit",
      title: "Existing WSL tab",
      command: `wsl -d Ubuntu-22.04 -- bash -lic "cd /home/me && claude; exec bash"`,
    });
    await flushPromises();
    expect(wrapper.find(".launch-environment-field").exists()).toBe(false);
    expect((wrapper.find("input[placeholder='optional boot command']").element as HTMLInputElement).value).toBe(
      "claude",
    );
    const cwdInput = wrapper.find("input[placeholder='/home/you']");
    expect((cwdInput.element as HTMLInputElement).value).toBe("/home/me");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("submit")![0][0]).toMatchObject({
      command: `wsl -d Ubuntu-22.04 -- bash -lic "cd /home/me && claude; exec bash"`,
    });
  });

  test("unsupported raw WSL presets remain intact and do not show misleading fields", async () => {
    const raw = "wsl --distribution Ubuntu --user root -- bash -lc 'custom setup'";
    const wrapper = mountDialog({ mode: "edit", title: "Custom WSL", command: raw });
    await flushPromises();
    expect((wrapper.find("input[placeholder='optional boot command']").element as HTMLInputElement).value).toBe(raw);
    expect(wrapper.find(".advanced-fields").exists()).toBe(false);
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("submit")![0][0]).toMatchObject({ command: raw });
  });

  test("connection method help opens on focus and click, then Escape dismisses it", async () => {
    const wrapper = mountDialog({ mode: "new" });
    await flushPromises();
    await wrapper.get('[aria-label="New tab type"] button:nth-child(2)').trigger("click");
    const help = wrapper.get('[aria-label="Connection method help"]');
    await help.trigger("focus");
    const describedBy = help.attributes("aria-describedby");
    if (!describedBy) throw new Error("Expected the help button to reference its tooltip");
    const tooltip = document.getElementById(describedBy)!;
    expect(tooltip.getAttribute("data-open")).toBe("true");
    await help.trigger("click");
    expect(tooltip.getAttribute("data-open")).toBe("true");
    await help.trigger("keydown", { key: "Escape" });
    expect(tooltip.getAttribute("data-open")).toBe("false");
  });

  test("icon picker replaces the leading emoji in the title", async () => {
    const wrapper = mountDialog({ mode: "new", title: "\u{1F4BB} Shell" });
    await flushPromises();
    await wrapper.find(".icon-btn").trigger("click");
    const iconButtons = wrapper.findAll(".icon-picker__btn");
    await iconButtons[0].trigger("click"); // first BADGE_ICONS entry
    const titleInput = wrapper.find(".title-input").element as HTMLInputElement;
    expect(titleInput.value.startsWith("Shell")).toBe(false);
    expect(titleInput.value.endsWith("Shell")).toBe(true);
  });

  test("toggling from Local to SSH clears the command field", async () => {
    const wrapper = mountDialog({ mode: "new", command: "htop" });
    await flushPromises();
    const sshTab = wrapper.get('[aria-label="New tab type"] button:nth-child(2)');
    await sshTab.trigger("click");
    expect(wrapper.find(".edit-tab-dialog__form").text()).not.toContain("htop");
  });

  test("a new SSH tab to a saved host starts in the remote directory typed for it", async () => {
    const ssh = useSshStore();
    vi.spyOn(ssh, "load").mockResolvedValue(undefined as never);
    ssh.hosts = [{ id: "host-mini", host: "mini.local", name: "mini" }] as never;
    const app = useAppStore();
    app.payload = {
      workspace: { workspace: { id: "ws", kind: "terminal", profileId: "default", panels: [] }, sessions: [] },
    } as never;
    const quickAdd = vi.spyOn(app, "quickAddTemplateTab").mockResolvedValue(undefined);
    const wrapper = mountDialog({ mode: "new", presetTabType: "ssh", title: "mini", presetSshHostId: "host-mini" });
    await flushPromises();
    await wrapper.find('[data-testid="ssh-remote-cwd"]').setValue(" ~/projects/app ");
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(quickAdd).toHaveBeenCalledWith("", "mini", "", {
      kind: "ssh",
      sshHostId: "host-mini",
      remoteCwd: "~/projects/app",
    });
  });

  test("creates a saved-host tmux tab with an exact read-only target and no startup command", async () => {
    useSshStore().hosts = [{ id: "host-mini", host: "mini.local", name: "mini" }] as never;
    const app = useAppStore();
    app.payload = {
      workspace: { workspace: { id: "ws", kind: "terminal", profileId: "default", panels: [] }, sessions: [] },
    } as never;
    const quickAdd = vi.spyOn(app, "quickAddTemplateTab").mockResolvedValue(undefined);
    const wrapper = mountDialog({
      mode: "new",
      presetTabType: "ssh",
      presetSshTmux: true,
      title: "Build session",
      command: "claude",
      remoteCwd: "~/project",
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="ssh-remote-cwd"]').exists()).toBe(false);
    await wrapper.get('[data-testid="tmux-session-name"]').setValue(" shared session ");
    await wrapper
      .findAllComponents(CustomSelect)
      .find((select) => select.element.closest(".tmux-fields"))!
      .setValue("read-only");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(quickAdd).toHaveBeenCalledWith("", "Build session", "", {
      kind: "ssh",
      sshHostId: "host-mini",
      tmux: { name: " shared session ", readOnly: true },
    });
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  test("submits a Commander connection using Built-in SSH without opening a shell", async () => {
    const app = useAppStore();
    app.payload = {
      appState: { settings: { ssh: { defaultLaunchVia: "system-ssh" } } },
      workspace: { workspace: { id: "ws", kind: "terminal", profileId: "default", panels: [] }, sessions: [] },
    } as never;
    const quickAdd = vi.spyOn(app, "quickAddTemplateTab").mockResolvedValue(undefined);
    const onConnectFiles = vi.fn(async () => {});
    const wrapper = mountDialog({ mode: "new", presetTabType: "ssh", presetSshMode: "quick", onConnectFiles });
    await flushPromises();
    expect(wrapper.text()).not.toContain("Connection method");
    expect(wrapper.find('[data-testid="tmux-attach"]').exists()).toBe(false);
    await wrapper.get('input[placeholder="bastion.example.com"]').setValue("server.example.com");
    await wrapper.get('input[placeholder="alice"]').setValue("operator");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(onConnectFiles).toHaveBeenCalledWith(expect.stringContaining("server.example.com"), {
      sshInline: expect.objectContaining({ host: "server.example.com", advanced: { launchVia: "ssh2" } }),
    });
    expect(quickAdd).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  test("offers manual tmux attachment from Quick connect", async () => {
    const app = useAppStore();
    app.payload = {
      workspace: { workspace: { id: "ws", kind: "terminal", profileId: "default", panels: [] }, sessions: [] },
    } as never;
    const quickAdd = vi.spyOn(app, "quickAddTemplateTab").mockResolvedValue(undefined);
    const wrapper = mountDialog({ mode: "new", presetTabType: "ssh", presetSshMode: "quick" });
    await flushPromises();
    await wrapper.get('input[placeholder="bastion.example.com"]').setValue("my-alias");
    await wrapper.get('[data-testid="tmux-attach"]').setValue(true);
    await wrapper.get('[data-testid="tmux-session-name"]').setValue("development");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(quickAdd).toHaveBeenCalledWith("", "development", "", {
      kind: "ssh",
      sshInline: expect.objectContaining({ host: "my-alias" }),
      tmux: { name: "development" },
    });
    wrapper.unmount();
  });

  test("updates a suggested title when the session changes and preserves the user's title", async () => {
    useSshStore().hosts = [{ id: "host-mini", host: "mini.local", name: "mini" }] as never;
    const wrapper = mountDialog({ mode: "new", presetTabType: "ssh", presetSshTmux: true });
    await flushPromises();
    const title = wrapper.get<HTMLInputElement>(".title-input");
    const sessionName = wrapper.get('[data-testid="tmux-session-name"]');
    expect(title.element.value).toBe("🌐 mini");
    await sessionName.setValue(" first session ");
    expect(title.element.value).toBe("first session");
    await sessionName.setValue("second session");
    expect(title.element.value).toBe("second session");

    await title.setValue("🌐 My named tab");
    await sessionName.setValue("third session");
    expect(title.element.value).toBe("🌐 My named tab");
    wrapper.unmount();
  });

  describe("editing an SSH tab", () => {
    test("preloads the tmux attachment and lets the user switch the tab back to a shell", async () => {
      const wrapper = mountDialog({ sshTab: true, title: "Build", tmux: { name: "build", readOnly: true } });
      await flushPromises();
      expect(wrapper.get<HTMLInputElement>('[data-testid="tmux-session-name"]').element.value).toBe("build");
      const access = wrapper.findAllComponents(CustomSelect).find((select) => select.element.closest(".tmux-fields"))!;
      expect((access.props() as unknown as { modelValue: unknown }).modelValue).toBe("read-only");
      await wrapper.get('[data-testid="tmux-attach"]').setValue(false);
      await wrapper.get("input[placeholder='e.g. claude']").setValue("hostname");
      await wrapper.get("form").trigger("submit");
      const payload = wrapper.emitted("submit")?.[0][0];
      expect(payload).toMatchObject({ command: "hostname" });
      expect(payload).not.toHaveProperty("tmux");
      wrapper.unmount();
    });

    test("shows the Startup command and no local-only Advanced section, and submits the plain command", async () => {
      const wrapper = mountDialog({ mode: "edit", sshTab: true, title: "mini", command: "claude" });
      await flushPromises();
      expect(wrapper.text()).toContain("Startup command");
      expect((wrapper.find("input[placeholder='e.g. claude']").element as HTMLInputElement).value).toBe("claude");
      expect(wrapper.find(".advanced-options").exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Run in WSL");
      expect(wrapper.text()).not.toContain("SSH tools for this tab");

      await wrapper.find("input[placeholder='e.g. claude']").setValue("tmux attach");
      await wrapper.find("form").trigger("submit");
      expect(wrapper.emitted("submit")![0][0]).toMatchObject({ title: "mini", command: "tmux attach" });
    });

    test("edits the tab's remote directory", async () => {
      const wrapper = mountDialog({ mode: "edit", sshTab: true, title: "mini", command: "", remoteCwd: "~/old" });
      await flushPromises();
      const input = wrapper.find('[data-testid="ssh-remote-cwd"]');
      expect((input.element as HTMLInputElement).value).toBe("~/old");
      await input.setValue("~/projects/app");
      await wrapper.find("form").trigger("submit");
      expect(wrapper.emitted("submit")![0][0]).toMatchObject({ remoteCwd: "~/projects/app" });
    });

    test("a command starting with wsl is not unwrapped or wrapped", async () => {
      const wrapper = mountDialog({ mode: "edit", sshTab: true, title: "mini", command: "wsl -- ls" });
      await flushPromises();
      await wrapper.find("form").trigger("submit");
      expect(wrapper.emitted("submit")![0][0]).toMatchObject({ command: "wsl -- ls" });
    });
  });

  describe("quick connect key authentication", () => {
    const prop = (w: { props: () => unknown }, name: string) => (w.props() as Record<string, unknown>)[name];
    const key = { id: "k1", label: "My key", publicKey: "ssh-ed25519 AAAA test" };
    function setup(opts: { agent: boolean; keys: unknown[] }) {
      const ssh = useSshStore();
      vi.spyOn(ssh, "load").mockResolvedValue(undefined as never);
      ssh.capabilities = {
        openSshAgent: opts.agent,
        systemSsh: true,
        permissions: { canManageHosts: true },
      } as never;
      ssh.keys = opts.keys as never;
      return { ssh, app: useAppStore() };
    }
    const mountRaw = () =>
      mount(EditTabDialog, {
        props: { mode: "new", presetTabType: "ssh", presetSshMode: "quick" },
        global: { stubs: { SshKeyTransferDialog: true } },
      });
    const mountQuick = async () => {
      const wrapper = mountRaw();
      await flushPromises();
      wrapper
        .findAllComponents(CustomSelect)
        .find((c) => (prop(c, "options") as { value: string }[]).some((o) => o.value === "ssh2"))!
        .vm.$emit("update:modelValue", "ssh2");
      await flushPromises();
      return wrapper;
    };
    const selectWith = (wrapper: ReturnType<typeof mountRaw>, value: string) =>
      wrapper
        .findAllComponents(CustomSelect)
        .find((c) => (prop(c, "options") as { value: string }[]).some((o) => o.value === value))!;

    test("Saved key stays selectable with no keys and is the default when the agent is unavailable", async () => {
      setup({ agent: false, keys: [] });
      const app = useAppStore();
      app.openSshKeyImportDialog = vi.fn() as never;
      const wrapper = await mountQuick();
      const auth = selectWith(wrapper, "publickey");
      const saved = (prop(auth, "options") as { value: string; label: string; disabled?: boolean }[]).find(
        (o) => o.value === "publickey",
      )!;
      expect(saved.disabled).toBeFalsy();
      expect(saved.label).toBe("Saved key — import or generate one");
      expect(prop(auth, "modelValue")).toBe("publickey");
      expect(wrapper.text()).toContain("Generate…");
    });

    test("the automatic switch to Saved key is not an unsaved change", async () => {
      const { app } = setup({ agent: false, keys: [] });
      const confirm = vi.spyOn(app, "confirmInApp");
      const wrapper = mountRaw();
      await flushPromises();
      await wrapper
        .findAll("button")
        .find((b) => b.text() === "Cancel")!
        .trigger("click");
      expect(confirm).not.toHaveBeenCalled();
      expect(wrapper.emitted("cancel")).toHaveLength(1);
    });

    test("an available agent keeps the agent default", async () => {
      setup({ agent: true, keys: [key] });
      const wrapper = await mountQuick();
      expect(prop(selectWith(wrapper, "publickey"), "modelValue")).toBe("agent");
    });

    test("Generate selects the new key through the callback", async () => {
      const { app } = setup({ agent: false, keys: [] });
      const generate = vi.fn();
      app.openSshKeyGenerateDialog = generate as never;
      const wrapper = await mountQuick();
      await wrapper
        .findAll("button")
        .find((b) => b.text() === "Generate…")!
        .trigger("click");
      expect(generate).toHaveBeenCalledWith(expect.any(Function), "Back to New tab");
      useSshStore().keys = [key] as never;
      generate.mock.calls[0][0]({ key: { id: "k1" } });
      await flushPromises();
      expect(prop(selectWith(wrapper, "publickey"), "modelValue")).toBe("publickey");
      expect(wrapper.findAllComponents(CustomSelect).some((c) => prop(c, "modelValue") === "k1")).toBe(true);
    });

    test("Transfer public key is disabled until host, user and key are set, then passes the draft", async () => {
      setup({ agent: false, keys: [key] });
      const wrapper = await mountQuick();
      const transfer = () => wrapper.findAll("button").find((b) => b.text() === "Transfer public key…")!;
      expect(transfer().attributes("disabled")).toBeDefined();
      expect(transfer().attributes("title")).toBe("Enter the server address or SSH alias first.");
      await wrapper.get("input[placeholder='bastion.example.com']").setValue(" host.example.com ");
      expect(transfer().attributes("title")).toBe("Enter the remote username before transferring a key.");
      await wrapper.get("input[placeholder='alice']").setValue("root");
      expect(transfer().attributes("title")).toBe("Select or generate a key stored in strIDEterm first.");
      selectWith(wrapper, "k1").vm.$emit("update:modelValue", "k1");
      await flushPromises();
      expect(transfer().attributes("disabled")).toBeUndefined();
      await transfer().trigger("click");
      await flushPromises();
      const dialog = wrapper.findComponent(SshKeyTransferDialog);
      expect(dialog.exists()).toBe(true);
      expect(prop(dialog, "keyId")).toBe("k1");
      expect(prop(dialog, "draft")).toMatchObject({
        host: "host.example.com",
        username: "root",
        auth: { methods: ["publickey"], keyRef: "k1" },
      });
    });
  });
});
