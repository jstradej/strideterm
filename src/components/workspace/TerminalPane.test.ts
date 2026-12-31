import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const controllerOptions = vi.hoisted(() => ({ outputSessions: null as Set<string> | null }));
vi.mock("../../app/terminal-controller.js", () => ({
  createTerminalController: (options: { outputSessions: Set<string> }) => {
    controllerOptions.outputSessions = options.outputSessions;
    return {
      attachTerminalPane: vi.fn(),
      detachTerminalPane: vi.fn(),
      syncTheme: vi.fn(),
      syncFontSize: vi.fn(),
      scheduleAllVisibleResize: vi.fn(),
      syncRemoteFocus: vi.fn(),
    };
  },
}));
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { setActivePinia, createPinia } from "pinia";
import type { TerminalView } from "../../app/terminal-controller.js";
import TerminalAppScroll from "./TerminalAppScroll.vue";
import TerminalPane from "./TerminalPane.vue";
import { useTerminalStore } from "../../stores/terminal.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

const SESSION_ID = "ws-a:panel-shell";
const COARSE = "(any-pointer: coarse)";

// useIsNarrow seeds its shared refs at import time and re-reads matchMedia in
// onMounted, so the media-query override only reaches the DOM on the next tick.
async function mountPane(textSelectionInMenu = false): Promise<VueWrapper> {
  const wrapper = mount(TerminalPane, {
    props: { sessionId: SESSION_ID, textSelectionInMenu },
    attachTo: document.body,
  });
  await nextTick();
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("TerminalPane select-text control", () => {
  it("is offered on touchscreens when the pane has no selection menu", async () => {
    globalThis.setMatchMediaResult(COARSE, true);
    const wrapper = await mountPane();

    expect(wrapper.find("[data-role='terminal-select-text']").exists()).toBe(true);
  });

  it("keeps the terminal output clear when Select text is available in the tab menu", async () => {
    globalThis.setMatchMediaResult(COARSE, true);
    const wrapper = await mountPane(true);

    expect(wrapper.find("[data-role='terminal-select-text']").exists()).toBe(false);
  });

  it("stays out of the way on a pointer-only machine", async () => {
    globalThis.setMatchMediaResult(COARSE, false);
    const wrapper = await mountPane();

    expect(wrapper.find("[data-role='terminal-select-text']").exists()).toBe(false);
  });

  it("opens the panel for this pane's own session", async () => {
    globalThis.setMatchMediaResult(COARSE, true);
    const termStore = useTerminalStore();
    const request = vi.spyOn(termStore, "requestTextSelection").mockReturnValue(true);
    const wrapper = await mountPane();

    await wrapper.find("[data-role='terminal-select-text']").trigger("click");

    expect(request).toHaveBeenCalledWith(SESSION_ID);
  });

  it("carries a label a screen reader can announce", async () => {
    globalThis.setMatchMediaResult(COARSE, true);
    const wrapper = await mountPane();

    const button = wrapper.find("[data-role='terminal-select-text']");
    expect(button.attributes("aria-label")).toBe("Select text from this terminal");
    expect(button.attributes("title")).toContain("Long-pressing the terminal does the same");
  });
});

describe("TerminalPane starting indicator", () => {
  function initStore() {
    const termStore = useTerminalStore();
    termStore.init(
      { isRemote: false, onTerminalData: vi.fn(), onTerminalReplay: vi.fn(), onTerminalExit: vi.fn() } as AnyApi,
      {},
      { getActiveSessionId: () => null, getOverlay: () => null, getPayload: () => null },
    );
  }

  async function mountStarting(startingAllowed: boolean): Promise<VueWrapper> {
    const wrapper = mount(TerminalPane, {
      props: { sessionId: SESSION_ID, startingAllowed },
      attachTo: document.body,
    });
    await nextTick();
    return wrapper;
  }

  it("shows a spinner while a running session has produced no output, then hides it", async () => {
    initStore();
    const wrapper = await mountStarting(true);
    expect(wrapper.find("[data-role='terminal-starting']").text()).toContain("Starting");

    controllerOptions.outputSessions!.add(SESSION_ID);
    await nextTick();
    expect(wrapper.find("[data-role='terminal-starting']").exists()).toBe(false);
  });

  it("stays hidden for a session that is not running", async () => {
    initStore();
    const wrapper = await mountStarting(false);
    expect(wrapper.find("[data-role='terminal-starting']").exists()).toBe(false);
  });
});

describe("TerminalPane jump to bottom", () => {
  const selector = 'button[aria-label="Jump to bottom"]';

  function terminalEvent() {
    const listeners = new Set<() => void>();
    return {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
      emit: () => listeners.forEach((listener) => listener()),
      listeners,
    };
  }

  function terminal(viewportY: number) {
    const active = { type: "normal", baseY: 10, viewportY };
    const scroll = terminalEvent();
    const resize = terminalEvent();
    const parsed = terminalEvent();
    const bufferChange = terminalEvent();
    const scrollToBottom = vi.fn(() => {
      active.viewportY = active.baseY;
      scroll.emit();
    });
    const term = {
      buffer: { active, onBufferChange: bufferChange.subscribe },
      onScroll: scroll.subscribe,
      onWriteParsed: parsed.subscribe,
      onResize: resize.subscribe,
      scrollToBottom,
    };
    return { view: { term } as unknown as TerminalView, active, scroll, resize, parsed, bufferChange, scrollToBottom };
  }

  it("tracks scrollback, buffer switches and resizes, jumping only on request", async () => {
    const t = terminal(10);
    vi.spyOn(useTerminalStore(), "attachTerminalPane").mockReturnValue(t.view);
    const wrapper = await mountPane();
    expect(wrapper.find(selector).exists()).toBe(false);

    t.active.viewportY = 3;
    t.scroll.emit();
    await nextTick();
    expect(wrapper.find(selector).exists()).toBe(true);
    t.active.type = "alternate";
    t.bufferChange.emit();
    await nextTick();
    expect(wrapper.find(selector).exists()).toBe(false);

    t.active.type = "normal";
    t.active.baseY = 3;
    t.bufferChange.emit();
    await nextTick();
    expect(wrapper.find(selector).exists()).toBe(false);
    t.active.baseY = 8;
    t.resize.emit();
    await nextTick();
    expect(t.scrollToBottom).not.toHaveBeenCalled();
    await wrapper.get(selector).trigger("click");
    expect(t.scrollToBottom).toHaveBeenCalledOnce();
    expect(wrapper.find(selector).exists()).toBe(false);
    wrapper.unmount();
  });

  it("restores each session's scroll state and releases its listeners on detach", async () => {
    const first = terminal(3);
    const second = terminal(10);
    vi.spyOn(useTerminalStore(), "attachTerminalPane").mockReturnValueOnce(first.view).mockReturnValueOnce(second.view);
    const wrapper = await mountPane();
    expect(wrapper.find(selector).exists()).toBe(true);
    await wrapper.setProps({ sessionId: "ws-b:panel-shell" });
    await nextTick();
    expect(wrapper.find(selector).exists()).toBe(false);
    wrapper.unmount();
    for (const t of [first, second]) {
      for (const event of [t.scroll, t.resize, t.parsed, t.bufferChange]) {
        expect(event.listeners.size).toBe(0);
      }
    }
  });
});

describe("TerminalAppScroll", () => {
  it("keeps fine control near the center and accelerates in both directions", async () => {
    vi.useFakeTimers();
    const scroll = vi.fn();
    const wrapper = mount(TerminalAppScroll, { props: { onScrollApp: scroll } });
    try {
      const slider = wrapper.get("input");
      for (const speed of [10, 50, -50, -100]) {
        slider.element.value = String(speed);
        await slider.trigger("input");
        await slider.trigger("pointerup");
      }
      expect(scroll.mock.calls).toEqual([[-1], [-6], [6], [16]]);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("accumulates fine wheel movement, resets on reversal and bounds large deltas", async () => {
    const scroll = vi.fn();
    const wrapper = mount(TerminalAppScroll, { props: { onScrollApp: scroll } });
    const slider = wrapper.get("input");
    await slider.trigger("wheel", { deltaY: 15 });
    await slider.trigger("wheel", { deltaY: -10 });
    expect(scroll).not.toHaveBeenCalled();
    await slider.trigger("wheel", { deltaY: -10 });
    await slider.trigger("wheel", { deltaY: 120 });
    await slider.trigger("wheel", { deltaY: -3, deltaMode: WheelEvent.DOM_DELTA_LINE });
    await slider.trigger("wheel", { deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_PAGE });
    await slider.trigger("wheel", { deltaY: -5000 });
    await slider.trigger("wheel", { deltaY: 120, ctrlKey: true });
    await slider.trigger("wheel", { deltaY: 120, metaKey: true });
    expect(scroll.mock.calls).toEqual([[-1], [6], [-6], [16], [-16]]);
    wrapper.unmount();
  });

  it.each(["change", "pointerup", "pointercancel", "lostpointercapture", "blur", "unmount"])(
    "stops sending wheel ticks on %s",
    async (event) => {
      vi.useFakeTimers();
      const scroll = vi.fn();
      const wrapper = mount(TerminalAppScroll, { props: { onScrollApp: scroll } });
      try {
        const slider = wrapper.get("input");
        (slider.element as HTMLInputElement).value = "100";
        await slider.trigger("input");
        vi.advanceTimersByTime(100);
        expect(scroll).toHaveBeenCalledTimes(3);
        expect(scroll).toHaveBeenLastCalledWith(-16);
        if (event === "unmount") wrapper.unmount();
        else if (event === "blur") window.dispatchEvent(new Event("blur"));
        else await slider.trigger(event);
        vi.advanceTimersByTime(500);
        expect(scroll).toHaveBeenCalledTimes(3);
      } finally {
        if (event !== "unmount") wrapper.unmount();
        vi.useRealTimers();
      }
    },
  );
});
