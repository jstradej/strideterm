import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { expect, test, vi } from "vitest";
import CommandOutputDialog from "./CommandOutputDialog.vue";
import { useAppStore } from "../../stores/app.js";
import { useTerminalStore } from "../../stores/terminal.js";
import { useNotificationStore } from "../../stores/notifications.js";

function setup() {
  setActivePinia(createPinia());
  const app = useAppStore();
  const ws = {
    id: "ws",
    kind: "terminal",
    profileId: "default",
    panels: [
      { id: "shell", command: "", title: "Shell" },
      { id: "codex", title: "Codex", command: "codex" },
    ],
  };
  app.payload = {
    appState: { activeWorkspaceId: "ws", activeProfileId: "default", workspaces: [ws], profiles: [{ id: "default" }] },
    workspace: {
      workspace: ws,
      sessions: ws.panels.map((p) => ({ sessionId: "ws:" + p.id, panelId: p.id, title: p.title, status: "running" })),
    },
  } as never;
  vi.spyOn(app, "getApi").mockReturnValue({ isRemote: false } as never);
  vi.spyOn(useNotificationStore(), "showError").mockImplementation(() => {});
  const activate = vi.spyOn(app, "activateView").mockResolvedValue(undefined);
  const terminal = useTerminalStore();
  const read = vi.spyOn(terminal, "readLastCommandOutput").mockReturnValue("failure private");
  const ready = vi.spyOn(terminal, "isBracketedPasteEnabled").mockReturnValue(true);
  const paste = vi.spyOn(terminal, "pasteToTerminal").mockReturnValue(true);
  const wrapper = mount(CommandOutputDialog, { props: { sessionId: "ws:shell", workspaceId: "ws" } });
  return { app, activate, read, ready, paste, wrapper };
}

test("pastes only edited text into a running local agent without pressing Enter", async () => {
  const { paste, activate, wrapper } = setup();
  expect(wrapper.get("textarea").element.value).toContain("failure private");
  expect(paste).not.toHaveBeenCalled();
  await wrapper.get("textarea").setValue("explain failure");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(paste).toHaveBeenCalledExactlyOnceWith("ws:codex", "explain failure");
  expect(activate).toHaveBeenCalledWith("ws:codex");
  wrapper.unmount();
});

test("refuses a stale result, unsafe paste mode or a changed workspace", async () => {
  const { app, read, ready, paste, wrapper } = setup();
  ready.mockReturnValue(false);
  await wrapper.get("form").trigger("submit");
  expect(wrapper.get('[role="alert"]').text()).toContain("safe paste");
  ready.mockReturnValue(true);
  read.mockReturnValue("new result");
  await wrapper.get("form").trigger("submit");
  expect(wrapper.get('[role="alert"]').text()).toContain("changed");
  read.mockReturnValue("failure private");
  app.isRemoteTransport = true;
  await wrapper.get("form").trigger("submit");
  expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
  expect(paste).not.toHaveBeenCalled();
  wrapper.unmount();
});
