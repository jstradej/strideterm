/**
 * Component tests for MobileInputBar — the mobile composer that bypasses the
 * xterm.js Android IME bug (xtermjs/xterm.js#3600) by composing lines in a
 * plain input and submitting it to the PTY through Transport.submitTerminal.
 */
import { describe, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import MobileInputBar from "./MobileInputBar.vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import {
  registerMobileInputBarSuiteHooks,
  mountBar,
  SESSION_ID,
  ORIGIN_WS,
  COLLAPSED_KEY,
  type AnyApi,
} from "../../../test/helpers/MobileInputBar-harness.js";

function mockScreenOrientation(initialType: string) {
  let type = initialType;
  const orientation = new EventTarget() as unknown as ScreenOrientation;
  Object.defineProperty(orientation, "type", { configurable: true, get: () => type });
  const descriptor = Object.getOwnPropertyDescriptor(window.screen, "orientation");
  Object.defineProperty(window.screen, "orientation", { configurable: true, value: orientation });
  return {
    setType(nextType: string) {
      type = nextType;
      orientation.dispatchEvent(new Event("change"));
    },
    restore() {
      if (descriptor) Object.defineProperty(window.screen, "orientation", descriptor);
      else Reflect.deleteProperty(window.screen, "orientation");
    },
  };
}

function mockPhysicalScreenSize(width: number, height: number) {
  const descriptors = new Map(
    ["orientation", "width", "height"].map((key) => [key, Object.getOwnPropertyDescriptor(window.screen, key)]),
  );
  Object.defineProperty(window.screen, "orientation", { configurable: true, value: undefined });
  Object.defineProperty(window.screen, "width", { configurable: true, value: width });
  Object.defineProperty(window.screen, "height", { configurable: true, value: height });
  return {
    restore() {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(window.screen, key, descriptor);
        else Reflect.deleteProperty(window.screen, key);
      }
    },
  };
}

describe("MobileInputBar", () => {
  registerMobileInputBarSuiteHooks();

  it("landscape types into the draft without sending, supports selection, and restores the system keyboard in portrait", async () => {
    let portrait = false;
    const screenOrientation = mockScreenOrientation("landscape-primary");
    const listeners: Array<() => void> = [];
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          get matches() {
            return query === "(orientation: portrait)" ? portrait : true;
          },
          addEventListener: (_event: string, fn: () => void) => listeners.push(fn),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const { wrapper, writeTerminal } = mountBar();
    try {
      await nextTick();
      expect(wrapper.find(".mobile-input-bar__input").exists()).toBe(false);
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      const input = wrapper.get<HTMLTextAreaElement>(".mobile-input-bar__input");
      expect(input.attributes("inputmode")).toBe("text");
      expect(wrapper.get(".mobile-input-bar").classes()).toContain("mobile-input-bar--system");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);
      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      await wrapper.get("[data-role='mobile-input-bar-keyboard-mode']").trigger("click");
      expect(input.attributes("inputmode")).toBe("none");
      await input.setValue("ac");
      input.element.setSelectionRange(1, 1);
      await wrapper
        .findAll(".compact-terminal-keyboard button")
        .find((b) => b.text() === "b")!
        .trigger("click");
      await nextTick();
      expect(input.element.value).toBe("abc");
      await wrapper.get('[aria-label="Backspace"]').trigger("click");
      await nextTick();
      expect(input.element.value).toBe("ac");
      expect(writeTerminal).not.toHaveBeenCalled();
      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      await wrapper.get("[data-role='mobile-input-bar-keyboard-mode']").trigger("click");
      expect(input.attributes("inputmode")).toBe("text");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);
      portrait = true;
      screenOrientation.setType("portrait-primary");
      listeners.forEach((fn) => fn());
      await nextTick();
      expect(wrapper.classes()).not.toContain("mobile-input-bar--landscape");
      expect(input.element.value).toBe("ac");
      expect(writeTerminal).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      media.mockRestore();
      screenOrientation.restore();
    }
  });

  it.each(["Screen Orientation API", "physical screen dimensions fallback"] as const)(
    "keeps the composer focused when the keyboard makes a portrait viewport look landscape (%s)",
    async (orientationSource) => {
      let viewportPortrait = true;
      const listeners: Array<() => void> = [];
      const media = vi.spyOn(window, "matchMedia").mockImplementation(
        (query) =>
          ({
            get matches() {
              return query === "(orientation: portrait)" ? viewportPortrait : true;
            },
            addEventListener: (_event: string, fn: () => void) => listeners.push(fn),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
      const physicalScreen =
        orientationSource === "Screen Orientation API"
          ? mockScreenOrientation("portrait-primary")
          : mockPhysicalScreenSize(393, 852);
      const { wrapper } = mountBar();
      try {
        await nextTick();
        document.body.appendChild(wrapper.element);
        const input = wrapper.get<HTMLTextAreaElement>(".mobile-input-bar__input").element;
        input.focus();
        expect(document.activeElement).toBe(input);

        // Android Chrome can resize the CSS viewport below its width while the
        // physical phone stays portrait and its text input still owns focus.
        viewportPortrait = false;
        listeners.forEach((fn) => fn());
        await nextTick();

        expect(wrapper.find(".mobile-input-bar--landscape").exists()).toBe(false);
        expect(wrapper.find(".mobile-input-bar__input").exists()).toBe(true);
        expect(document.activeElement).toBe(input);
      } finally {
        viewportPortrait = true;
        listeners.forEach((fn) => fn());
        wrapper.unmount();
        media.mockRestore();
        physicalScreen.restore();
      }
    },
  );

  it("keeps viewport orientation behavior for fine-pointer desktop layouts", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query !== "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    const { wrapper } = mountBar();
    try {
      await nextTick();
      expect(wrapper.find(".mobile-input-bar--landscape").exists()).toBe(false);
    } finally {
      wrapper.unmount();
      media.mockRestore();
      screenOrientation.restore();
    }
  });

  it("shows quick-key help on touch long-press without sending, then preserves short taps", async () => {
    vi.useFakeTimers();
    const { wrapper, writeTerminal } = mountBar();
    try {
      const escape = wrapper.get(".mobile-input-bar__key");
      const pointer = (type: string, clientX = 20, clientY = 30) => {
        const event = new Event(type, { bubbles: true });
        Object.defineProperties(event, {
          pointerType: { value: "touch" },
          pointerId: { value: 7 },
          clientX: { value: clientX },
          clientY: { value: clientY },
        });
        escape.element.dispatchEvent(event);
      };
      pointer("pointerdown");
      await vi.advanceTimersByTimeAsync(501);
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("Send Escape");
      expect(escape.attributes("aria-describedby")).toBe("mobile-input-bar-key-help");
      pointer("pointerup");
      await escape.trigger("click");
      expect(writeTerminal).not.toHaveBeenCalled();

      document.body.querySelector<HTMLButtonElement>('[aria-label="Dismiss key help"]')?.click();
      await nextTick();
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
      await escape.trigger("click");
      expect(writeTerminal).toHaveBeenCalledWith(SESSION_ID, "\x1b", ORIGIN_WS);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("cancels touch help when a finger moves and still recovers the next tap", async () => {
    vi.useFakeTimers();
    const { wrapper, writeTerminal } = mountBar();
    try {
      const escape = wrapper.get(".mobile-input-bar__key");
      const pointer = (type: string, clientX: number, clientY: number) => {
        const event = new Event(type, { bubbles: true });
        Object.defineProperties(event, {
          pointerType: { value: "touch" },
          pointerId: { value: 9 },
          clientX: { value: clientX },
          clientY: { value: clientY },
        });
        escape.element.dispatchEvent(event);
      };
      pointer("pointerdown", 20, 30);
      pointer("pointermove", 38, 30);
      await vi.advanceTimersByTimeAsync(501);
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
      pointer("pointerup", 38, 30);
      // A fresh touch clears a stale suppression even if the browser omitted
      // the swipe's synthesized click.
      pointer("pointerdown", 20, 30);
      pointer("pointerup", 20, 30);
      await escape.trigger("click");
      expect(writeTerminal).toHaveBeenCalledWith(SESSION_ID, "\x1b", ORIGIN_WS);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("opens the system input at a wide landscape viewport and preserves an explicit keyboard choice", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    const { wrapper } = mountBar();
    try {
      await nextTick();
      expect(wrapper.find(".mobile-input-bar--landscape").exists()).toBe(false);
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);

      document.documentElement.classList.add("native-session-rail");
      window.dispatchEvent(new Event("strideterm:focus-composer"));
      await flushPromises();

      expect(wrapper.find(".mobile-input-bar--system").exists()).toBe(true);
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);
      expect(wrapper.get("[data-role='mobile-input-bar-input']").attributes("inputmode")).toBe("text");

      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      await wrapper.get("[data-role='mobile-input-bar-keyboard-mode']").trigger("click");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(true);
      expect(wrapper.get("[data-role='mobile-input-bar-input']").attributes("inputmode")).toBe("none");

      window.dispatchEvent(new Event("strideterm:focus-composer"));
      await flushPromises();
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(true);
      expect(wrapper.get("[data-role='mobile-input-bar-input']").attributes("inputmode")).toBe("none");

      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      await wrapper.get("[data-role='mobile-input-bar-keyboard-mode']").trigger("click");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);
      expect(wrapper.get("[data-role='mobile-input-bar-input']").attributes("inputmode")).toBe("text");
    } finally {
      wrapper.unmount();
      document.documentElement.classList.remove("native-session-rail");
      screenOrientation.restore();
      media.mockRestore();
    }
  });

  it("keeps the native landscape composer visible without opening the keyboard on rotation", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    window.localStorage.setItem(COLLAPSED_KEY, "1");
    window.localStorage.setItem("strideterm.mobile.hideKeyboardAfterSend", "true");
    const screenOrientation = mockScreenOrientation("portrait-primary");
    const { wrapper } = mountBar();
    try {
      await nextTick();
      document.body.appendChild(wrapper.element);
      document.documentElement.classList.add("native-session-rail");
      await flushPromises();
      screenOrientation.setType("landscape-primary");
      await nextTick();

      const input = wrapper.get<HTMLTextAreaElement>(".mobile-input-bar__input").element;
      expect(wrapper.find(".mobile-input-bar--landscape").exists()).toBe(true);
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(false);
      expect(document.activeElement).not.toBe(input);
      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      expect(wrapper.text()).toContain("Hide keyboard");
      await wrapper.get(".mobile-input-bar__key--more").trigger("click");

      await wrapper.get(".mobile-input-bar__input").setValue("echo sent");
      await wrapper.get(".mobile-input-bar__row").trigger("submit");
      await nextTick();
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(false);
      expect(wrapper.find(".mobile-input-bar__input").exists()).toBe(true);
      expect(document.activeElement).not.toBe(input);

      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      await wrapper.get("[data-role='mobile-input-bar-keyboard-mode']").trigger("click");
      expect(input.inputMode).toBe("none");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(true);

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      expect(document.activeElement).toBe(input);
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(false);
      expect(input.inputMode).toBe("text");
      expect(wrapper.find(".compact-terminal-keyboard").exists()).toBe(false);
      const focusEvents: string[] = [];
      input.addEventListener("blur", () => focusEvents.push("blur"));
      input.addEventListener("focus", () => focusEvents.push("focus"));
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      expect(document.activeElement).toBe(input);
      expect(focusEvents).toEqual(["blur", "focus"]);

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: false } }));
      expect(document.activeElement).not.toBe(input);
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(false);
    } finally {
      wrapper.unmount();
      document.documentElement.classList.remove("native-session-rail");
      media.mockRestore();
      screenOrientation.restore();
    }
  });

  it("expands a collapsed native portrait composer before showing the system keyboard", async () => {
    window.localStorage.setItem(COLLAPSED_KEY, "1");
    document.documentElement.classList.add("native-session-rail");
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)" || query === "(orientation: portrait)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("portrait-primary");
    const { wrapper } = mountBar({ attachTo: document.body });
    try {
      await nextTick();
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(true);

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      const input = wrapper.get<HTMLTextAreaElement>(".mobile-input-bar__input").element;
      expect(wrapper.find(".mobile-input-bar__expand").exists()).toBe(false);
      expect(document.activeElement).toBe(input);

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: false } }));
      expect(document.activeElement).not.toBe(input);
      expect(wrapper.find(".mobile-input-bar__input").exists()).toBe(true);
    } finally {
      wrapper.unmount();
      document.documentElement.classList.remove("native-session-rail");
      screenOrientation.restore();
      media.mockRestore();
    }
  });

  it("shows fitting landscape keys in the side rail and moves every other key into the menu", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    document.documentElement.classList.add("native-session-rail");
    const workspace = document.createElement("div");
    const terminal = document.createElement("div");
    terminal.className = "workspace-pane__body--terminal";
    document.body.appendChild(workspace);
    const observerDisconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const { wrapper } = mountBar({ attachTo: workspace });
    const componentRoot = wrapper.get(".mobile-input-bar").element as HTMLElement;
    const workspaceMain = componentRoot.parentElement!;
    workspaceMain.className = "workspace-main";
    workspaceMain.append(terminal);
    const rect = (top: number, bottom: number, width: number): DOMRect =>
      ({
        x: 0,
        y: top,
        left: 0,
        top,
        right: width,
        bottom,
        width,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;
    const setRect = (element: HTMLElement, getRect: () => DOMRect) =>
      Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: getRect });
    let inset = 0;
    setRect(workspaceMain, () => rect(0, 390 - inset, inset ? 320 : 400));
    setRect(terminal, () => rect(100, 350 - inset, inset ? 316 : 296));
    setRect(componentRoot, () =>
      componentRoot.classList.contains("mobile-input-bar--rail")
        ? rect(0, 390 - inset, inset ? 320 : 400)
        : rect(342, 390, inset ? 320 : 400),
    );
    setRect(wrapper.get(".mobile-input-bar__row").element as HTMLElement, () => rect(342, 390, 400));
    try {
      await flushPromises();
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      window.dispatchEvent(new Event("resize"));
      await nextTick();
      expect(wrapper.get(".mobile-input-bar").classes()).toContain("mobile-input-bar--rail");
      expect(
        wrapper.findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)"),
      ).toHaveLength(4);

      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      const visible = wrapper
        .findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)")
        .map((button) => button.attributes("aria-label"));
      const overflow = wrapper.findAll('.mobile-input-bar__menu-item[title^="Send"]').map((button) => button.text());
      expect(visible).toEqual(["Esc", "Tab", "↑", "↓"]);
      expect(overflow).toHaveLength(12);
      expect(overflow.join(" ")).toContain("Ctrl+C");
      expect(wrapper.findAll('.mobile-input-bar__menu-item[title^="Send Ctrl+C"]')).toHaveLength(1);

      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      inset = 142;
      document.documentElement.style.setProperty("--strideterm-keyboard-bottom", "142px");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
      expect(wrapper.get(".mobile-input-bar").classes()).toContain("mobile-input-bar--rail");
      expect(
        wrapper.findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)"),
      ).toHaveLength(1);

      inset = 180;
      document.documentElement.style.setProperty("--strideterm-keyboard-bottom", "180px");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
      expect(wrapper.get(".mobile-input-bar").classes()).not.toContain("mobile-input-bar--rail");
      expect(
        wrapper.findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)"),
      ).toHaveLength(1);

      inset = 0;
      document.documentElement.style.removeProperty("--strideterm-keyboard-bottom");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
      expect(wrapper.get(".mobile-input-bar").classes()).toContain("mobile-input-bar--rail");
      expect(
        wrapper.findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)"),
      ).toHaveLength(4);
      wrapper.unmount();
      expect(observerDisconnect).toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      observerDisconnect.mockRestore();
      workspace.remove();
      document.documentElement.style.removeProperty("--strideterm-keyboard-bottom");
      document.documentElement.classList.remove("native-session-rail");
      screenOrientation.restore();
      media.mockRestore();
    }
  });

  it("runs the rail from the top of a split stage and spans the editor across the whole stage", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    document.documentElement.classList.add("native-session-rail");
    const workspace = document.createElement("div");
    document.body.appendChild(workspace);
    const { wrapper } = mountBar({ attachTo: workspace });
    const componentRoot = wrapper.get(".mobile-input-bar").element as HTMLElement;
    const workspaceMain = componentRoot.parentElement!;
    workspaceMain.className = "workspace-main";
    // Top + 2 bottom: a dashboard above, the active terminal in the right half below it.
    const stage = document.createElement("div");
    stage.className = "terminal-stage";
    const dashboard = document.createElement("article");
    dashboard.className = "workspace-pane";
    const terminalPane = document.createElement("article");
    terminalPane.className = "workspace-pane workspace-pane--active";
    const terminal = document.createElement("div");
    terminal.className = "workspace-pane__body--terminal";
    terminalPane.append(terminal);
    stage.append(dashboard, terminalPane);
    workspaceMain.append(stage);
    const rect = (left: number, top: number, right: number, bottom: number): DOMRect =>
      ({
        x: left,
        y: top,
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;
    const setRect = (element: HTMLElement, getRect: () => DOMRect) =>
      Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: getRect });
    setRect(workspaceMain, () => rect(0, 0, 1000, 700));
    setRect(stage, () => rect(10, 60, 944, 648));
    setRect(terminalPane, () => rect(480, 360, 944, 648));
    setRect(terminal, () => rect(480, 400, 944, 648));
    setRect(componentRoot, () => rect(0, 0, 1000, 700));
    setRect(wrapper.get(".mobile-input-bar__row").element as HTMLElement, () => rect(10, 652, 994, 700));
    try {
      await flushPromises();
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      await flushPromises();
      window.dispatchEvent(new Event("resize"));
      await nextTick();
      const bar = wrapper.get(".mobile-input-bar");
      expect(bar.classes()).toContain("mobile-input-bar--rail");
      const style = (bar.element as HTMLElement).style;
      expect(style.getPropertyValue("--mobile-rail-top")).toBe("60px");
      expect(style.getPropertyValue("--mobile-editor-left")).toBe("10px");
      // 60..648 is 12 rail rows: 11 keys plus ⋯, where the terminal alone (400..648) left room for 4.
      expect(
        wrapper.findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)"),
      ).toHaveLength(11);
    } finally {
      wrapper.unmount();
      workspace.remove();
      document.documentElement.classList.remove("native-session-rail");
      screenOrientation.restore();
      media.mockRestore();
    }
  });

  describe("landscape key selection", () => {
    const CANONICAL = [
      "Esc",
      "Tab",
      "⇧Tab",
      "←",
      "↑",
      "↓",
      "→",
      "^C",
      "Home",
      "End",
      "^⇤",
      "^⇥",
      "⌥↑",
      "^U",
      "^R",
      "^L",
    ];
    const cases: Array<[number, string[]]> = [
      [1, ["Esc"]],
      [2, ["Esc", "Tab"]],
      [3, ["Esc", "↑", "↓"]],
      [4, ["Esc", "Tab", "↑", "↓"]],
      [5, ["Esc", "Tab", "⇧Tab", "↑", "↓"]],
      [6, ["Esc", "Tab", "←", "↑", "↓", "→"]],
      [7, ["Esc", "Tab", "⇧Tab", "←", "↑", "↓", "→"]],
      [8, ["Esc", "Tab", "⇧Tab", "←", "↑", "↓", "→", "^C"]],
      [20, CANONICAL],
    ];

    it("keeps arrow pairs together and sends the rest to the menu in canonical order", async () => {
      const media = vi.spyOn(window, "matchMedia").mockImplementation(
        (query) =>
          ({
            matches: query === "(any-pointer: coarse)",
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
      const screenOrientation = mockScreenOrientation("landscape-primary");
      document.documentElement.classList.add("native-session-rail");
      const workspace = document.createElement("div");
      const terminal = document.createElement("div");
      terminal.className = "workspace-pane__body--terminal";
      document.body.appendChild(workspace);
      const { wrapper } = mountBar({ attachTo: workspace });
      const componentRoot = wrapper.get(".mobile-input-bar").element as HTMLElement;
      const workspaceMain = componentRoot.parentElement!;
      workspaceMain.className = "workspace-main";
      workspaceMain.append(terminal);
      const rect = (top: number, bottom: number, width: number): DOMRect =>
        ({
          x: 0,
          y: top,
          left: 0,
          top,
          right: width,
          bottom,
          width,
          height: bottom - top,
          toJSON: () => ({}),
        }) as DOMRect;
      const setRect = (element: HTMLElement, getRect: () => DOMRect) =>
        Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: getRect });
      // railHeight = min(terminal.bottom, 342 - 4) - terminal.top; capacity = floor((railHeight + 4) / 48) - 1
      let capacity = 0;
      const terminalTop = () => 338 - (48 * (capacity + 1) - 4);
      setRect(workspaceMain, () => rect(0, 390, 400));
      setRect(terminal, () => rect(terminalTop(), 350, 296));
      setRect(componentRoot, () =>
        componentRoot.classList.contains("mobile-input-bar--rail") ? rect(0, 390, 400) : rect(342, 390, 400),
      );
      setRect(wrapper.get(".mobile-input-bar__row").element as HTMLElement, () => rect(342, 390, 400));
      try {
        await flushPromises();
        window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
        await flushPromises();
        for (const [cap, expected] of cases) {
          capacity = cap;
          window.dispatchEvent(new Event("resize"));
          await nextTick();
          if (!wrapper.find(".mobile-input-bar__menu").exists()) {
            await wrapper.get(".mobile-input-bar__key--more").trigger("click");
          }
          const visible = wrapper
            .findAll(".mobile-input-bar__keys > .mobile-input-bar__key:not(.mobile-input-bar__key--more)")
            .map((button) => button.attributes("aria-label"));
          const overflow = wrapper
            .findAll('.mobile-input-bar__menu-item[title^="Send"]')
            .map((button) => button.attributes("aria-label"));
          expect(visible, `capacity ${cap}`).toEqual(expected);
          expect(overflow, `capacity ${cap} overflow`).toEqual(CANONICAL.filter((label) => !expected.includes(label)));
        }
      } finally {
        wrapper.unmount();
        workspace.remove();
        document.documentElement.classList.remove("native-session-rail");
        screenOrientation.restore();
        media.mockRestore();
      }
    });

    it("offers Paste and Attach file in the landscape menu only", async () => {
      const postMessage = vi.fn();
      (window as AnyApi).StridetermHost = { postMessage };
      const media = vi.spyOn(window, "matchMedia").mockImplementation(
        (query) =>
          ({
            matches: query === "(any-pointer: coarse)",
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
      const screenOrientation = mockScreenOrientation("landscape-primary");
      document.documentElement.classList.add("native-session-rail");
      const { wrapper } = mountBar();
      try {
        await flushPromises();
        await wrapper.get(".mobile-input-bar__key--more").trigger("click");
        const items = wrapper.findAll(".mobile-input-bar__menu-item").map((item) => item.text().replace(/\s+/g, " "));
        expect(items).toContain("📋 Paste");
        expect(items).toContain("📎 Attach file");
        await wrapper.get("[data-role='mobile-input-bar-attach-menu']").trigger("click");
        expect(JSON.parse(postMessage.mock.calls[0][0])).toMatchObject({ type: "attachment-compose" });
        expect(wrapper.find(".mobile-input-bar__menu").exists()).toBe(false);
      } finally {
        wrapper.unmount();
        document.documentElement.classList.remove("native-session-rail");
        screenOrientation.restore();
        media.mockRestore();
      }
    });

    it("keeps Paste and Attach in the row, not the menu, in portrait", async () => {
      (window as AnyApi).StridetermHost = { postMessage: vi.fn() };
      const { wrapper } = mountBar();
      await wrapper.get(".mobile-input-bar__key--more").trigger("click");
      const items = wrapper.findAll(".mobile-input-bar__menu-item").map((item) => item.text());
      expect(items.some((text) => text.includes("Paste"))).toBe(false);
      expect(items.some((text) => text.includes("Attach file"))).toBe(false);
      expect(wrapper.find("[data-role='mobile-input-bar-attach-menu']").exists()).toBe(false);
      wrapper.unmount();
    });
  });

  it("cancels pending keyboard shows on a later hide, rotation, or unmount", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    document.documentElement.classList.add("native-session-rail");
    const { wrapper } = mountBar();
    try {
      await nextTick();
      document.body.appendChild(wrapper.element);
      const input = wrapper.get<HTMLTextAreaElement>(".mobile-input-bar__input").element;

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: false } }));
      await flushPromises();
      expect(document.activeElement).not.toBe(input);

      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      screenOrientation.setType("portrait-primary");
      await flushPromises();
      expect(document.activeElement).not.toBe(input);

      screenOrientation.setType("landscape-primary");
      await nextTick();
      window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show: true } }));
      wrapper.unmount();
      await flushPromises();
      expect(document.activeElement).not.toBe(input);
    } finally {
      wrapper.unmount();
      document.documentElement.classList.remove("native-session-rail");
      media.mockRestore();
      screenOrientation.restore();
    }
  });

  it("does not switch a wide desktop with touch support into mobile landscape mode", async () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(any-pointer: coarse)" || query === "(orientation: landscape)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const screenOrientation = mockScreenOrientation("landscape-primary");
    const { wrapper } = mountBar();
    try {
      await nextTick();
      expect(wrapper.find(".mobile-input-bar--landscape").exists()).toBe(false);
    } finally {
      wrapper.unmount();
      screenOrientation.restore();
      media.mockRestore();
    }
  });

  it("optionally hides after sending and remembers the choice", async () => {
    const { wrapper, submitTerminal } = mountBar();
    await wrapper.get(".mobile-input-bar__key--more").trigger("click");
    const option = wrapper.get('[role="menuitemcheckbox"]');
    expect(option.attributes("aria-checked")).toBe("false");
    await option.trigger("click");
    expect(localStorage.getItem("strideterm.mobile.hideKeyboardAfterSend")).toBe("true");
    await wrapper.get(".mobile-input-bar__input").setValue("draft");
    await wrapper.get("form").trigger("submit");
    expect(submitTerminal).toHaveBeenCalledWith(SESSION_ID, "draft", ORIGIN_WS);
    expect(wrapper.find(".mobile-input-bar__input").exists()).toBe(false);
    wrapper.unmount();
  });

  describe("visibility gating", () => {
    it("reports keyboard availability to the native rail as tabs change", async () => {
      const postMessage = vi.fn();
      window.StridetermViewport = { postMessage };
      const { wrapper } = mountBar();
      expect(JSON.parse(postMessage.mock.calls.at(-1)![0])).toEqual({ type: "keyboard-available", available: true });
      const store = useAppStore();
      store.activeSessionId = null;
      store.activeViewId = "files:ws-a";
      await nextTick();
      expect(JSON.parse(postMessage.mock.calls.at(-1)![0])).toEqual({ type: "keyboard-available", available: false });
      wrapper.unmount();
      delete window.StridetermViewport;
    });

    it("renders nothing on a non-remote (desktop IPC) transport", () => {
      const { wrapper } = mountBar({ isRemote: false });
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(false);
    });

    it("renders nothing when the active view is not a terminal session", () => {
      const { wrapper } = mountBar({ sessionId: null });
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(false);
    });

    it("renders nothing for an unknown view even when it has no known virtual-pane prefix", () => {
      const store = useAppStore();
      store.activeViewId = "plugin:custom-pane";
      store.activeSessionId = null;
      const { wrapper } = mountBar({ sessionId: null });
      store.activeViewId = "plugin:custom-pane";
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(false);
    });

    it("renders the composer for a remote transport with an active session", () => {
      const { wrapper } = mountBar();
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(true);
      expect(wrapper.find("[data-role='mobile-input-bar-input']").exists()).toBe(true);
    });

    it("falls back to activeViewId when activeSessionId is unset (clean bootstrap)", async () => {
      // After a clean remote bootstrap only activeViewId is restored —
      // activeSessionId stays null until the user switches tabs. The bar
      // must still show and write to the active terminal view.
      const store = useAppStore();
      store.activeSessionId = null;
      store.activeViewId = SESSION_ID;
      const writeTerminal = vi.fn();
      const submitTerminal = vi.fn();
      const wrapper = mount(MobileInputBar, {
        global: { provide: { [apiKey]: { isRemote: true, writeTerminal, submitTerminal } as AnyApi } },
      });

      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(true);
      await wrapper.find("[data-role='mobile-input-bar-input']").setValue("pwd");
      await wrapper.find("form").trigger("submit");
      expect(submitTerminal).toHaveBeenCalledWith(SESSION_ID, "pwd", ORIGIN_WS);
    });

    it.each([
      "git:ws-a",
      "docker:ws-a",
      "azure:ws-a",
      "github:ws-a",
      "review:ws-a",
      "browser:ws-a:1",
      "files:ws-a",
      "task-dashboard:p1",
    ])("stays hidden when the active view is the special pane %s", (viewId) => {
      const store = useAppStore();
      store.activeSessionId = null;
      store.activeViewId = viewId;
      const wrapper = mount(MobileInputBar, {
        global: { provide: { [apiKey]: { isRemote: true, writeTerminal: vi.fn() } as AnyApi } },
      });
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(false);
    });

    it("stays hidden while the workspace grid is visible", () => {
      // With several workspaces on screen the routing target is ambiguous —
      // the bar hides rather than risk sending keystrokes to the wrong one.
      const store = useAppStore();
      store.activeSessionId = SESSION_ID;
      store.payload = {
        appState: {
          activeWorkspaceId: "ws-a",
          workspaces: [{ id: "ws-a", name: "A", panels: [], profileId: "default" }],
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [],
          workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a", null] },
          settings: {},
        },
      } as AnyApi;
      const wrapper = mount(MobileInputBar, {
        global: { provide: { [apiKey]: { isRemote: true, writeTerminal: vi.fn() } as AnyApi } },
      });
      expect(wrapper.find("[data-role='mobile-input-bar']").exists()).toBe(false);
    });
  });
});
