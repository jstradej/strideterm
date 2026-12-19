import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../stores/app.js";
import { useSshStore } from "../../../stores/ssh.js";
import CommanderSourcePicker from "./CommanderSourcePicker.vue";

const workspace = {
  id: "ws",
  name: "Repository",
  profileId: "default",
  kind: "terminal",
  panels: [
    { id: "tab", title: "Server shell", launch: { kind: "ssh", sshHostId: "builtin" } },
    { id: "system-tab", title: "System shell", launch: { kind: "ssh", sshHostId: "system" } },
  ],
};

function mountPicker(showDrive = true, attachTo?: HTMLElement) {
  return mount(CommanderSourcePicker, {
    attachTo,
    props: { label: "Repository", kind: "workspace", showDrive, workspaceId: "ws" },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  useAppStore().payload = {
    workspace: { workspace, sessions: [] },
    appState: {
      workspaces: [
        workspace,
        {
          ...workspace,
          id: "another-ws",
          panels: [{ id: "other-tab", title: "Other workspace shell", launch: { kind: "ssh", sshHostId: "builtin" } }],
        },
      ],
    },
  } as never;
  useSshStore().hosts = [
    { id: "builtin", name: "Built-in server", host: "built-in.test", advanced: { launchVia: "ssh2" } },
    { id: "system", name: "System server", host: "system.test", advanced: { launchVia: "system-ssh" } },
  ] as never;
});

describe("Commander source picker", () => {
  it("only lists Built-in SSH and emits the selected existing tab target", async () => {
    const picker = mountPicker();
    await picker.get(".source__trigger").trigger("click");
    expect(picker.text()).toContain("Local drive");
    expect(picker.text()).toContain("Built-in server");
    expect(picker.text()).not.toContain("System server");
    expect(picker.text()).not.toContain("System shell");
    expect(picker.text()).not.toContain("Other workspace shell");
    await picker
      .findAll(".source__option")
      .find((button) => button.text() === "Server shell")!
      .trigger("click");
    expect(picker.emitted("choose-ssh")).toEqual([[{ workspaceId: "ws", panelId: "tab", label: "Server shell" }]]);
  });

  it("moves focus through available sources and returns focus to the trigger on Escape", async () => {
    const picker = mountPicker(true, document.body);
    const trigger = picker.get(".source__trigger");
    await trigger.trigger("click");
    const [workspaceButton, driveButton] = picker.findAll(".source__option");
    expect(document.activeElement).toBe(workspaceButton.element);
    await workspaceButton.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(driveButton.element);
    await driveButton.trigger("keydown", { key: "Escape" });
    expect(document.activeElement).toBe(trigger.element);
    expect(trigger.attributes("aria-expanded")).toBe("false");
    picker.unmount();
  });

  it("uses a backing SFTP target for saved hosts and hides an unavailable drive", async () => {
    const target = { workspaceId: "ws", panelId: "sftp-tab", label: "Built-in server" };
    const prepare = vi.spyOn(useAppStore(), "getOrCreateSftpSource").mockResolvedValue(target);
    const picker = mountPicker(false);
    await picker.get(".source__trigger").trigger("click");
    expect(picker.text()).not.toContain("Local drive");
    await picker
      .findAll(".source__option")
      .find((button) => button.text() === "Built-in server")!
      .trigger("click");
    await flushPromises();
    expect(prepare).toHaveBeenCalledWith("ws", "Built-in server", { sshHostId: "builtin" });
    expect(picker.emitted("choose-ssh")).toEqual([[target]]);
  });

  it("opens the quick connection form and routes its submitted connection to the invoking panel", async () => {
    const app = useAppStore();
    const target = { workspaceId: "ws", panelId: "new-tab", label: "New server" };
    vi.spyOn(app, "getOrCreateSftpSource").mockResolvedValue(target);
    const open = vi.spyOn(app, "openDialog");
    const picker = mountPicker();
    await picker.get(".source__trigger").trigger("click");
    await picker
      .findAll(".source__option")
      .find((button) => button.text() === "New SSH connection…")!
      .trigger("click");
    expect(open).toHaveBeenCalledWith("EditTabDialog", expect.objectContaining({ presetSshMode: "quick" }));
    const submit = open.mock.lastCall?.[1]?.onConnectFiles as (title: string, connection: unknown) => Promise<void>;
    await submit("New server", { sshInline: { host: "new.test" } });
    expect(picker.emitted("choose-ssh")).toEqual([[target]]);
  });
});
