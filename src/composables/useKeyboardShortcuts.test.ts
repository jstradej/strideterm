/**
 * `handleKeydown` is registered directly as a raw `keydown` DOM listener, so
 * any rejection from an awaited store/transport call inside it has nowhere
 * useful to go — DOM listeners don't propagate promise rejections. These
 * tests lock down the fix: the whole handler body is wrapped so a rejection
 * is caught, logged via `rlog`, and surfaced as a toast instead of vanishing
 * silently mid-keystroke.
 */
import { describe, expect, test, beforeEach, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h } from "vue";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts.js";
import { useNotificationStore } from "../stores/notifications.js";
import { useAppStore } from "../stores/app.js";
import { rlog } from "../lib/renderer-log.js";

vi.mock("../lib/renderer-log.js", () => ({
  rlog: vi.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

function buildApi(overrides: AnyApi = {}): AnyApi {
  return {
    restartTerminal: vi.fn().mockResolvedValue({}),
    ...overrides,
  };
}

function mountHarness(api: AnyApi, onQuickOpen?: () => void) {
  return mount(
    defineComponent({
      setup() {
        useKeyboardShortcuts(api, { onQuickOpen });
        return () => h("div");
      },
    }),
  );
}

function dispatchKeydown(init: KeyboardEventInit): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
}

function mountCommanderTarget() {
  const files = document.createElement("div");
  files.dataset.activeFiles = "true";
  const panel = files.appendChild(document.createElement("div"));
  panel.className = "fc";
  document.body.append(files);
  return { files, panel };
}

describe("useKeyboardShortcuts — unhandled rejection guard", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  test("double Ctrl requires two isolated taps and leaves printing alone", () => {
    const open = vi.fn();
    const wrapper = mountHarness(buildApi(), open);
    const key = (type: string, name: string, time: number, repeat = false) => {
      const event = new KeyboardEvent(type, { key: name, ctrlKey: type === "keydown", repeat, cancelable: true });
      Object.defineProperty(event, "timeStamp", { value: time });
      window.dispatchEvent(event);
      return event;
    };
    const tap = (time: number) => {
      key("keydown", "Control", time);
      key("keyup", "Control", time + 40);
    };
    tap(100);
    tap(800);
    key("keydown", "Control", 900);
    expect(key("keydown", "p", 910).defaultPrevented).toBe(false);
    key("keyup", "Control", 920);
    tap(1000);
    window.dispatchEvent(new Event("blur"));
    tap(1100);
    key("keydown", "Control", 1200, true);
    key("keyup", "Control", 1210);
    tap(1300);
    expect(open).not.toHaveBeenCalled();
    tap(1400);
    expect(open).toHaveBeenCalledOnce();
    wrapper.unmount();
  });
  test("Commander refresh never restarts the previous terminal", async () => {
    const api = buildApi();
    useAppStore().activeSessionId = "workspace-1:panel-1";
    const wrapper = mountHarness(api);
    const { files, panel } = mountCommanderTarget();
    try {
      panel.dispatchEvent(new KeyboardEvent("keydown", { key: "r", metaKey: true, bubbles: true }));
      await flushPromises();
      expect(api.restartTerminal).not.toHaveBeenCalled();
    } finally {
      files.remove();
      wrapper.unmount();
    }
  });

  test.each([
    ["PageUp", "files:prev"],
    ["PageDown", "files:next"],
  ])("Ctrl+%s switches workspace tabs from Commander", async (key, expected) => {
    const app = useAppStore();
    const panels = ["prev", "current", "next"].map((id) => ({ id, title: id, command: "__files__" }));
    app.payload = { workspace: { workspace: { id: "ws", panels }, sessions: [] } } as AnyApi;
    app.activeViewId = "files:current";
    app.activateView = vi.fn();
    const wrapper = mountHarness(buildApi());
    const { files, panel } = mountCommanderTarget();
    try {
      panel.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }));
      await flushPromises();
      expect(app.activateView).toHaveBeenCalledWith(expected);
    } finally {
      files.remove();
      wrapper.unmount();
    }
  });

  test("Ctrl+R: a rejecting api.restartTerminal() is caught and logged, not thrown", async () => {
    const api = buildApi({ restartTerminal: vi.fn().mockRejectedValue(new Error("restart failed")) });
    const appStore = useAppStore();
    appStore.activeSessionId = "workspace-1:panel-1";
    const wrapper = mountHarness(api);

    expect(() => {
      dispatchKeydown({ key: "r", ctrlKey: true });
    }).not.toThrow();

    await flushPromises();

    expect(api.restartTerminal).toHaveBeenCalledWith("workspace-1:panel-1");
    expect(rlog).toHaveBeenCalledWith(
      "error",
      "[keyboard-shortcut] handler failed",
      expect.objectContaining({ key: "r", error: "restart failed" }),
    );

    wrapper.unmount();
  });

  test("Ctrl+1: a rejecting appStore.activateWorkspaceInGrid() is caught and logged, not thrown", async () => {
    const api = buildApi();
    const appStore = useAppStore();
    appStore.payload = {
      appState: {
        workspaces: [{ id: "ws-1", name: "WS1", panels: [] }],
      },
    } as AnyApi;
    const notifications = useNotificationStore();
    const result = notifications.add({
      kind: "completed",
      title: "Finished",
      reviewable: true,
      workspaceId: "ws-1",
      viewId: "ws-1:panel",
    });
    appStore.activateWorkspaceInGrid = vi.fn().mockRejectedValue(new Error("activate failed"));
    const wrapper = mountHarness(api);

    expect(() => {
      dispatchKeydown({ code: "Digit1", ctrlKey: true });
    }).not.toThrow();

    await flushPromises();

    expect(appStore.activateWorkspaceInGrid).toHaveBeenCalledWith("ws-1");
    expect(notifications.pendingResultId("ws-1:panel")).toBe(result.id);
    expect(rlog).toHaveBeenCalledWith(
      "error",
      "[keyboard-shortcut] handler failed",
      expect.objectContaining({ code: "Digit1", error: "activate failed" }),
    );

    wrapper.unmount();
  });
});

describe("useKeyboardShortcuts — dashboard", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  const toggle = () => dispatchKeydown({ key: "H", code: "KeyH", ctrlKey: true, shiftKey: true });

  test("Ctrl+Shift+H opens the dashboard and returns", async () => {
    const wrapper = mountHarness(buildApi());
    const appStore = useAppStore();
    toggle();
    await flushPromises();
    expect(appStore.dashboardOpen).toBe(true);
    toggle();
    await flushPromises();
    expect(appStore.dashboardOpen).toBe(false);
    wrapper.unmount();
  });

  test("Ctrl+R and tab cycling leave the hidden terminal alone, Ctrl+W only leaves the dashboard", async () => {
    const api = buildApi();
    const wrapper = mountHarness(api);
    const appStore = useAppStore() as AnyApi;
    appStore.activeSessionId = "ws:panel";
    const closeTab = vi.spyOn(appStore, "closeTab");
    const activateView = vi.spyOn(appStore, "activateView");
    appStore.dashboardOpen = true;

    dispatchKeydown({ key: "r", code: "KeyR", ctrlKey: true });
    dispatchKeydown({ key: "PageDown", code: "PageDown", ctrlKey: true });
    await flushPromises();
    expect(api.restartTerminal).not.toHaveBeenCalled();
    expect(activateView).not.toHaveBeenCalled();
    expect(appStore.dashboardOpen).toBe(true);

    dispatchKeydown({ key: "w", code: "KeyW", ctrlKey: true });
    await flushPromises();
    expect(closeTab).not.toHaveBeenCalled();
    expect(appStore.dashboardOpen).toBe(false);
    wrapper.unmount();
  });
});
