import { describe, expect, test, vi, afterEach } from "vitest";
import { createTerminalController } from "./terminal-controller.js";
import { registerTerminalControllerHooks } from "../../test/helpers/terminal-controller-harness.js";

vi.mock("../stores/notifications.js", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockNotificationsStore(),
);
vi.mock("../stores/app.js", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockAppStore(),
);
vi.mock("../stores/file-manager.js", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockFileManagerStore(),
);
vi.mock("@xterm/xterm", async () => (await import("../../test/helpers/terminal-controller-mocks.js")).mockXterm());
vi.mock("@xterm/addon-fit", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockFitAddon(),
);
vi.mock("@xterm/addon-web-links", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockWebLinksAddon(),
);
vi.mock("@xterm/addon-webgl", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockWebglAddon(),
);
vi.mock("@xterm/addon-search", async () =>
  (await import("../../test/helpers/terminal-controller-mocks.js")).mockSearchAddon(),
);

registerTerminalControllerHooks();

function buildTouchController({
  isRemote = true,
  clickTerminal,
  getActiveSessionId = () => null,
  ...hooks
}: {
  onTextSelectionRequested?: (sessionId: string) => void;
  onOverscrollRefresh?: () => void;
  getOverlay?: () => unknown;
  isRemote?: boolean;
  clickTerminal?: (sessionId: string, click: string, arrival: string) => void;
  getActiveSessionId?: () => string | null;
} = {}) {
  const views = { value: new Map() };
  const writeTerminal = vi.fn();
  const controller = createTerminalController({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    views: views as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buffers: { value: new Map() } as any,
    getActiveSessionId,
    getOverlay: () => null,
    getPayload: () => null,
    // isRemote defaults to true, which skips desktop-only link/open-path
    // registration. The tap-to-focus cases pass false: only a desktop
    // touchscreen focuses xterm on a tap — a remote client has MobileInputBar.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api: { writeTerminal, isRemote, clickTerminal } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    appConfig: {} as any,
    openTerminalLink: vi.fn(),
    getWindowsPtyOptions: vi.fn(() => null),
    shortcutTabDirection: () => 0,
    downloadTextFile: vi.fn(),
    safeFilenamePart: (value: unknown) => String(value),
    ...hooks,
  });
  return { controller, views, writeTerminal };
}

function touchPoint(target: EventTarget, clientX: number, clientY: number): Touch {
  return {
    identifier: 1,
    target,
    clientX,
    clientY,
    pageX: clientX,
    pageY: clientY,
    screenX: clientX,
    screenY: clientY,
    radiusX: 1,
    radiusY: 1,
    rotationAngle: 0,
    force: 0,
  } as Touch;
}

describe("touch tap-to-focus", () => {
  test("a remote terminal tap does not focus xterm or raise the mobile keyboard", () => {
    const { controller, views } = buildTouchController();
    const sessionId = "touch-tap:panel-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId)!;
    const { mount, term } = view;

    mount.dispatchEvent(
      new TouchEvent("touchstart", {
        bubbles: true,
        cancelable: true,
        touches: [touchPoint(mount, 100, 200)],
        changedTouches: [touchPoint(mount, 100, 200)],
      }),
    );
    mount.dispatchEvent(
      new TouchEvent("touchend", {
        bubbles: true,
        touches: [],
        changedTouches: [touchPoint(mount, 104, 203)],
      }),
    );

    expect(term.focus).not.toHaveBeenCalled();
  });

  test("scroll (movement >= 10 px) does NOT call term.focus()", () => {
    const { controller, views } = buildTouchController();
    const sessionId = "touch-scroll:panel-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId)!;
    const { mount, term } = view;

    mount.dispatchEvent(
      new TouchEvent("touchstart", {
        bubbles: true,
        cancelable: true,
        touches: [touchPoint(mount, 100, 200)],
        changedTouches: [touchPoint(mount, 100, 200)],
      }),
    );
    mount.dispatchEvent(
      new TouchEvent("touchend", {
        bubbles: true,
        touches: [],
        changedTouches: [touchPoint(mount, 100, 260)],
      }),
    );

    expect(term.focus).not.toHaveBeenCalled();
  });
});

// touchstart's preventDefault() suppresses the browser's tap → mouse events,
// so a full-screen TUI's own controls (Claude Code's "1 new message") and
// terminal links never answered a finger on the phone.
describe("a tap clicks what a desktop mouse would", () => {
  const SESSION_ID = "tap-click:panel-1";
  const built: Array<ReturnType<typeof buildTouchController>> = [];
  afterEach(() => {
    for (const instance of built) instance.controller.pruneTerminalViews(new Set<string>());
    built.length = 0;
    document.body.replaceChildren();
  });

  // The mocked xterm encodes nothing, so each synthetic mouse event "reports"
  // a marker through the onData handler the controller registered — the way
  // the real xterm reports synchronously while the event is dispatched.
  const REPORT = { mousemove: "<move>", mousedown: "<down>", mouseup: "<up>" } as const;

  function setup({ mouseTrackingMode = "none", isRemote = true }: { mouseTrackingMode?: string; isRemote?: boolean }) {
    const clickTerminal = vi.fn();
    const instance = buildTouchController({ isRemote, clickTerminal });
    built.push(instance);
    instance.controller.ensureTerminal(SESSION_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (instance.views.value as any).get(SESSION_ID)!;
    const mount = view.mount as HTMLElement;
    const term = view.term;
    // The parts of xterm's DOM the tap reaches: .xterm > .xterm-screen, and the
    // hidden textarea xterm focuses on every mousedown.
    term.element = document.createElement("div");
    const screen = document.createElement("div");
    screen.className = "xterm-screen";
    term.textarea = document.createElement("textarea");
    term.element.append(screen, term.textarea);
    term.modes = { mouseTrackingMode };
    mount.append(term.element);
    document.body.append(mount);
    const [[forwardTerminalData]] = term.onData.mock.calls as Array<[(_chunk: string) => void]>;

    const mouse: Array<{ type: string; clientX: number; clientY: number; button: number }> = [];
    const textareaDisabledAtPress: boolean[] = [];
    const order: string[] = [];
    term.focus.mockImplementation(() => order.push("focus"));
    for (const type of ["mousemove", "mousedown", "mouseup"] as const) {
      screen.addEventListener(type, (event) => {
        const { clientX, clientY, button } = event as MouseEvent;
        mouse.push({ type, clientX, clientY, button });
        order.push(type);
        if (type === "mousedown") {
          textareaDisabledAtPress.push(term.textarea.disabled);
          term.textarea.focus();
        }
        if (mouseTrackingMode !== "none") forwardTerminalData(REPORT[type]);
      });
    }
    return { ...instance, mount, term, screen, mouse, textareaDisabledAtPress, order, clickTerminal };
  }

  function tap(mount: HTMLElement, x: number, y: number, liftX = x, liftY = y): void {
    mount.dispatchEvent(
      new TouchEvent("touchstart", {
        bubbles: true,
        cancelable: true,
        touches: [touchPoint(mount, x, y)],
        changedTouches: [touchPoint(mount, x, y)],
      }),
    );
    mount.dispatchEvent(
      new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [touchPoint(mount, liftX, liftY)] }),
    );
  }

  // The arrival and the click go out as ONE write: the backend sequences them
  // at the PTY, where a gap between two messages sent from here would not
  // survive the network.
  test("a mouse-tracking app gets the arrival and the click in one write, without xterm taking the focus", () => {
    const { mount, term, mouse, textareaDisabledAtPress, clickTerminal, writeTerminal } = setup({
      mouseTrackingMode: "any",
    });
    const composer = document.createElement("input");
    document.body.append(composer);
    composer.focus();

    tap(mount, 100, 200, 103, 202);

    expect(mouse).toEqual([
      { type: "mousemove", clientX: 103, clientY: 202, button: 0 },
      { type: "mousedown", clientX: 103, clientY: 202, button: 0 },
      { type: "mouseup", clientX: 103, clientY: 202, button: 0 },
    ]);
    expect(clickTerminal).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "<down><up>", "<move>");
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(textareaDisabledAtPress).toEqual([true]);
    expect(document.activeElement).toBe(composer);
    expect(term.textarea.disabled).toBe(false);
    expect(term.focus).not.toHaveBeenCalled();
  });

  test("without mouse tracking a tap clicks only when it lands on a link", () => {
    const { mount, term, screen, mouse, clickTerminal } = setup({});

    tap(mount, 100, 200);
    expect(mouse.map((event) => event.type)).toEqual(["mousemove"]);

    // xterm marks a hovered link with this class on the screen element.
    screen.addEventListener("mousemove", () => screen.classList.add("xterm-cursor-pointer"));
    mouse.length = 0;
    tap(mount, 120, 220);

    expect(mouse.map((event) => event.type)).toEqual(["mousemove", "mousedown", "mouseup"]);
    expect(mouse.every((event) => event.clientX === 120 && event.clientY === 220)).toBe(true);
    expect(document.activeElement).not.toBe(term.textarea);
    expect(clickTerminal).not.toHaveBeenCalled();
  });

  test("a swipe clicks nothing", () => {
    const { mount, mouse, clickTerminal } = setup({ mouseTrackingMode: "any" });

    tap(mount, 100, 200, 100, 260);

    expect(mouse).toEqual([]);
    expect(clickTerminal).not.toHaveBeenCalled();
  });

  test("a desktop touchscreen tap focuses the terminal first, then clicks", () => {
    const { mount, term, textareaDisabledAtPress, order, clickTerminal } = setup({
      mouseTrackingMode: "vt200",
      isRemote: false,
    });

    tap(mount, 100, 200);

    expect(order).toEqual(["focus", "mousemove", "mousedown", "mouseup"]);
    expect(term.focus).toHaveBeenCalledTimes(1);
    expect(textareaDisabledAtPress).toEqual([false]);
    expect(clickTerminal).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "<down><up>", "<move>");
  });
});

// xterm derives focus reports from its hidden textarea, which a remote client
// never focuses: a phone that merely connected told the app focus was lost.
describe("a remote client reports the focus of what it shows", () => {
  const ACTIVE = "focus:panel-active";
  const OTHER = "focus:panel-other";
  const built: Array<ReturnType<typeof buildTouchController>> = [];
  afterEach(() => {
    for (const instance of built) instance.controller.pruneTerminalViews(new Set<string>());
    built.length = 0;
    vi.restoreAllMocks();
  });

  function setup({ isRemote = true, active = ACTIVE }: { isRemote?: boolean; active?: string | null } = {}) {
    let activeSessionId = active;
    const instance = buildTouchController({ isRemote, getActiveSessionId: () => activeSessionId });
    built.push(instance);
    const forward = new Map<string, (_chunk: string) => void>();
    for (const sessionId of [ACTIVE, OTHER]) {
      instance.controller.ensureTerminal(sessionId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const term = (instance.views.value as any).get(sessionId).term;
      term.modes = { sendFocusMode: true };
      forward.set(sessionId, term.onData.mock.calls[0][0]);
    }
    return {
      ...instance,
      forward,
      setActive: (sessionId: string | null) => {
        activeSessionId = sessionId;
      },
    };
  }

  test("xterm's own report is replaced by whether the client shows that terminal", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { forward, writeTerminal } = setup();

    // The replay turned 1004 on; xterm answers from its unfocused textarea.
    forward.get(ACTIVE)!("\x1b[O");
    forward.get(OTHER)!("\x1b[O");

    expect(writeTerminal.mock.calls).toEqual([
      [ACTIVE, "\x1b[I"],
      [OTHER, "\x1b[O"],
    ]);
  });

  test("a change of active terminal or window focus is reported once per terminal", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { controller, forward, writeTerminal, setActive } = setup();
    forward.get(ACTIVE)!("\x1b[O");
    forward.get(OTHER)!("\x1b[O");
    writeTerminal.mockClear();

    setActive(OTHER);
    controller.syncRemoteFocus();
    expect(writeTerminal.mock.calls).toEqual([
      [ACTIVE, "\x1b[O"],
      [OTHER, "\x1b[I"],
    ]);

    writeTerminal.mockClear();
    controller.syncRemoteFocus();
    expect(writeTerminal).not.toHaveBeenCalled();

    hasFocus.mockReturnValue(false);
    controller.syncRemoteFocus();
    expect(writeTerminal.mock.calls).toEqual([[OTHER, "\x1b[O"]]);
  });

  test("a terminal whose app did not ask for focus reports is told nothing", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { controller, views, writeTerminal, setActive } = setup({ active: null });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const view of (views.value as any).values()) view.term.modes = { sendFocusMode: false };

    setActive(ACTIVE);
    controller.syncRemoteFocus();

    expect(writeTerminal).not.toHaveBeenCalled();
  });

  test("a desktop forwards xterm's report as it is", () => {
    const { forward, writeTerminal } = setup({ isRemote: false });

    forward.get(ACTIVE)!("\x1b[O");

    expect(writeTerminal).toHaveBeenCalledExactlyOnceWith(ACTIVE, "\x1b[O");
  });
});

describe("touch long press opens the select-text panel", () => {
  const SESSION_ID = "long-press:panel-1";
  /** Matches LONG_PRESS_MS in terminal-controller.ts. */
  const LONG_PRESS_MS = 500;
  /** Matches LONG_PRESS_SYNTHETIC_MS. */
  const SYNTHETIC_MS = 700;

  // Every controller built here is torn down after the test. The synthetic-
  // event suppressor is a WINDOW listener that normally clears itself when its
  // timer fires; fake timers are thrown away between tests, so without an
  // explicit release a leftover suppressor from one test swallows the next
  // test's click.
  const built: Array<ReturnType<typeof buildTouchController>> = [];
  afterEach(() => {
    for (const instance of built) instance.controller.pruneTerminalViews(new Set<string>());
    built.length = 0;
  });

  function setup(hooks: { onOverscrollRefresh?: () => void; getOverlay?: () => unknown; isRemote?: boolean } = {}) {
    vi.useFakeTimers();
    const onTextSelectionRequested = vi.fn();
    const instance = buildTouchController({ onTextSelectionRequested, ...hooks });
    built.push(instance);
    instance.controller.ensureTerminal(SESSION_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (instance.views.value as any).get(SESSION_ID)!;
    document.body.append(view.mount);
    return { ...instance, onTextSelectionRequested, mount: view.mount as HTMLElement, term: view.term };
  }

  function press(mount: HTMLElement, x = 100, y = 200, fingers = 1): void {
    const touches = Array.from({ length: fingers }, (_, i) => touchPoint(mount, x + i * 60, y));
    mount.dispatchEvent(
      new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches, changedTouches: touches }),
    );
  }

  function drag(mount: HTMLElement, x: number, y: number): void {
    const touches = [touchPoint(mount, x, y)];
    mount.dispatchEvent(
      new TouchEvent("touchmove", { bubbles: true, cancelable: true, touches, changedTouches: touches }),
    );
  }

  function lift(mount: HTMLElement, x = 100, y = 200): void {
    mount.dispatchEvent(
      new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [touchPoint(mount, x, y)] }),
    );
  }

  test("a still finger held for the full duration opens the panel exactly once", () => {
    const { mount, onTextSelectionRequested } = setup();

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);
    expect(onTextSelectionRequested).toHaveBeenCalledWith(SESSION_ID);

    // Keeping the finger down does not re-open it.
    vi.advanceTimersByTime(5000);
    lift(mount);
    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);
  });

  test("the consumed gesture writes nothing to the PTY, never scrolls, and never focuses", () => {
    const onOverscrollRefresh = vi.fn();
    const { mount, term, writeTerminal, onTextSelectionRequested } = setup({ onOverscrollRefresh });

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    // The finger drifts while the panel is coming up — that must not scroll
    // the terminal underneath it or send arrow keys to an alt-buffer TUI.
    drag(mount, 100, 20);
    lift(mount, 100, 20);

    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(term.scrollLines).not.toHaveBeenCalled();
    expect(term.focus).not.toHaveBeenCalled();
    expect(onOverscrollRefresh).not.toHaveBeenCalled();
  });

  test("a tap shorter than the long press still focuses a desktop touchscreen terminal", () => {
    const { mount, term, onTextSelectionRequested } = setup({ isRemote: false });

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS - 100);
    lift(mount, 102, 201);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  test("movement past the threshold in either axis cancels the press", () => {
    const vertical = setup();
    press(vertical.mount);
    drag(vertical.mount, 100, 180);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(vertical.onTextSelectionRequested).not.toHaveBeenCalled();

    const horizontal = setup();
    press(horizontal.mount);
    drag(horizontal.mount, 130, 200);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(horizontal.onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("a finger that wanders away and comes back is a drag, not a press", () => {
    const { mount, onTextSelectionRequested } = setup();

    press(mount, 100, 200);
    drag(mount, 100, 260);
    // Back within 3 px of the origin: the FINAL distance looks like a press,
    // the peak does not.
    drag(mount, 100, 203);
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("a second finger cancels the press and does not re-arm it until a new gesture", () => {
    const { mount, onTextSelectionRequested } = setup();

    press(mount, 100, 200, 1);
    vi.advanceTimersByTime(200);
    press(mount, 100, 200, 2);
    vi.advanceTimersByTime(5000);
    expect(onTextSelectionRequested).not.toHaveBeenCalled();

    // A fresh gesture (fingers back to one) arms it again.
    lift(mount);
    press(mount, 100, 200, 1);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);
  });

  test("touchcancel cancels the pending press", () => {
    const { mount, onTextSelectionRequested } = setup();

    press(mount);
    mount.dispatchEvent(new TouchEvent("touchcancel", { bubbles: true, touches: [], changedTouches: [] }));
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("detaching the pane releases the pending timer", () => {
    const { controller, mount, onTextSelectionRequested } = setup();

    press(mount);
    controller.detachTerminalPane(SESSION_ID);
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("removing the session releases the pending timer", () => {
    const { controller, mount, onTextSelectionRequested } = setup();

    press(mount);
    controller.pruneTerminalViews(new Set<string>());
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("the synthetic click that follows the gesture cannot press a button under the finger", () => {
    const { mount } = setup();
    const button = document.createElement("button");
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    document.body.append(button);

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    lift(mount);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(clicked).not.toHaveBeenCalled();
  });

  test("the synthetic contextmenu from the same gesture cannot trigger a paste", () => {
    const { mount, term } = setup();
    const previousClipboard = navigator.clipboard;
    const readText = vi.fn(async () => "pasted");
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    try {
      press(mount);
      vi.advanceTimersByTime(LONG_PRESS_MS);
      mount.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

      expect(readText).not.toHaveBeenCalled();
      expect(term.paste).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: previousClipboard, configurable: true });
    }
  });

  test("the system selection callout outside the terminal is never swallowed", () => {
    const { mount } = setup();
    // Stand-in for the panel's own text area: a long press THERE is the whole
    // point of the feature, and it can land inside the suppression window.
    const panelText = document.createElement("pre");
    const calloutAllowed = vi.fn();
    panelText.addEventListener("contextmenu", calloutAllowed);
    document.body.append(panelText);

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    lift(mount);
    panelText.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

    expect(calloutAllowed).toHaveBeenCalledTimes(1);
  });

  test("a click after the suppression window is left alone", () => {
    const { mount } = setup();
    const button = document.createElement("button");
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    document.body.append(button);

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    lift(mount);
    vi.advanceTimersByTime(SYNTHETIC_MS + 50);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(clicked).toHaveBeenCalledTimes(1);
  });

  test("detaching releases the window-level click suppressor too", () => {
    const { controller, mount } = setup();
    const button = document.createElement("button");
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    document.body.append(button);

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    controller.detachTerminalPane(SESSION_ID);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(clicked).toHaveBeenCalledTimes(1);
  });

  test("a dialog that is already open swallows the press instead of stacking a second one", () => {
    let overlay: unknown = null;
    const { mount, onTextSelectionRequested } = setup({ getOverlay: () => overlay });

    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);

    // The panel is up now. A press that somehow reaches the terminal behind it
    // must not replace whatever dialog the user is looking at.
    overlay = "TerminalTextSelectionDialog";
    lift(mount);
    press(mount);
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(onTextSelectionRequested).toHaveBeenCalledTimes(1);
  });

  test("no long press is armed when the renderer wires no handler", () => {
    vi.useFakeTimers();
    const instance = buildTouchController({ isRemote: false });
    built.push(instance);
    const { controller, views } = instance;
    controller.ensureTerminal("no-handler:panel-1");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get("no-handler:panel-1")!;
    document.body.append(view.mount);

    press(view.mount);
    vi.advanceTimersByTime(5000);
    lift(view.mount);

    // Unchanged behaviour: the gesture is still an ordinary tap.
    expect(view.term.focus).toHaveBeenCalledTimes(1);
  });
});

describe("the existing touch gestures survive the long-press arbitration", () => {
  const SESSION_ID = "gestures:panel-1";

  const built: Array<ReturnType<typeof buildTouchController>> = [];
  afterEach(() => {
    for (const instance of built) instance.controller.pruneTerminalViews(new Set<string>());
    built.length = 0;
  });

  function setup(
    hooks: {
      onOverscrollRefresh?: () => void;
      onTextSelectionRequested?: (_sessionId: string) => void;
    } = {},
  ) {
    vi.useFakeTimers();
    const instance = buildTouchController({ onTextSelectionRequested: vi.fn(), ...hooks });
    built.push(instance);
    instance.controller.ensureTerminal(SESSION_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (instance.views.value as any).get(SESSION_ID)!;
    document.body.append(view.mount);
    return { ...instance, mount: view.mount as HTMLElement, term: view.term };
  }

  function touchEvent(type: string, mount: HTMLElement, points: Array<[number, number]>): TouchEvent {
    const touches = points.map(([x, y]) => touchPoint(mount, x, y));
    return new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: touches });
  }

  test("a one-finger swipe still scrolls the normal buffer", () => {
    const { mount, term } = setup();

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(term.scrollLines).toHaveBeenCalled();
    expect(term.scrollLines.mock.calls[0][0]).toBeLessThan(0);
  });

  test("native keyboard panning keeps both TUI input and terminal dimensions untouched", () => {
    const { mount, term, writeTerminal } = setup();
    term.buffer.active.type = "alternate";
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "280px");
    root.style.setProperty("--strideterm-keyboard-pan", "280px");
    const before = { cols: term.cols, rows: term.rows };
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));
    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("220px");

    // A second drag starts from the user's current position, not the bottom.
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 140]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));
    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("180px");
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(term.scrollLines).not.toHaveBeenCalled();
    expect({ cols: term.cols, rows: term.rows }).toEqual(before);

    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    expect(writeTerminal).toHaveBeenCalledWith(SESSION_ID, "\x1b[A");
  });

  test("a reserved landscape system composer leaves native terminal swipes on scrollback", () => {
    const { mount, term, writeTerminal } = setup();
    const workspace = document.createElement("section");
    workspace.className = "workspace-main";
    const composer = document.createElement("div");
    composer.className = "mobile-input-bar--landscape mobile-input-bar--system";
    mount.replaceWith(workspace);
    workspace.append(mount, composer);

    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "230px");
    root.style.setProperty("--strideterm-keyboard-pan", "230px");
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(term.scrollLines).toHaveBeenCalled();
    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("230px");
    expect(writeTerminal).not.toHaveBeenCalled();
  });

  test("a collapsed landscape composer keeps native keyboard pan available", () => {
    const { mount } = setup();
    const workspace = document.createElement("section");
    workspace.className = "workspace-main";
    const composer = document.createElement("div");
    composer.className = "mobile-input-bar--landscape mobile-input-bar--collapsed";
    mount.replaceWith(workspace);
    workspace.append(mount, composer);
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });

    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "230px");
    root.style.setProperty("--strideterm-keyboard-pan", "230px");
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("170px");
  });

  test("a native keyboard viewport class with zero overlap still scrolls and requests fresh metrics", () => {
    const { mount, term } = setup();
    const postMessage = vi.fn();
    window.StridetermViewport = { postMessage };
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith("refresh");
    expect(term.scrollLines).toHaveBeenCalled();
  });

  test("a detached native viewport channel cannot cancel terminal scrolling", () => {
    const { mount, term } = setup();
    window.StridetermViewport = {
      postMessage: vi.fn(() => {
        throw new Error("WebView bridge detached");
      }),
    };
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));

    expect(term.scrollLines).toHaveBeenCalled();
  });

  test("closing the keyboard mid-swipe rebases into normal scrolling without a jump", () => {
    const { mount, term, writeTerminal } = setup();
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "280px");
    root.style.setProperty("--strideterm-keyboard-pan", "280px");
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    expect(term.scrollLines).not.toHaveBeenCalled();

    // The IME closes while this finger is still down. This move only changes
    // modes; the distance before the transition must not become a scroll.
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 180]]));
    expect(term.scrollLines).not.toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();

    // Subsequent movement is a fresh scroll delta from the transition point.
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 220]]));
    expect(term.scrollLines).toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();
  });

  test("a keyboard transition cancels long-press timing across the scroll rebase", () => {
    const onTextSelectionRequested = vi.fn();
    const { mount } = setup({ onTextSelectionRequested });
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "280px");
    root.style.setProperty("--strideterm-keyboard-pan", "280px");
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 108]]));
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 108]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 116]]));
    vi.advanceTimersByTime(500);

    expect(onTextSelectionRequested).not.toHaveBeenCalled();
  });

  test("closing the keyboard mid-swipe over an alternate screen emits no transition key", () => {
    const { mount, term, writeTerminal } = setup();
    term.buffer.active.type = "alternate";
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "280px");
    root.style.setProperty("--strideterm-keyboard-pan", "280px");
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 180]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(writeTerminal).not.toHaveBeenCalled();
    expect(term.scrollLines).not.toHaveBeenCalled();
  });

  test("opening the keyboard mid-swipe over an alternate screen switches to pan without key input", () => {
    const { mount, term, writeTerminal } = setup();
    term.buffer.active.type = "alternate";
    const root = document.documentElement;
    root.classList.add("native-keyboard-viewport");
    root.style.setProperty("--strideterm-keyboard-bottom", "0px");
    root.style.setProperty("--strideterm-keyboard-pan", "0px");
    Object.defineProperty(mount, "clientHeight", { value: 500, configurable: true });

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    root.style.setProperty("--strideterm-keyboard-bottom", "280px");
    root.style.setProperty("--strideterm-keyboard-pan", "280px");
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 130]]));
    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("280px");
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(term.scrollLines).not.toHaveBeenCalled();

    // Once rebased, the visible keyboard pan follows only the remaining drag.
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));
    expect(root.style.getPropertyValue("--strideterm-keyboard-pan")).toBe("250px");
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(term.scrollLines).not.toHaveBeenCalled();
  });

  test("a swipe in the alternate buffer still sends arrow keys to the PTY", () => {
    const { mount, term, writeTerminal } = setup();
    term.buffer.active.type = "alternate";

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));

    expect(writeTerminal).toHaveBeenCalledWith(SESSION_ID, "\x1b[A");
  });

  // Claude Code / Codex run full-screen (alternate buffer, no xterm scrollback)
  // and track the mouse. Arrow keys only walked their prompt history, so the
  // earlier transcript was unreachable from the phone; a desktop scrolls it
  // with the wheel, which xterm encodes in the protocol the app requested.
  test("a swipe over a mouse-tracking TUI scrolls it with the wheel, not arrow keys", () => {
    const { mount, term, writeTerminal } = setup();
    term.buffer.active.type = "alternate";
    term.modes = { mouseTrackingMode: "any" };
    term.element = document.createElement("div");
    mount.append(term.element);
    const wheels: WheelEvent[] = [];
    term.element.addEventListener("wheel", (e: WheelEvent) => wheels.push(e));

    // Finger moves DOWN → toward older output → wheel up.
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 160]]));

    expect(writeTerminal).not.toHaveBeenCalled();
    expect(wheels.length).toBe(Math.floor(60 / 13));
    for (const wheel of wheels) {
      expect(wheel.deltaY).toBeLessThan(0);
      expect(wheel.deltaMode).toBe(WheelEvent.DOM_DELTA_LINE);
      expect(wheel.clientX).toBe(100);
    }

    // And back up → toward newer output → wheel down.
    wheels.length = 0;
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 100]]));
    expect(wheels.length).toBeGreaterThan(0);
    expect(wheels.every((wheel) => wheel.deltaY > 0)).toBe(true);
  });

  test("two fingers still pinch-zoom", () => {
    const { mount, term } = setup();

    mount.dispatchEvent(
      touchEvent("touchstart", mount, [
        [100, 100],
        [160, 100],
      ]),
    );
    mount.dispatchEvent(
      touchEvent("touchmove", mount, [
        [100, 100],
        [220, 100],
      ]),
    );

    expect(term.options.fontSize).toBe(26);
  });

  test("the pull-to-refresh overscroll still fires", () => {
    const onOverscrollRefresh = vi.fn();
    const calls: string[] = [];
    onOverscrollRefresh.mockImplementation(() => calls.push("remote"));
    const { mount, term, writeTerminal } = setup({ onOverscrollRefresh });
    const before = { ...term.buffer.active };
    term.refresh.mockImplementation(() => calls.push("local"));

    // Swipe toward newer content while the mock buffer refuses to advance —
    // exactly the "already at the bottom" case the gesture is for.
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 300]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 140]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(onOverscrollRefresh).toHaveBeenCalledTimes(1);
    expect(term.refresh).toHaveBeenCalledWith(0, term.rows - 1);
    expect(calls).toEqual(["local", "remote"]);
    expect(term.buffer.active).toEqual(before);
    expect(term.reset).not.toHaveBeenCalled();
    expect(term.resize).not.toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();
  });

  test("normal scroll progress does not trigger the pull-to-refresh", () => {
    const onOverscrollRefresh = vi.fn();
    const { mount, term } = setup({ onOverscrollRefresh });
    term.buffer.active.baseY = 10;
    term.scrollLines.mockImplementation((amount: number) => {
      term.buffer.active.viewportY = Math.max(
        0,
        Math.min(term.buffer.active.baseY, term.buffer.active.viewportY + amount),
      );
    });

    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 300]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 260]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(term.buffer.active.viewportY).toBeGreaterThan(0);
    expect(onOverscrollRefresh).not.toHaveBeenCalled();
    expect(term.refresh).not.toHaveBeenCalled();
  });

  test("no-op scrolling away from the bottom and at the top does not trigger refresh", () => {
    const onOverscrollRefresh = vi.fn();
    const { mount, term } = setup({ onOverscrollRefresh });
    term.buffer.active.baseY = 10;
    term.buffer.active.viewportY = 5;

    // A no-op toward newer content below baseY is not evidence of bottom
    // overscroll either.
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 300]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 140]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));
    expect(onOverscrollRefresh).not.toHaveBeenCalled();

    term.buffer.active.viewportY = 0;
    mount.dispatchEvent(touchEvent("touchstart", mount, [[100, 100]]));
    mount.dispatchEvent(touchEvent("touchmove", mount, [[100, 260]]));
    mount.dispatchEvent(touchEvent("touchend", mount, []));

    expect(term.buffer.active.viewportY).toBe(0);
    expect(onOverscrollRefresh).not.toHaveBeenCalled();
    expect(term.refresh).not.toHaveBeenCalled();
  });
});

describe("getTerminalTextSnapshot", () => {
  test("returns null for a session with no live view", () => {
    const { controller } = buildTouchController();
    expect(controller.getTerminalTextSnapshot("nope:panel-1")).toBeNull();
  });

  test("returns a snapshot for a live view", () => {
    const { controller } = buildTouchController();
    controller.ensureTerminal("snap:panel-1");
    const snapshot = controller.getTerminalTextSnapshot("snap:panel-1");
    expect(snapshot).not.toBeNull();
    expect(typeof snapshot!.text).toBe("string");
  });
});
