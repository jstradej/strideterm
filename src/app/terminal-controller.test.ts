import { describe, expect, test, vi, afterEach, beforeAll, beforeEach } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { createTerminalController } from "./terminal-controller.js";

// Backing spy for the path-link providers' shared error-reporting helper
// (reportOpenPathError). Declared via vi.hoisted so it's safe to reference
// from the vi.mock factories below.
const { mockShowError, mockPushToast, mockDismissToast, webglMockState, internalViewer } = vi.hoisted(() => ({
  mockShowError: vi.fn(),
  mockPushToast: vi.fn(() => "toast-1"),
  mockDismissToast: vi.fn(),
  webglMockState: {
    failLoad: false,
    instances: [] as Array<{
      dispose: ReturnType<typeof vi.fn>;
      triggerContextLoss: () => void;
    }>,
  },
  // Drives openInInternalViewer: `workspace` stays null for every test that
  // never reaches internal mode (the default), so those keep bailing at the
  // "no active workspace" guard exactly as before.
  internalViewer: {
    workspace: null as Record<string, unknown> | null,
    activateView: vi.fn(async () => {}),
    init: vi.fn(async () => {}),
    openFileAbsPath: vi.fn(async () => true),
  },
}));
vi.mock("../stores/notifications.js", () => ({
  useNotificationStore: () => ({
    showError: mockShowError,
    pushEphemeralToast: mockPushToast,
    dismissPersistentToast: mockDismissToast,
  }),
}));
vi.mock("../stores/app.js", () => ({
  useAppStore: () => ({
    activeProfile: { id: "test-profile" },
    get activeWorkspace() {
      return internalViewer.workspace;
    },
    getApi: vi.fn(),
    activateView: internalViewer.activateView,
  }),
}));
vi.mock("../stores/file-manager.js", () => ({
  useFileManagerStore: () => ({
    setApi: vi.fn(),
    init: internalViewer.init,
    openFileAbsPath: internalViewer.openFileAbsPath,
  }),
}));

// jsdom doesn't implement ResizeObserver — stub it so attachTerminalPane tests pass.
beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).ResizeObserver = class ResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    };
  }
});

// Mock xterm so ensureTerminal() can run in jsdom without a real canvas.
// vi.fn() can't be used with `new`, so we use classes with instance-level spies.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    loadAddon = vi.fn((addon: { isWebglAddon?: boolean }) => {
      if (addon.isWebglAddon && webglMockState.failLoad) {
        throw new Error("WebGL2 unavailable");
      }
    });
    registerLinkProvider = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    attachCustomWheelEventHandler = vi.fn();
    parser = { registerOscHandler: vi.fn() };
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => "");
    clearSelection = vi.fn();
    paste = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    write = vi.fn();
    writeln = vi.fn();
    reset = vi.fn();
    refresh = vi.fn();
    clearTextureAtlas = vi.fn();
    scrollLines = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    _renderHandler: ((e: { start: number; end: number }) => void) | null = null;
    onRender = vi.fn((handler: (e: { start: number; end: number }) => void) => {
      this._renderHandler = handler;
      return {
        dispose: vi.fn(() => {
          this._renderHandler = null;
        }),
      };
    });
    triggerRender = (start: number, end: number) => this._renderHandler?.({ start, end });
    dispose = vi.fn();
    buffer = { active: { type: "normal", viewportY: 0, baseY: 0, length: 0 } };
    options = { fontSize: 13, lineHeight: 1 };
    cols = 80;
    rows = 24;
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
    proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 }));
    dispose = vi.fn();
  },
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    dispose = vi.fn();
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    isWebglAddon = true;
    private _contextLossHandler: (() => void) | null = null;
    onContextLoss = vi.fn((handler: () => void) => {
      this._contextLossHandler = handler;
      return { dispose: vi.fn() };
    });
    dispose = vi.fn();
    triggerContextLoss = () => this._contextLossHandler?.();
    constructor() {
      webglMockState.instances.push(this);
    }
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext = vi.fn(() => true);
    findPrevious = vi.fn(() => true);
    clearDecorations = vi.fn();
    onDidChangeResults = vi.fn(() => ({ dispose: vi.fn() }));
    dispose = vi.fn();
  },
}));

function buildController({
  getOverlay,
  isRemote = false,
  hasNativeShell,
  getActiveSessionId,
}: {
  getOverlay: () => unknown;
  isRemote?: boolean;
  hasNativeShell?: boolean;
  getActiveSessionId?: () => string | null;
}) {
  const focus = vi.fn();
  const sessionId = "workspace-1:panel-1";
  const views = {
    value: new Map([
      [
        sessionId,
        {
          term: { focus },
          mount: document.createElement("div"),
        },
      ],
    ]),
  };

  const controller = createTerminalController({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    views: views as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buffers: { value: new Map() } as any,
    getActiveSessionId: getActiveSessionId || (() => sessionId),
    getOverlay,
    getPayload: () => null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api: { isRemote, hasNativeShell } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    appConfig: {} as any,
    openTerminalLink: vi.fn(),
    getWindowsPtyOptions: vi.fn(),
    shortcutTabDirection: () => 0,
    downloadTextFile: vi.fn(),
    safeFilenamePart: (value: unknown) => String(value),
  });

  return { controller, focus, views };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  webglMockState.failLoad = false;
  webglMockState.instances.length = 0;
  document.body.innerHTML = "";
  document.documentElement.classList.remove("native-keyboard-viewport");
  document.documentElement.style.removeProperty("--strideterm-keyboard-bottom");
  document.documentElement.style.removeProperty("--strideterm-keyboard-pan");
  delete window.StridetermViewport;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (document as any).fonts;
});

describe("createTerminalController", () => {
  test.each([false, true])(
    "turns a dead program's mouse reporting and screen modes off when it exits (intentional: %s)",
    async (intentional) => {
      const { Terminal } = await import("@xterm/headless");
      const term = new Terminal({ allowProposedApi: true });
      const written = new Promise<void>((resolve) =>
        term.write("\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?1h\x1b[?25l", resolve),
      );
      await written;
      expect(term.modes.mouseTrackingMode).toBe("any");
      const { controller, views } = buildController({ getOverlay: () => null });
      const view = views.value.get("workspace-1:panel-1")! as unknown as Record<string, unknown>;
      Object.assign(view, { opened: true, term: { write: (data: string) => term.write(data), writeln: vi.fn() } });
      controller.handleTerminalExit({ sessionId: "workspace-1:panel-1", exitCode: 1, intentional });
      await new Promise<void>((resolve) => term.write("", resolve));
      expect(term.modes.mouseTrackingMode).toBe("none");
      expect(term.modes.applicationCursorKeysMode).toBe(false);
      expect(term.buffer.active.type).toBe("normal");
      term.dispose();
    },
  );

  test("focuses a terminal attached after the focus request, before the next frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const { controller, focus, views } = buildController({ getOverlay: () => null });
    const entry = views.value.get("workspace-1:panel-1")!;
    views.value.clear();
    controller.focusActiveTerminal();
    views.value.set("workspace-1:panel-1", entry);
    for (const frame of frames) frame(0);
    expect(focus).toHaveBeenCalledOnce();
  });
  test("does not focus the previous terminal after navigating elsewhere", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    let active: string | null = "workspace-1:panel-1";
    const { controller, focus } = buildController({ getOverlay: () => null, getActiveSessionId: () => active });
    controller.focusActiveTerminal();
    active = null;
    for (const frame of frames) frame(0);
    expect(focus).not.toHaveBeenCalled();
  });
  test("does not steal focus if an overlay opens before delayed terminal focus runs", () => {
    let overlay: unknown = null;
    let queuedFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
      queuedFrame = callback;
      return 1;
    });
    const { controller, focus } = buildController({ getOverlay: () => overlay });

    controller.focusActiveTerminal();
    overlay = "WorkspaceDialog";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (queuedFrame as any)?.(0);

    expect(focus).not.toHaveBeenCalled();
  });

  test("a remote workspace activation never focuses xterm's hidden textarea", () => {
    const queuedFrames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
      queuedFrames.push(callback);
      return queuedFrames.length;
    });
    const { controller, focus } = buildController({ getOverlay: () => null, isRemote: true });

    controller.focusActiveTerminal();
    for (const frame of queuedFrames) frame(0);

    expect(focus).not.toHaveBeenCalled();
  });

  test("a window attached to another computer focuses like a desktop window", () => {
    const queuedFrames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
      queuedFrames.push(callback);
      return queuedFrames.length;
    });
    const { controller, focus } = buildController({ getOverlay: () => null, isRemote: true, hasNativeShell: true });

    controller.focusActiveTerminal();
    for (const frame of queuedFrames) frame(0);

    expect(focus).toHaveBeenCalledOnce();
  });
});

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

function buildAttachController(
  apiOverrides: Record<string, unknown> = {},
  appConfigOverride: Record<string, unknown> = {},
  payload: unknown = null,
) {
  const views = { value: new Map() };
  const buffers = { value: new Map() };
  const api = {
    resizeTerminal: vi.fn(),
    writeTerminal: vi.fn(),
    isRemote: true,
    ...apiOverrides,
  };
  const controller = createTerminalController({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    views: views as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buffers: buffers as any,
    getActiveSessionId: () => null,
    getOverlay: () => null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getPayload: () => payload as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api: api as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    appConfig: appConfigOverride as any,
    openTerminalLink: vi.fn(),
    getWindowsPtyOptions: vi.fn(() => null),
    shortcutTabDirection: () => 0,
    downloadTextFile: vi.fn(),
    safeFilenamePart: (value: unknown) => String(value),
  });
  return { controller, views, buffers, api };
}

function installFakeResizeObserver() {
  const instances: Array<{
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    trigger: (_width: number, _height: number) => void;
  }> = [];
  class FakeResizeObserver {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(private readonly _callback: ResizeObserverCallback) {
      instances.push({
        observe: this.observe,
        disconnect: this.disconnect,
        trigger: (width: number, height: number) => {
          this._callback(
            [{ contentRect: { width, height } as DOMRectReadOnly } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        },
      });
    }
  }
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  return {
    instances,
    restore() {
      if (previous) {
        globalThis.ResizeObserver = previous;
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (globalThis as any).ResizeObserver;
      }
    },
  };
}

function installFontLoader(load: FontFaceSet["load"] = vi.fn(() => Promise.resolve([]))) {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load },
  });
  return load;
}

function installFakeAnimationFrames() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
    callbacks.delete(id);
  });
  return {
    flush() {
      while (callbacks.size) {
        const queued = [...callbacks.entries()];
        callbacks.clear();
        for (const [, callback] of queued) callback(performance.now());
      }
    },
  };
}

describe("terminal pane reattach", () => {
  test("fits the opened terminal before writing buffered startup output", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views, buffers } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      buffers.value.set(sessionId, "startup output");

      const view = controller.ensureTerminal(sessionId);
      const events: string[] = [];
      vi.spyOn(view.fitAddon, "fit").mockImplementation(() => {
        events.push("fit");
        view.term.resize(199, 54);
      });
      vi.spyOn(view.term, "write").mockImplementation(() => {
        events.push(`write:${view.term.cols}x${view.term.rows}`);
      });

      controller.attachTerminalPane(sessionId, paneBody);

      expect(events.slice(0, 2)).toEqual(["fit", "write:199x54"]);
      expect(buffers.value.has(sessionId)).toBe(false);
    } finally {
      resizeObserver.restore();
    }
  });

  test("reattach redraws through the deferred fit only once", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const resizeObserver = installFakeResizeObserver();
    const animationFrames = installFakeAnimationFrames();
    try {
      const { controller, views } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();
      await flushPromises();
      animationFrames.flush();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;

      controller.detachTerminalPane(sessionId, paneBody);
      view.term.refresh.mockClear();
      controller.attachTerminalPane(sessionId, paneBody);

      await flushPromises();
      animationFrames.flush();

      expect(view.term.refresh).toHaveBeenCalledTimes(1);
      expect(view.term.refresh).toHaveBeenCalledWith(0, view.term.rows - 1);
    } finally {
      resizeObserver.restore();
    }
  });

  test("a detached fit timeout cannot redraw a view after it is reattached", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const resizeObserver = installFakeResizeObserver();
    const animationFrames = installFakeAnimationFrames();
    try {
      const { controller, views } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();
      await flushPromises();
      animationFrames.flush();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;
      view.term.refresh.mockClear();

      controller.detachTerminalPane(sessionId, paneBody);
      await vi.advanceTimersByTimeAsync(60);
      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();
      view.term.refresh.mockClear();

      // The first attachment's 120 ms fallback expires now. The second one's
      // remains scheduled for 60 ms later.
      await vi.advanceTimersByTimeAsync(60);
      animationFrames.flush();
      expect(view.term.refresh).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60);
      animationFrames.flush();
      expect(view.term.refresh).toHaveBeenCalledTimes(1);
    } finally {
      resizeObserver.restore();
    }
  });

  test("removes the previous terminal host when the pane rebinds to another session", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views } = buildAttachController();
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane("workspace-1:shell-1", paneBody);
      const firstObserver = resizeObserver.instances.at(-1)!;
      controller.attachTerminalPane("workspace-1:shell-2", paneBody);

      const hosts = paneBody.querySelectorAll(".terminal-host");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstView = (views.value as any).get("workspace-1:shell-1")!;
      expect(hosts).toHaveLength(1);
      expect((hosts[0] as HTMLElement).dataset.sessionId).toBe("workspace-1:shell-2");
      expect(firstView.mount.isConnected).toBe(false);
      expect(firstObserver.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      resizeObserver.restore();
    }
  });

  test("detaches a terminal host without disposing the terminal view", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane(sessionId, paneBody);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;
      const observer = resizeObserver.instances.at(-1)!;

      controller.detachTerminalPane(sessionId, paneBody);

      expect(view.mount.isConnected).toBe(false);
      expect(observer.disconnect).toHaveBeenCalledTimes(1);
      expect(view.resizeObserver).toBeNull();
      expect(view.term.dispose).not.toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((views.value as any).has(sessionId)).toBe(true);
    } finally {
      resizeObserver.restore();
    }
  });

  test("Electron: loads backend replay on first attach when no live terminal data was received", async () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const getTerminalReplay = vi.fn().mockResolvedValue({ data: "boot prompt\r\n" });
      const { controller, views, api } = buildAttachController({ getTerminalReplay, isRemote: false });
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane(sessionId, paneBody);
      await Promise.resolve();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;
      expect(getTerminalReplay).toHaveBeenCalledWith(sessionId);
      expect(view.term.write).toHaveBeenCalledWith("boot prompt\r\n", expect.any(Function));
      const emit = view.term.onData.mock.calls[0][0];
      emit("\x1b[?2;0;367;675S");
      expect(api.writeTerminal).not.toHaveBeenCalled();
      view.term.write.mock.calls[0][1]();
      emit("\x1b[?2;0;367;675S");
      expect(api.writeTerminal).toHaveBeenCalledWith(sessionId, "\x1b[?2;0;367;675S");
    } finally {
      resizeObserver.restore();
    }
  });

  test("Electron: skips backend replay if live terminal data arrives before replay resolves", async () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      let resolveReplay: (value: { data: string }) => void = () => {};
      const getTerminalReplay = vi.fn(
        () =>
          new Promise<{ data: string }>((resolve) => {
            resolveReplay = resolve;
          }),
      );
      const { controller, views } = buildAttachController({ getTerminalReplay, isRemote: false });
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane(sessionId, paneBody);
      controller.handleTerminalData({ sessionId, data: "live\r\n" });
      resolveReplay({ data: "replay\r\n" });
      await Promise.resolve();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;
      expect(view.term.write).toHaveBeenCalledTimes(1);
      expect(view.term.write).toHaveBeenCalledWith("live\r\n", expect.any(Function));
    } finally {
      resizeObserver.restore();
    }
  });

  test("remote: does NOT pull HTTP replay on attach (the server pushes terminal:replay instead)", async () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const getTerminalReplay = vi.fn().mockResolvedValue({ data: "should-not-be-used" });
      const { controller } = buildAttachController({ getTerminalReplay, isRemote: true });
      const paneBody = document.createElement("div");
      document.body.append(paneBody);

      controller.attachTerminalPane("workspace-1:shell-1", paneBody);
      await Promise.resolve();

      expect(getTerminalReplay).not.toHaveBeenCalled();
    } finally {
      resizeObserver.restore();
    }
  });

  test("remote: handleTerminalReplay resets an open terminal and writes replay before live frames", async () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views } = buildAttachController({ isRemote: true });
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;

      controller.handleTerminalReplay({ sessionId, data: "REPLAY", throughSeq: 5 });
      expect(view.term.reset).toHaveBeenCalledTimes(1);
      expect(view.term.write).toHaveBeenCalledWith("REPLAY", expect.any(Function));

      controller.handleTerminalData({ sessionId, data: "LIVE", seq: 6 });
      expect(view.term.write).toHaveBeenCalledWith("LIVE", expect.any(Function));
    } finally {
      resizeObserver.restore();
    }
  });

  test("replay suppresses only terminal replies and only until the newest replay finishes parsing", () => {
    const { controller, views, api } = buildAttachController();
    const sessionId = "ws:shell";
    controller.attachTerminalPane(sessionId, document.createElement("div"));
    const term = views.value.get(sessionId).term;
    const emit = term.onData.mock.calls[0][0];
    const old = vi.fn(),
      latest = vi.fn();
    controller.handleTerminalReplay({ sessionId, data: "one", onParsed: old });
    controller.handleTerminalReplay({ sessionId, data: "two", onParsed: latest });
    term.write.mock.calls[0][1]();
    expect(old).not.toHaveBeenCalled();
    emit("\x1b[?2;0;640;480S");
    emit("\x1b[24;80R");
    emit("\x1bP>|XTerm(390)\x1b\\");
    emit("\x1b[?997;1n");
    emit("\x1b[?0u");
    emit("\x1b_Gi=42;OK\x1b\\");
    emit("\x1b[A");
    emit("\x1b[24;80Rř");
    expect(api.writeTerminal.mock.calls).toEqual([
      [sessionId, "\x1b[A"],
      [sessionId, "\x1b[24;80Rř"],
    ]);
    term.write.mock.calls[1][1]();
    expect(latest).toHaveBeenCalledOnce();
    emit("\x1b[24;80R");
    expect(api.writeTerminal).toHaveBeenLastCalledWith(sessionId, "\x1b[24;80R");
  });

  test("a capped unopened pane keeps the replay boundary ahead of buffered live queries", () => {
    const { controller, views, api } = buildAttachController({}, { session: { replayMaxChars: 8 } });
    const sessionId = "ws:shell";
    const onParsed = vi.fn();
    controller.handleTerminalReplay({ sessionId, data: "HISTORY", throughSeq: 3, onParsed });
    controller.handleTerminalData({ sessionId, data: "LIVE", seq: 4 });
    controller.attachTerminalPane(sessionId, document.createElement("div"));
    const term = views.value.get(sessionId).term;
    expect(term.write.mock.calls).toEqual([
      ["TORY", expect.any(Function)],
      ["LIVE", expect.any(Function)],
    ]);
    const emit = term.onData.mock.calls[0][0];
    emit("\x1b[?1;0;256S");
    expect(api.writeTerminal).not.toHaveBeenCalled();
    term.write.mock.calls[0][1]();
    expect(onParsed).toHaveBeenCalledOnce();
    emit("\x1b[?1;0;256S");
    expect(api.writeTerminal.mock.calls).toEqual([[sessionId, "\x1b[?1;0;256S", 4]]);
  });

  test("replies follow the parsing frame across trimming and queued writes, without tagging keys", () => {
    const { controller, views, api } = buildAttachController({}, { session: { replayMaxChars: 8 } });
    const sessionId = "ws:shell";
    controller.handleTerminalData({ sessionId, data: "discard", seq: 1 });
    controller.handleTerminalData({ sessionId, data: "x\x1b[6n", seq: 2 });
    controller.handleTerminalData({ sessionId, data: "\x1b[6n", seq: 3 });
    controller.attachTerminalPane(sessionId, document.createElement("div"));
    const term = views.value.get(sessionId).term;
    controller.handleTerminalData({ sessionId, data: "\x1b[6n", seq: 4 });
    const emit = term.onData.mock.calls[0][0];
    const report = "\x1b[1;1R";
    for (const index of [0, 1, 2]) {
      expect(term.write.mock.calls[index][0]).toBe("\x1b[6n");
      emit(report);
      if (index === 0) emit("ř");
      term.write.mock.calls[index][1]();
    }
    expect(api.writeTerminal.mock.calls).toEqual([
      [sessionId, report, 2],
      [sessionId, "ř"],
      [sessionId, report, 3],
      [sessionId, report, 4],
    ]);
  });

  test("remote: readiness callback runs only after xterm parses the current replay", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views } = buildAttachController({ isRemote: true });
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;
      let parsed: (() => void) | undefined;
      view.term.write.mockImplementation((_data: string, callback?: () => void) => {
        parsed = callback;
      });
      const onParsed = vi.fn();
      controller.handleTerminalReplay({ sessionId, data: "REPLAY", throughSeq: 5, onParsed });
      expect(onParsed).not.toHaveBeenCalled();
      parsed?.();
      expect(onParsed).toHaveBeenCalledTimes(1);
    } finally {
      resizeObserver.restore();
    }
  });

  test("remote: disposing an unopened view cancels its staged replay callback", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller } = buildAttachController({ isRemote: true });
      const sessionId = "workspace-1:shell-1";
      controller.ensureTerminal(sessionId);
      const onParsed = vi.fn();
      controller.handleTerminalReplay({ sessionId, data: "REPLAY", onParsed });
      controller.disposeTerminalView(sessionId);
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      expect(onParsed).not.toHaveBeenCalled();
    } finally {
      resizeObserver.restore();
    }
  });

  test("remote: ignores a live frame with seq <= the replay throughSeq (defensive duplicate)", async () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, views } = buildAttachController({ isRemote: true });
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId)!;

      controller.handleTerminalReplay({ sessionId, data: "REPLAY", throughSeq: 5 });
      view.term.write.mockClear();

      controller.handleTerminalData({ sessionId, data: "dup", seq: 5 }); // <= throughSeq → dropped
      controller.handleTerminalData({ sessionId, data: "fresh", seq: 6 }); // > throughSeq → written
      expect(view.term.write).toHaveBeenCalledTimes(1);
      expect(view.term.write).toHaveBeenCalledWith("fresh", expect.any(Function));
    } finally {
      resizeObserver.restore();
    }
  });
});

describe("WebGL renderer selection", () => {
  test("waits for the configured font and uses successful WebglAddon activation as the capability check", async () => {
    let resolveFont: (value: FontFace[]) => void = () => {};
    const fontPromise = new Promise<FontFace[]>((resolve) => {
      resolveFont = resolve;
    });
    const fontLoad = installFontLoader(vi.fn(() => fontPromise));
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    expect(webglMockState.instances).toHaveLength(0);

    resolveFont([]);
    await flushPromises();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(fontLoad).toHaveBeenCalledWith(expect.stringContaining('"JetBrainsMono NFM"'));
    expect(webglMockState.instances).toHaveLength(1);
    expect(view.term.loadAddon).toHaveBeenCalledWith(webglMockState.instances[0]);
    expect(view.webglAttached).toBe(true);
    expect(view.webglAddon).toBe(webglMockState.instances[0]);
  });

  test("remote clients attempt WebGL and keep the same capability fallback", async () => {
    installFontLoader();
    const remote = buildAttachController({ isRemote: true });
    const remotePane = document.createElement("div");
    document.body.append(remotePane);

    remote.controller.attachTerminalPane("remote:shell", remotePane);
    await flushPromises();

    expect(webglMockState.instances).toHaveLength(1);
  });

  test("does not attempt WebGL when explicitly disabled", async () => {
    installFontLoader();
    const disabled = buildAttachController({
      isRemote: false,
      startupFlags: { disableWebgl: true },
    });
    const disabledPane = document.createElement("div");
    document.body.append(disabledPane);

    disabled.controller.attachTerminalPane("disabled:shell", disabledPane);
    await flushPromises();

    expect(webglMockState.instances).toHaveLength(0);
  });

  test("does not activate WebGL until FitAddon reports positive pane dimensions", async () => {
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    view.fitAddon.proposeDimensions.mockReturnValue(undefined);
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();

    expect(webglMockState.instances).toHaveLength(0);
    expect(view.webglAttachPending).toBe(false);
  });

  test("disposes a partially loaded addon and stays on DOM when activation throws", async () => {
    installFontLoader();
    webglMockState.failLoad = true;
    const logRenderer = vi.fn();
    const { controller, views } = buildAttachController({ isRemote: false, logRenderer });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(webglMockState.instances).toHaveLength(1);
    expect(webglMockState.instances[0].dispose).toHaveBeenCalledTimes(1);
    expect(view.webglAttached).toBe(false);
    expect(view.webglAddon).toBeNull();
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[webgl] unavailable; using DOM renderer",
      expect.objectContaining({ error: "WebGL2 unavailable" }),
    );
  });

  test("does not activate WebGL after the terminal view was pruned while its font was loading", async () => {
    let resolveFont: (value: FontFace[]) => void = () => {};
    installFontLoader(
      vi.fn(
        () =>
          new Promise<FontFace[]>((resolve) => {
            resolveFont = resolve;
          }),
      ),
    );
    const { controller } = buildAttachController({ isRemote: false });
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane("workspace-1:shell-1", paneBody);
    controller.pruneTerminalViews(new Set());
    resolveFont([]);
    await flushPromises();

    expect(webglMockState.instances).toHaveLength(0);
  });

  test("falls back on context loss, retries once fast, and does not enter a retry loop", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const firstAddon = webglMockState.instances[0];

    firstAddon.triggerContextLoss();
    expect(firstAddon.dispose).toHaveBeenCalledTimes(1);
    expect(view.webglAttached).toBe(false);
    expect(view.webglAddon).toBeNull();

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(2);
    expect(view.webglAttached).toBe(true);

    webglMockState.instances[1].triggerContextLoss();
    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(2);
    expect(view.webglAttached).toBe(false);
  });

  test("re-arms a visible pane on a slow cooldown instead of degrading to DOM for the session", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);

    // Loss 1 → fast retry, loss 2 → the fast budget is spent.
    webglMockState.instances[0].triggerContextLoss();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    webglMockState.instances[1].triggerContextLoss();
    expect(view.webglAttached).toBe(false);

    // Previously this was terminal ("until the pane is reattached"). Now the
    // still-visible pane heals itself on the slow cooldown.
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(3);
    expect(view.webglAttached).toBe(true);
  });

  test("stops re-arming after the loss budget is spent, and a healthy stretch replenishes it", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);

    // Burn the whole budget: 1 fast retry + 4 slow re-arms = 5 attempts.
    webglMockState.instances[0].triggerContextLoss();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      webglMockState.instances[attempt - 1].triggerContextLoss();
      await vi.advanceTimersByTimeAsync(60_000);
      await flushPromises();
    }
    expect(webglMockState.instances).toHaveLength(6);
    expect(view.webglAttached).toBe(true);

    // Sixth loss straight away → budget spent, no further re-arm.
    webglMockState.instances[5].triggerContextLoss();
    await vi.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(6);
    expect(view.webglAttached).toBe(false);

    // Recover by hand, run healthily for five minutes, then lose the context:
    // the budget resets, so the pane retries instead of staying on DOM.
    controller.detachTerminalPane(sessionId, paneBody);
    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(7);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    webglMockState.instances[6].triggerContextLoss();
    expect(view.webglContextLosses).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(8);
    expect(view.webglAttached).toBe(true);
  });

  test("cancels a pending context-loss retry when the pane is detached", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    webglMockState.instances[0].triggerContextLoss();
    controller.detachTerminalPane(sessionId, paneBody);

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(1);
  });

  test("releases the GL context of a detached pane and takes a fresh one on re-attach", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(view.webglAttached).toBe(true);

    controller.detachTerminalPane(sessionId, paneBody);
    // Still held during the grace period.
    expect(view.webglAttached).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(webglMockState.instances[0].dispose).toHaveBeenCalledTimes(1);
    expect(view.webglAttached).toBe(false);
    expect(view.webglAddon).toBeNull();

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(2);
    expect(view.webglAttached).toBe(true);
  });

  test("a detach/attach round trip inside the grace period does not cycle the GL context", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const firstAddon = webglMockState.instances[0];

    controller.detachTerminalPane(sessionId, paneBody);
    await vi.advanceTimersByTimeAsync(500);
    controller.attachTerminalPane(sessionId, paneBody);
    await vi.advanceTimersByTimeAsync(5_000);
    await flushPromises();

    expect(firstAddon.dispose).not.toHaveBeenCalled();
    expect(webglMockState.instances).toHaveLength(1);
    expect(view.webglAttached).toBe(true);
  });

  // The invariant is "once the grace period has elapsed" — during fast
  // switching the count is deliberately allowed to run higher, which is the
  // whole point of the debounce.
  test("after the grace period, live GL contexts settle at the number of attached panes", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const paneBody = document.createElement("div");
    document.body.append(paneBody);
    const sessionIds = ["workspace-1:shell-1", "workspace-1:shell-2", "workspace-1:shell-3"];

    // One pane, three sessions rotating through it — the classic workspace switch.
    for (const sessionId of sessionIds) {
      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    await flushPromises();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const live = [...(views.value as any).values()].filter((view: any) => view.webglAttached);
    const attached = document.querySelectorAll(".terminal-host").length;
    expect(attached).toBe(1);
    expect(live).toHaveLength(1);
  });

  test("a recovery attempt that fails to activate still schedules the next re-arm", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);

    // Context lost, and the GPU is still resetting when the fast retry runs.
    webglMockState.instances[0].triggerContextLoss();
    webglMockState.failLoad = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(view.webglAttached).toBe(false);

    // Without the re-arm on activation failure this pane would sit on the DOM
    // renderer until someone switched away and back.
    webglMockState.failLoad = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(view.webglAttached).toBe(true);
  });

  test("a recovery attempt that hits a zero-sized pane still schedules the next re-arm", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);

    // This exit path throws nothing, so it can't rely on the catch block.
    webglMockState.instances[0].triggerContextLoss();
    view.fitAddon.proposeDimensions.mockReturnValue(undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(1);
    expect(view.webglAttached).toBe(false);

    view.fitAddon.proposeDimensions.mockReturnValue({ cols: 80, rows: 24 });
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(view.webglAttached).toBe(true);
  });

  test("a first-ever activation failure does not start a retry loop", async () => {
    vi.useFakeTimers();
    installFontLoader();
    webglMockState.failLoad = true;
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(webglMockState.instances).toHaveLength(1);

    // A machine without WebGL2 must be told once, not polled forever.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flushPromises();
    expect(webglMockState.instances).toHaveLength(1);
    expect(view.webglRetryTimer).toBeNull();
  });

  test("prunes the WebGL addon before disposing the terminal", async () => {
    installFontLoader();
    const { controller, views } = buildAttachController({ isRemote: false });
    const sessionId = "workspace-1:shell-1";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);
    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const order: string[] = [];
    webglMockState.instances[0].dispose.mockImplementation(() => order.push("webgl"));
    view.term.dispose.mockImplementation(() => order.push("terminal"));

    controller.pruneTerminalViews(new Set());

    expect(order).toEqual(["webgl", "terminal"]);
  });
});

describe("terminal resize rendering", () => {
  test("does not full-refresh or send a PTY resize when fitted dimensions are unchanged", async () => {
    const resizeObserver = installFakeResizeObserver();
    const animationFrames = installFakeAnimationFrames();
    try {
      installFontLoader();
      const { controller, views, api } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId);
      view.term.refresh.mockClear();
      api.resizeTerminal.mockClear();

      resizeObserver.instances.at(-1)!.trigger(800, 600);
      animationFrames.flush();

      expect(view.term.refresh).not.toHaveBeenCalled();
      expect(api.resizeTerminal).not.toHaveBeenCalled();
    } finally {
      resizeObserver.restore();
    }
  });

  test("relies on FitAddon repaint when dimensions change instead of forcing a second full refresh", async () => {
    const resizeObserver = installFakeResizeObserver();
    const animationFrames = installFakeAnimationFrames();
    try {
      installFontLoader();
      const { controller, views, api } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId);
      view.term.refresh.mockClear();
      api.resizeTerminal.mockClear();
      view.fitAddon.fit.mockImplementationOnce(() => {
        view.term.cols = 100;
      });

      resizeObserver.instances.at(-1)!.trigger(1_000, 600);
      animationFrames.flush();

      expect(view.term.refresh).not.toHaveBeenCalled();
      expect(api.resizeTerminal).toHaveBeenCalledWith(sessionId, { cols: 100, rows: 24 });
    } finally {
      resizeObserver.restore();
    }
  });
});

// The mocked Terminal stores the registered custom key handler on the
// attachCustomKeyEventHandler vi.fn(). Pull it out so we can synthesize
// keyboard events without setting up a real xterm + DOM helper textarea.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getKeyHandler(view: any): (event: Partial<KeyboardEvent>) => boolean {
  const calls = view.term.attachCustomKeyEventHandler.mock.calls;
  if (calls.length === 0) throw new Error("attachCustomKeyEventHandler was never called");
  return calls[0][0];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getOscHandler(view: any, ident: number): (data: string) => boolean | Promise<boolean> {
  const call = view.term.parser.registerOscHandler.mock.calls.find(
    ([registeredIdent]: [number]) => registeredIdent === ident,
  );
  if (!call) throw new Error(`OSC ${ident} handler was never registered`);
  return call[1];
}

describe("terminal clipboard interoperability", () => {
  test("writes UTF-8 OSC 52 clipboard payloads", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    const previousClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      const { controller, views } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      controller.ensureTerminal(sessionId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId);
      const handler = getOscHandler(view, 52);
      const expected = "P\u0159\u00edli\u0161 \u017elu\u0165ou\u010dk\u00fd k\u016f\u0148";
      const bytes = new TextEncoder().encode(expected);
      const encoded = btoa(String.fromCharCode(...bytes));

      expect(handler(`c;${encoded}`)).toBe(true);
      await Promise.resolve();

      expect(writeText).toHaveBeenCalledWith(expected);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: previousClipboard, configurable: true });
    }
  });

  test("does not expose or overwrite the clipboard for OSC 52 queries and malformed payloads", () => {
    const writeText = vi.fn(() => Promise.resolve());
    const previousClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      const { controller, views } = buildAttachController();
      const sessionId = "workspace-1:shell-1";
      controller.ensureTerminal(sessionId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId);
      const handler = getOscHandler(view, 52);

      expect(handler("c;?")).toBe(true);
      expect(handler("c;not-valid-base64%%%")).toBe(true);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: previousClipboard, configurable: true });
    }
  });

  test("right mousedown is not also delivered to a mouse-reporting terminal application", () => {
    const { controller, views } = buildAttachController();
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const xtermScreen = document.createElement("div");
    const terminalMouseHandler = vi.fn();
    xtermScreen.addEventListener("mousedown", terminalMouseHandler);
    view.mount.appendChild(xtermScreen);

    xtermScreen.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true }));

    expect(terminalMouseHandler).not.toHaveBeenCalled();
  });

  test("right-click paste logs (and does not throw) when clipboard.readText() rejects", async () => {
    // On the remote/web transport, navigator.clipboard.readText() is commonly
    // unavailable (insecure context / no permission) and rejects every time —
    // this must not surface as an unhandled promise rejection.
    const readText = vi.fn(() => Promise.reject(new Error("not allowed")));
    const previousClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { readText },
      configurable: true,
    });
    try {
      const logRenderer = vi.fn();
      const { controller, views } = buildAttachController({ isRemote: true, logRenderer });
      const sessionId = "workspace-1:shell-1";
      controller.ensureTerminal(sessionId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (views.value as any).get(sessionId);

      expect(() => {
        view.mount.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      }).not.toThrow();

      // Flush the tryImagePasteToTerminal().then() chain and the
      // readText().then().catch() chain that follows it.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(readText).toHaveBeenCalled();
      expect(view.term.paste).not.toHaveBeenCalled();
      expect(logRenderer).toHaveBeenCalledWith(
        "warn",
        "[terminal-clipboard] right-click paste failed",
        expect.objectContaining({ error: "not allowed" }),
      );
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: previousClipboard, configurable: true });
    }
  });
});

describe("image paste into an SSH tab", () => {
  const sessionId = "workspace-1:ssh-1";
  const target = { workspaceId: "workspace-1", panelId: "ssh-1" };
  const localPath = "/tmp/shots/strideterm-1.png";

  function paste(apiOverrides: Record<string, unknown>) {
    const built = buildAttachController({
      isRemote: false,
      pasteClipboardImageForTerminal: vi.fn(async () => ({ ok: true, path: localPath, source: "saved" })),
      getSshPasteTarget: vi.fn(() => target),
      ...apiOverrides,
    });
    built.controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (built.views.value as any).get(sessionId);
    const fire = async () => {
      view.mount.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await flushPromises();
    };
    return { ...built, fire };
  }

  beforeEach(() => {
    mockShowError.mockClear();
    mockPushToast.mockClear();
    mockDismissToast.mockClear();
  });

  test("uploads the screenshot and types the remote path", async () => {
    const sshFilePasteImage = vi.fn(async () => ({ path: "/home/a/.strideterm/paste/strideterm-1.png" }));
    const { api, fire } = paste({ sshFilePasteImage });

    await fire();

    expect(sshFilePasteImage).toHaveBeenCalledWith({ ...target, localPath });
    expect(api.writeTerminal).toHaveBeenCalledWith(sessionId, '"/home/a/.strideterm/paste/strideterm-1.png"');
    expect(mockPushToast).not.toHaveBeenCalled();
  });

  test("falls back to the local path for a host without SFTP", async () => {
    const sshFilePasteImage = vi.fn(() =>
      Promise.reject(Object.assign(new Error("no sftp"), { code: "unsupported-host" })),
    );
    const { api, fire } = paste({ sshFilePasteImage });

    await fire();

    expect(api.writeTerminal).toHaveBeenCalledWith(sessionId, `"${localPath}"`);
    expect(mockShowError).not.toHaveBeenCalled();
  });

  test("types nothing and reports an upload failure", async () => {
    const sshFilePasteImage = vi.fn(() =>
      Promise.reject(Object.assign(new Error("Connect the SSH tab first."), { code: "not-connected" })),
    );
    const { api, fire } = paste({ sshFilePasteImage });

    await fire();

    expect(api.writeTerminal).not.toHaveBeenCalled();
    expect(mockShowError).toHaveBeenCalledWith(
      "Paste image failed",
      "Couldn't upload the screenshot to the SSH host: Connect the SSH tab first.",
      expect.anything(),
    );
  });

  test("a terminal that is not an SSH tab keeps typing the local path", async () => {
    const sshFilePasteImage = vi.fn();
    const { api, fire } = paste({ sshFilePasteImage, getSshPasteTarget: vi.fn(() => null) });

    await fire();

    expect(sshFilePasteImage).not.toHaveBeenCalled();
    expect(api.writeTerminal).toHaveBeenCalledWith(sessionId, `"${localPath}"`);
  });

  test("a slow upload shows a toast that is removed when it settles, and a second paste is ignored", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { path: string }) => void;
      const sshFilePasteImage = vi.fn(() => new Promise<{ path: string }>((resolve) => (finish = resolve)));
      const { api, fire } = paste({ sshFilePasteImage });

      await fire();
      await vi.advanceTimersByTimeAsync(400);
      await fire();

      expect(mockPushToast).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 0 }));
      expect(sshFilePasteImage).toHaveBeenCalledTimes(1);

      finish({ path: "/r/p.png" });
      await vi.advanceTimersByTimeAsync(0);

      expect(mockDismissToast).toHaveBeenCalledWith("toast-1");
      expect(api.writeTerminal).toHaveBeenCalledWith(sessionId, '"/r/p.png"');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("image paste in a window whose backend is another machine", () => {
  const sessionId = "workspace-1:shell-1";
  const payload = {
    meta: { platform: "linux" },
    appState: {
      workspaces: [{ id: "workspace-1", cwd: "/home/dev/proj", panels: [{ id: "shell-1", title: "t", command: "" }] }],
    },
  };

  function remote(apiOverrides: Record<string, unknown> = {}) {
    const built = buildAttachController(
      {
        isRemote: true,
        attachmentUploadBegin: vi.fn(async () => ({ transferId: "xfer", chunkBytes: 1024, received: 0 })),
        attachmentUploadChunk: vi.fn(async (req: { offset: number }) => ({ received: req.offset + 3 })),
        attachmentUploadFinish: vi.fn(async () => ({
          transferId: "xfer",
          path: ".strideterm/attachments/xfer/shot.png",
          size: 3,
          sha256: "a".repeat(64),
          name: "shot.png",
        })),
        attachmentUploadCancel: vi.fn(async () => undefined),
        ...apiOverrides,
      },
      {},
      payload,
    );
    built.controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (built.views.value as any).get(sessionId);
    const firePaste = async (files: unknown[]) => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      event.clipboardData = { files, items: [] };
      view.mount.dispatchEvent(event);
      await flushPromises();
      return event;
    };
    return { ...built, firePaste };
  }

  const png = {
    name: "image.png",
    type: "image/png",
    size: 3,
    slice: () => ({ arrayBuffer: async () => new Uint8Array(3).buffer }),
  };

  beforeEach(() => {
    mockShowError.mockClear();
    mockPushToast.mockClear();
  });

  test("uploads the pasted image to the workspace and types the path on the backend machine", async () => {
    vi.stubGlobal(
      "File",
      class {
        size = 3;
        constructor(
          _parts: unknown[],
          public name: string,
          public options: { type: string },
        ) {}
        get type() {
          return this.options.type;
        }
        slice = png.slice;
      },
    );
    try {
      const { api, firePaste } = remote();
      const event = await firePaste([png]);
      expect(event.defaultPrevented).toBe(true);
      expect((api as Record<string, unknown>).attachmentUploadBegin).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: "workspace-1",
          name: expect.stringMatching(/^pasted-\d{8}-\d{6}\.png$/),
        }),
      );
      expect(api.writeTerminal).toHaveBeenCalledWith(
        sessionId,
        "/home/dev/proj/.strideterm/attachments/xfer/shot.png ",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("leaves a text paste and a window without the upload API alone", async () => {
    const { api, firePaste } = remote();
    const text = await firePaste([]);
    expect(text.defaultPrevented).toBe(false);
    expect((api as Record<string, unknown>).attachmentUploadBegin).not.toHaveBeenCalled();

    const without = remote({ attachmentUploadBegin: undefined });
    const event = await without.firePaste([png]);
    expect(event.defaultPrevented).toBe(false);
    expect(without.api.writeTerminal).not.toHaveBeenCalled();
  });

  test("types nothing and reports the server sentence when the upload is refused", async () => {
    const sentence = "Attachments are not available in SSH workspaces.";
    const { api, firePaste } = remote({
      attachmentUploadBegin: vi.fn(async () => {
        throw new Error(sentence);
      }),
    });
    vi.stubGlobal(
      "File",
      class {
        constructor(
          _p: unknown[],
          public name: string,
          public options: { type: string },
        ) {}
        get type() {
          return this.options.type;
        }
        get size() {
          return 3;
        }
        slice = png.slice;
      },
    );
    try {
      await firePaste([png]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(api.writeTerminal).not.toHaveBeenCalled();
    expect(mockShowError).toHaveBeenCalledWith("Upload failed", sentence, expect.anything());
  });
});

describe("search addon wiring", () => {
  test("ensureTerminal attaches a SearchAddon and getSearchAddon returns it", () => {
    const { controller, views } = buildAttachController();
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(view.searchAddon).toBeDefined();
    expect(view.searchAddon.findNext).toBeTypeOf("function");
    expect(controller.getSearchAddon(sessionId)).toBe(view.searchAddon);
  });

  test("getSearchAddon returns null for an unknown session", () => {
    const { controller } = buildAttachController();
    expect(controller.getSearchAddon("does-not-exist")).toBeNull();
  });
});

describe("Ctrl/Cmd+F key handler", () => {
  test("Ctrl+F keydown fires onSearchRequested(sessionId) and swallows the event", () => {
    const onSearchRequested = vi.fn();
    const { controller, views } = buildAttachController({ onSearchRequested });
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const handler = getKeyHandler(view);

    const result = handler({
      type: "keydown",
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    });

    expect(onSearchRequested).toHaveBeenCalledWith(sessionId);
    expect(result).toBe(false);
  });

  test("Ctrl+Shift+F does NOT fire onSearchRequested (preserves shell binding)", () => {
    const onSearchRequested = vi.fn();
    const { controller, views } = buildAttachController({ onSearchRequested });
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const handler = getKeyHandler(view);

    handler({
      type: "keydown",
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    });

    expect(onSearchRequested).not.toHaveBeenCalled();
  });

  test("plain 'f' (no modifier) does NOT fire onSearchRequested", () => {
    const onSearchRequested = vi.fn();
    const { controller, views } = buildAttachController({ onSearchRequested });
    const sessionId = "workspace-1:shell-1";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const handler = getKeyHandler(view);

    handler({
      type: "keydown",
      key: "f",
      code: "KeyF",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    });

    expect(onSearchRequested).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Visual profile switch — terminal view retention
// ---------------------------------------------------------------------------

describe("visual profile switch — handleTerminalData and pruneTerminalViews", () => {
  test("detached (opened but DOM-removed) view still receives terminal:data via direct write", () => {
    const { controller, views } = buildAttachController();
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);

    const paneBody = document.createElement("div");
    document.body.appendChild(paneBody);
    controller.attachTerminalPane(sessionId, paneBody);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const writeSpy = vi.spyOn(view.term, "write");

    // Detach — simulates profile switch removing DOM node; view.opened stays true.
    controller.detachTerminalPane(sessionId, paneBody);
    expect(view.opened).toBe(true); // sanity: opened flag unchanged after detach

    // Data arrives while hidden — must write directly to term (view.opened is true).
    controller.handleTerminalData({ sessionId, data: "background output" });

    expect(writeSpy).toHaveBeenCalledWith("background output", expect.any(Function));
  });

  test("unopened view buffers terminal:data and flushes it on attachTerminalPane", () => {
    const { controller, views, buffers } = buildAttachController();
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);

    // View exists but has not been opened yet — data must be buffered.
    controller.handleTerminalData({ sessionId, data: "queued data" });
    expect(buffers.value.get(sessionId)).toBe("queued data");

    // Open/attach — should flush the buffer.
    const paneBody = document.createElement("div");
    document.body.appendChild(paneBody);
    controller.attachTerminalPane(sessionId, paneBody);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(view.term.write).toHaveBeenCalledWith("queued data", expect.any(Function));
    // Buffer cleared after flush.
    expect(buffers.value.get(sessionId)).toBeUndefined();
  });

  // Krok 4 — renderer buffer cap for unopened sessions.
  test("unopened buffer is trimmed from the left to session.replayMaxChars", () => {
    const cap = 100;
    const { controller, buffers } = buildAttachController({}, { session: { replayMaxChars: cap } });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);

    // Push more than the cap across several chunks.
    for (let i = 0; i < 50; i++) controller.handleTerminalData({ sessionId, data: "0123456789" }); // 500 chars

    const buffered = buffers.value.get(sessionId)!;
    expect(buffered.length).toBe(cap);
    // Content is the most-recent suffix of the full stream.
    expect(buffered).toBe("0123456789".repeat(50).slice(-cap));
  });

  test("trimmed buffer flushes the trimmed content on attach, then clears", () => {
    const cap = 30;
    const { controller, views, buffers } = buildAttachController({}, { session: { replayMaxChars: cap } });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    controller.handleTerminalData({ sessionId, data: "X".repeat(100) });
    expect(buffers.value.get(sessionId)!.length).toBe(cap);

    const paneBody = document.createElement("div");
    document.body.appendChild(paneBody);
    controller.attachTerminalPane(sessionId, paneBody);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    expect(view.term.write).toHaveBeenCalledWith("X".repeat(cap), expect.any(Function));
    expect(buffers.value.get(sessionId)).toBeUndefined();
  });

  test("buffer below the cap is byte-for-byte unchanged", () => {
    const { controller, buffers } = buildAttachController({}, { session: { replayMaxChars: 1000 } });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    controller.handleTerminalData({ sessionId, data: "hello" });
    controller.handleTerminalData({ sessionId, data: " world" });
    expect(buffers.value.get(sessionId)).toBe("hello world");
  });

  test("pruneTerminalViews does NOT dispose views whose session is in the valid set", () => {
    const { controller, views } = buildAttachController();
    controller.ensureTerminal("ws-a:sh");
    controller.ensureTerminal("ws-b:sh");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const viewA = (views.value as any).get("ws-a:sh");
    const disposeSpy = vi.spyOn(viewA.term, "dispose");

    // Both sessions are valid (desktop all-profile retention).
    controller.pruneTerminalViews(new Set(["ws-a:sh", "ws-b:sh"]));

    expect(disposeSpy).not.toHaveBeenCalled();
  });

  test("pruneTerminalViews DOES dispose views whose session is NOT in the valid set", () => {
    const { controller, views } = buildAttachController();
    controller.ensureTerminal("ws-a:sh");
    controller.ensureTerminal("ws-b:sh");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const viewA = (views.value as any).get("ws-a:sh");
    const disposeSpy = vi.spyOn(viewA.term, "dispose");

    // Only ws-b:sh is valid — ws-a:sh (deleted workspace) must be pruned.
    controller.pruneTerminalViews(new Set(["ws-b:sh"]));

    expect(disposeSpy).toHaveBeenCalled();
  });
});

describe("path-link providers — shared error reporting (reportOpenPathError)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setLine(view: any, text: string) {
    view.term.buffer.active.getLine = () => ({ translateToString: () => text });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function getProviders(view: any) {
    const calls = view.term.registerLinkProvider.mock.calls;
    // Registration order in ensureTerminal: file-path provider, then the
    // file:// URL provider.
    return { pathProvider: calls[0][0], fileUrlProvider: calls[1][0] };
  }

  test("path-link provider: a 'not ok' result routes through reportOpenPathError", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => ({ ok: false, error: "boom" }));
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    setLine(view, "/usr/local/bin/mytool");
    const { pathProvider } = getProviders(view);

    const callback = vi.fn();
    pathProvider.provideLinks(1, callback);
    const links = callback.mock.calls[0][0];
    expect(links).toHaveLength(1);

    links[0].activate();
    await flushPromises();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "boom — /usr/local/bin/mytool",
      {
        profileId: "test-profile",
      },
    );
  });

  test("path-link provider: names the path the backend resolved, not the relative text that was clicked", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => ({ ok: false, error: "File not found", absPath: "/repo/src/gone.ts" }));
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    setLine(view, "./src/gone.ts");
    const { pathProvider } = getProviders(view);

    const callback = vi.fn();
    pathProvider.provideLinks(1, callback);
    callback.mock.calls[0][0][0].activate();
    await flushPromises();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "File not found — /repo/src/gone.ts",
      { profileId: "test-profile" },
    );
  });

  test("path-link provider: a rejected openTerminalPath call routes through reportOpenPathError", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => {
      throw new Error("network down");
    });
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    setLine(view, "/usr/local/bin/mytool");
    const { pathProvider } = getProviders(view);

    const callback = vi.fn();
    pathProvider.provideLinks(1, callback);
    const links = callback.mock.calls[0][0];

    links[0].activate();
    await flushPromises();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "network down — /usr/local/bin/mytool",
      { profileId: "test-profile" },
    );
  });

  test("file:// URL provider: a 'not ok' result routes through reportOpenPathError", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => ({ ok: false, error: "boom" }));
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    setLine(view, "see file:///usr/local/bin/mytool for details");
    const { fileUrlProvider } = getProviders(view);

    const callback = vi.fn();
    fileUrlProvider.provideLinks(1, callback);
    const links = callback.mock.calls[0][0];
    expect(links).toHaveLength(1);

    links[0].activate();
    await flushPromises();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "boom — /usr/local/bin/mytool",
      {
        profileId: "test-profile",
      },
    );
  });

  test("file:// URL provider: a rejected openTerminalPath call routes through reportOpenPathError", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => {
      throw new Error("network down");
    });
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    setLine(view, "see file:///usr/local/bin/mytool for details");
    const { fileUrlProvider } = getProviders(view);

    const callback = vi.fn();
    fileUrlProvider.provideLinks(1, callback);
    const links = callback.mock.calls[0][0];

    links[0].activate();
    await flushPromises();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "network down — /usr/local/bin/mytool",
      { profileId: "test-profile" },
    );
  });

  test("all 4 sites route through exactly one shared implementation (identical title + options shape)", async () => {
    mockShowError.mockClear();
    const openTerminalPath = vi.fn(async () => ({ ok: false, error: "boom" }));
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    const sessionId = "ws-a:sh";
    controller.ensureTerminal(sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const view = (views.value as any).get(sessionId);
    const { pathProvider, fileUrlProvider } = getProviders(view);

    setLine(view, "/usr/local/bin/mytool");
    const cb1 = vi.fn();
    pathProvider.provideLinks(1, cb1);
    cb1.mock.calls[0][0][0].activate();
    await flushPromises();

    setLine(view, "see file:///usr/local/bin/mytool for details");
    const cb2 = vi.fn();
    fileUrlProvider.provideLinks(1, cb2);
    cb2.mock.calls[0][0][0].activate();
    await flushPromises();

    expect(mockShowError).toHaveBeenCalledTimes(2);
    // Both providers' error paths produce the same title + { profileId }
    // shape — evidence they share the one reportOpenPathError implementation
    // rather than each formatting its own toast independently.
    for (const call of mockShowError.mock.calls) {
      expect(call[0]).toBe("Couldn't open a path from the terminal");
      expect(call[2]).toEqual({ profileId: "test-profile" });
    }
  });
});

describe("terminal performance diagnostics", () => {
  test("does not collect interval counters while diagnostics are disabled", () => {
    const { controller } = buildAttachController();
    const sessionId = "diag:shell-1";
    controller.handleTerminalData({ sessionId, data: "hello world" });
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.intervalMs).toBeNull();
    expect(snap.dataChunks).toBe(0);
    expect(snap.dataBytes).toBe(0);
  });

  test("counts received data chunks and bytes, with per-session breakdown", () => {
    const { controller } = buildAttachController();
    controller.setDiagnosticsEnabled(true);
    controller.handleTerminalData({ sessionId: "diag:a", data: "abc" });
    controller.handleTerminalData({ sessionId: "diag:a", data: "de" });
    controller.handleTerminalData({ sessionId: "diag:b", data: "z" });
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.dataChunks).toBe(3);
    expect(snap.dataBytes).toBe(6);
    const a = snap.topSessions.find((s) => s.sessionId === "diag:a");
    expect(a).toMatchObject({ dataChunks: 2, dataBytes: 5 });
  });

  test("counts render events and rows exactly once (single onRender listener)", () => {
    const { controller, views } = buildAttachController();
    const sessionId = "diag:render";
    controller.ensureTerminal(sessionId);
    controller.setDiagnosticsEnabled(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const term = (views.value as any).get(sessionId)!.term;
    // A single onRender registration means one increment per render, not N.
    expect(term.onRender).toHaveBeenCalledTimes(1);
    term.triggerRender(0, 4); // 5 rows
    term.triggerRender(2, 2); // 1 row
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.renderEvents).toBe(2);
    expect(snap.renderedRows).toBe(6);
  });

  test("snapshot returns deltas then resets the interval", () => {
    const { controller } = buildAttachController();
    controller.setDiagnosticsEnabled(true);
    controller.handleTerminalData({ sessionId: "diag:a", data: "abcd" });
    const first = controller.getDiagnosticsSnapshot();
    expect(first.dataBytes).toBe(4);
    // Nothing new since the reset → the next snapshot starts clean.
    const second = controller.getDiagnosticsSnapshot();
    expect(second.dataChunks).toBe(0);
    expect(second.dataBytes).toBe(0);
  });

  test("disposing the terminal removes the diagnostic render listener", () => {
    const { controller, views } = buildAttachController();
    const sessionId = "diag:dispose";
    controller.ensureTerminal(sessionId);
    controller.setDiagnosticsEnabled(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const term = (views.value as any).get(sessionId)!.term;
    controller.pruneTerminalViews(new Set());
    // Handler was disposed → further renders on the (removed) term are ignored.
    term.triggerRender(0, 9);
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.renderEvents).toBe(0);
    expect(snap.liveViews).toBe(0);
  });

  // Parking hidden panes (A1) means most live views legitimately have no
  // renderer. Counting those as DOM fallbacks would report an epidemic that
  // isn't happening — and would hide the one number the fix is judged on.
  test("reports parked views separately instead of counting them as DOM fallbacks", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller } = buildAttachController({ isRemote: false });
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane("diag:visible", paneBody);
    await flushPromises();
    controller.ensureTerminal("diag:parked-1");
    controller.ensureTerminal("diag:parked-2");

    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.liveViews).toBe(3);
    expect(snap.webglRenderers).toBe(1);
    expect(snap.domRenderers).toBe(0);
    expect(snap.parkedViews).toBe(2);
  });

  test("a pane whose context was released on detach counts as parked, not DOM", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller } = buildAttachController({ isRemote: false });
    const sessionId = "diag:detached";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);

    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    controller.detachTerminalPane(sessionId, paneBody);
    await vi.advanceTimersByTimeAsync(2_000);

    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.webglRenderers).toBe(0);
    expect(snap.domRenderers).toBe(0);
    expect(snap.parkedViews).toBe(1);
  });

  test("distinguishes a resize callback without a size change from a real resize", async () => {
    const resizeObserver = installFakeResizeObserver();
    const animationFrames = installFakeAnimationFrames();
    try {
      installFontLoader();
      const { controller, views } = buildAttachController();
      const sessionId = "diag:resize";
      const paneBody = document.createElement("div");
      document.body.append(paneBody);
      controller.attachTerminalPane(sessionId, paneBody);
      await flushPromises();
      animationFrames.flush();
      controller.setDiagnosticsEnabled(true); // fresh baseline after attach

      // Same fitted size → callback fires but is not a real dimension change.
      resizeObserver.instances.at(-1)!.trigger(800, 600);
      animationFrames.flush();
      let snap = controller.getDiagnosticsSnapshot();
      expect(snap.resizeCallbacks).toBeGreaterThanOrEqual(1);
      expect(snap.resizeChanges).toBe(0);

      // Now the fitted dimensions actually change → counted as a real resize.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (views.value as any).get(sessionId)!.term.cols = 100;
      resizeObserver.instances.at(-1)!.trigger(1000, 600);
      animationFrames.flush();
      snap = controller.getDiagnosticsSnapshot();
      expect(snap.resizeChanges).toBe(1);
    } finally {
      resizeObserver.restore();
    }
  });

  test("increments WebGL attach-failure counter on the DOM fallback", async () => {
    installFontLoader();
    webglMockState.failLoad = true;
    const { controller } = buildAttachController({ isRemote: false });
    const sessionId = "diag:webgl-fail";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);
    controller.setDiagnosticsEnabled(true);
    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.webglAttachFailures).toBe(1);
    expect(snap.domRenderers).toBe(1);
    expect(snap.webglRenderers).toBe(0);
  });

  test("increments context-loss and fallback counters when the GL context is lost", async () => {
    vi.useFakeTimers();
    installFontLoader();
    const { controller } = buildAttachController({ isRemote: false });
    const sessionId = "diag:webgl-loss";
    const paneBody = document.createElement("div");
    document.body.append(paneBody);
    controller.setDiagnosticsEnabled(true);
    controller.attachTerminalPane(sessionId, paneBody);
    await flushPromises();
    webglMockState.instances[0].triggerContextLoss();
    const snap = controller.getDiagnosticsSnapshot();
    expect(snap.webglContextLosses).toBe(1);
    expect(snap.webglFallbacks).toBe(1);
  });
});

describe("path-link providers — soft-wrapped lines", () => {
  // Models an xterm buffer where every row after the first is a soft-wrap
  // continuation: `isWrapped` is true and only the final row is right-trimmed,
  // exactly as the real buffer reports it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setWrappedLines(view: any, rows: string[]) {
    view.term.buffer.active.getLine = (idx: number) =>
      idx < 0 || idx >= rows.length
        ? undefined
        : {
            isWrapped: idx > 0,
            translateToString: (trimRight: boolean) => (trimRight ? rows[idx].replace(/\s+$/, "") : rows[idx]),
          };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function getProviders(view: any) {
    const calls = view.term.registerLinkProvider.mock.calls;
    return { pathProvider: calls[0][0], fileUrlProvider: calls[1][0] };
  }

  function buildView() {
    const openTerminalPath = vi.fn(async () => ({ ok: true }));
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    controller.ensureTerminal("ws-a:sh");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { view: (views.value as any).get("ws-a:sh"), openTerminalPath };
  }

  // The regression from the bug report: a path wrapped mid-way was detected as
  // two fragments, and clicking the tail row tried to open the meaningless
  // relative path "epo/acf-mobile-bff/..." — which the backend then rejected.
  const HEAD = "see /Users/petr/_Development/acfspa-mono-r";
  const TAIL = "epo/acf-mobile-bff/ResponseMapper.kt:117";
  const FULL_PATH = "/Users/petr/_Development/acfspa-mono-repo/acf-mobile-bff/ResponseMapper.kt";

  test.each([
    ["the head row", 1],
    ["the tail row", 2],
  ])("path-link provider: rejoins a wrapped path when hovering %s", (_label, hoveredRow) => {
    const { view } = buildView();
    setWrappedLines(view, [HEAD, TAIL]);

    const callback = vi.fn();
    getProviders(view).pathProvider.provideLinks(hoveredRow, callback);
    const links = callback.mock.calls[0][0];

    expect(links).toHaveLength(1);
    expect(links[0].text).toBe(`${FULL_PATH}:117`);
    // Starts right after "see " on row 1, ends on the last cell of row 2.
    expect(links[0].range.start).toEqual({ x: 5, y: 1 });
    expect(links[0].range.end).toEqual({ x: TAIL.length, y: 2 });
  });

  test("path-link provider: opens the rejoined path, not the wrapped fragment", async () => {
    const { view, openTerminalPath } = buildView();
    setWrappedLines(view, [HEAD, TAIL]);

    const callback = vi.fn();
    getProviders(view).pathProvider.provideLinks(2, callback);
    callback.mock.calls[0][0][0].activate();
    await flushPromises();

    expect(openTerminalPath).toHaveBeenCalledWith(expect.objectContaining({ path: FULL_PATH, line: 117 }));
  });

  test("file:// provider: rejoins a wrapped URL", () => {
    const { view } = buildView();
    setWrappedLines(view, ["open file:///Users/petr/very-lo", "ng-name/report.html now"]);

    const callback = vi.fn();
    getProviders(view).fileUrlProvider.provideLinks(2, callback);
    const links = callback.mock.calls[0][0];

    expect(links).toHaveLength(1);
    expect(links[0].text).toBe("file:///Users/petr/very-long-name/report.html");
    expect(links[0].range.start).toEqual({ x: 6, y: 1 });
    expect(links[0].range.end).toEqual({ x: 19, y: 2 });
  });

  test("an unwrapped line still yields a single-row range", () => {
    const { view } = buildView();
    setWrappedLines(view, ["build failed at /usr/local/bin/mytool"]);

    const callback = vi.fn();
    getProviders(view).pathProvider.provideLinks(1, callback);
    const links = callback.mock.calls[0][0];

    expect(links).toHaveLength(1);
    // "/usr/local/bin/mytool" is 21 cells starting at column 17.
    expect(links[0].range).toEqual({ start: { x: 17, y: 1 }, end: { x: 37, y: 1 } });
  });
});

describe("internal path opener — out-of-workspace fallback", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function openLink(view: any, line: string) {
    view.term.buffer.active.getLine = () => ({ translateToString: () => line });
    const callback = vi.fn();
    view.term.registerLinkProvider.mock.calls[0][0].provideLinks(1, callback);
    callback.mock.calls[0][0][0].activate();
  }

  function buildInternalOpener() {
    // First call answers as internal mode does; the retry carries forceSystem.
    const openTerminalPath = vi.fn(async (req: { path: string; forceSystem?: boolean }) =>
      req.forceSystem
        ? { ok: true, absPath: req.path }
        : { ok: true, internal: true, absPath: "/tmp/scratch/notes.md" },
    );
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    controller.ensureTerminal("ws-a:sh");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { view: (views.value as any).get("ws-a:sh"), openTerminalPath };
  }

  // mockShowError is shared with the describes above, which clear it on entry
  // rather than on exit — so reset before, not after.
  beforeEach(() => {
    internalViewer.openFileAbsPath.mockClear();
    internalViewer.openFileAbsPath.mockResolvedValue(true);
    mockShowError.mockClear();
  });

  afterEach(() => {
    internalViewer.workspace = null;
  });

  test.each([
    ["src/notes.md#L42-L58", { line: 42, endLine: 58 }],
    ["src/notes.md#L42", { line: 42, endLine: 42 }],
    ["src/notes.md:42:5", { line: 42, column: 5 }],
  ] as const)("opens %s at the requested position in Files", async (link, position) => {
    internalViewer.workspace = { cwd: "/tmp/scratch", panels: [{ id: "p1", command: "__files__" }] };
    const { view, openTerminalPath } = buildInternalOpener();
    openLink(view, link);
    for (let i = 0; i < 4; i++) await flushPromises();
    expect(openTerminalPath).toHaveBeenCalledWith(expect.objectContaining({ path: "src/notes.md", line: 42 }));
    expect(internalViewer.openFileAbsPath).toHaveBeenCalledWith("/tmp/scratch/notes.md", position);
  });

  test("keeps a line range when opening a file URL containing an encoded space", async () => {
    internalViewer.workspace = { cwd: "/tmp/scratch", panels: [{ id: "p1", command: "__files__" }] };
    const { view, openTerminalPath } = buildInternalOpener();
    view.term.buffer.active.getLine = () => ({ translateToString: () => "file:///tmp/scratch/a%20b.md#L3-L5" });
    const callback = vi.fn();
    view.term.registerLinkProvider.mock.calls[1][0].provideLinks(1, callback);
    callback.mock.calls[0][0][0].activate();
    for (let i = 0; i < 4; i++) await flushPromises();
    expect(openTerminalPath).toHaveBeenCalledWith(expect.objectContaining({ path: "/tmp/scratch/a b.md", line: 3 }));
    expect(internalViewer.openFileAbsPath).toHaveBeenCalledWith("/tmp/scratch/notes.md", { line: 3, endLine: 5 });
  });

  test("hands a path the Files pane can't reach to the OS opener", async () => {
    internalViewer.workspace = { cwd: "/repo", panels: [{ id: "p1", command: "__files__" }] };
    // The Files pane is rooted at /repo, so /tmp/scratch/notes.md is out of reach.
    internalViewer.openFileAbsPath.mockResolvedValue(false);
    const { view, openTerminalPath } = buildInternalOpener();

    openLink(view, "wrote /tmp/scratch/notes.md");
    for (let i = 0; i < 4; i++) await flushPromises();

    expect(openTerminalPath).toHaveBeenLastCalledWith({ path: "/tmp/scratch/notes.md", forceSystem: true });
    expect(mockShowError).not.toHaveBeenCalled();
  });

  test("stays in the Files pane for a path inside the workspace", async () => {
    internalViewer.workspace = { cwd: "/repo", panels: [{ id: "p1", command: "__files__" }] };
    const { view, openTerminalPath } = buildInternalOpener();

    openLink(view, "wrote /tmp/scratch/notes.md");
    for (let i = 0; i < 4; i++) await flushPromises();

    expect(openTerminalPath).toHaveBeenCalledTimes(1);
    expect(mockShowError).not.toHaveBeenCalled();
  });

  test("surfaces an error when the OS opener also fails", async () => {
    internalViewer.workspace = { cwd: "/repo", panels: [{ id: "p1", command: "__files__" }] };
    internalViewer.openFileAbsPath.mockResolvedValue(false);
    const openTerminalPath = vi.fn(async (req: { path: string; forceSystem?: boolean }) =>
      req.forceSystem
        ? { ok: false, error: "no application knows how to open this" }
        : { ok: true, internal: true, absPath: "/tmp/scratch/notes.md" },
    );
    const { controller, views } = buildAttachController({ isRemote: false, openTerminalPath });
    controller.ensureTerminal("ws-a:sh");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    openLink((views.value as any).get("ws-a:sh"), "wrote /tmp/scratch/notes.md");
    for (let i = 0; i < 5; i++) await flushPromises();

    expect(mockShowError).toHaveBeenCalledWith(
      "Couldn't open a path from the terminal",
      "no application knows how to open this — /tmp/scratch/notes.md",
      { profileId: "test-profile" },
    );
  });
});

describe("delta replay", () => {
  const sessionId = "workspace-1:shell-1";

  function open() {
    const { controller, views } = buildAttachController({ isRemote: true });
    controller.attachTerminalPane(sessionId, document.createElement("div"));
    const term = views.value.get(sessionId)!.term;
    controller.handleTerminalReplay({ sessionId, data: "REPLAY", throughSeq: 5, epoch: "e" });
    term.reset.mockClear();
    term.write.mockClear();
    return { controller, term };
  }
  const delta = (data: string, fromSeq: number, throughSeq: number, onParsed?: () => void) => ({
    sessionId,
    data,
    epoch: "e",
    delta: true,
    fromSeq,
    throughSeq,
    onParsed,
  });

  test("appends without a reset, reports parsed for an empty one, and advances with live frames", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, term } = open();
      controller.handleTerminalData({ sessionId, data: "L", seq: 6 });
      expect(controller.terminalHave(sessionId)).toEqual({ epoch: "e", seq: 6 });

      const onParsed = vi.fn();
      expect(controller.handleTerminalReplay(delta("", 6, 6, onParsed))).toBe(true);
      expect(term.reset).not.toHaveBeenCalled();
      expect(term.write).toHaveBeenLastCalledWith("", expect.any(Function));
      term.write.mock.calls.at(-1)![1]();
      expect(onParsed).toHaveBeenCalledOnce();

      expect(controller.handleTerminalReplay(delta("MORE", 6, 8))).toBe(true);
      expect(term.write).toHaveBeenLastCalledWith("MORE", expect.any(Function));
      expect(term.reset).not.toHaveBeenCalled();
      expect(controller.terminalHave(sessionId)).toEqual({ epoch: "e", seq: 8 });
    } finally {
      resizeObserver.restore();
    }
  });

  test("a full replay still resets", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, term } = open();
      controller.handleTerminalReplay({ sessionId, data: "ALL", throughSeq: 9, epoch: "f" });
      expect(term.reset).toHaveBeenCalledOnce();
      expect(controller.terminalHave(sessionId)).toEqual({ epoch: "f", seq: 9 });
    } finally {
      resizeObserver.restore();
    }
  });

  test.each([
    ["a gap", (c: ReturnType<typeof open>["controller"]) => c.handleTerminalData({ sessionId, data: "x", seq: 8 })],
    ["a local line", (c: ReturnType<typeof open>["controller"]) => c.handleTerminalData({ sessionId, data: "x" })],
    ["an exit", (c: ReturnType<typeof open>["controller"]) => c.handleTerminalExit({ sessionId, exitCode: 1 })],
    ["a clear", (c: ReturnType<typeof open>["controller"]) => c.clearTerminalViewport(sessionId)],
    ["disposal", (c: ReturnType<typeof open>["controller"]) => c.disposeTerminalView(sessionId)],
  ])("claims nothing after %s, and refuses a delta for it", (_name, spoil) => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller, term } = open();
      term.clear = vi.fn();
      spoil(controller);
      expect(controller.terminalHave(sessionId)).toBeNull();
      term.write.mockClear();
      expect(controller.handleTerminalReplay(delta("MORE", 5, 7))).toBe(false);
      expect(term.write).not.toHaveBeenCalled();
    } finally {
      resizeObserver.restore();
    }
  });

  test("claims nothing for a pane that is not open, or whose staged buffer was trimmed", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller } = buildAttachController({}, { session: { replayMaxChars: 8 } });
      controller.handleTerminalReplay({ sessionId, data: "HISTORY", throughSeq: 3, epoch: "e" });
      expect(controller.terminalHave(sessionId)).toBeNull();
      expect(controller.handleTerminalReplay(delta("x", 3, 4))).toBe(false);
      controller.handleTerminalReplay({ sessionId, data: "HISTORY", throughSeq: 3, epoch: "e" });
      controller.handleTerminalData({ sessionId, data: "LIVE", seq: 4 });
      controller.attachTerminalPane(sessionId, document.createElement("div"));
      expect(controller.terminalHave(sessionId)).toBeNull();
    } finally {
      resizeObserver.restore();
    }
  });

  test("a staged replay is claimed once the pane opens it", () => {
    const resizeObserver = installFakeResizeObserver();
    try {
      const { controller } = buildAttachController();
      controller.handleTerminalReplay({ sessionId, data: "HISTORY", throughSeq: 3, epoch: "e" });
      controller.handleTerminalData({ sessionId, data: "LIVE", seq: 4 });
      controller.attachTerminalPane(sessionId, document.createElement("div"));
      expect(controller.terminalHave(sessionId)).toEqual({ epoch: "e", seq: 4 });
    } finally {
      resizeObserver.restore();
    }
  });
});
