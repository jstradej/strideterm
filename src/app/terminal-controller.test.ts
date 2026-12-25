import { describe, expect, test, vi, afterEach, beforeEach } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { createTerminalController } from "./terminal-controller.js";
import {
  mockShowError,
  mockPushToast,
  mockDismissToast,
  webglMockState,
  internalViewer,
} from "../../test/helpers/terminal-controller-mocks.js";
import {
  registerTerminalControllerHooks,
  buildAttachController,
  installFontLoader,
  installFakeResizeObserver,
  installFakeAnimationFrames,
} from "../../test/helpers/terminal-controller-harness.js";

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

  test.each(["attach", "restart", "replay", "dispose"])(
    "a trimmed background terminal restores mouse tracking only for its own stream (%s)",
    async (action) => {
      const sessionId = "ws-a:agent";
      const { controller, views } = buildAttachController({ isRemote: false }, { session: { replayMaxChars: 10 } });
      // The first cut is inside DECSET 1049, the last inside DECSET 1006.
      controller.handleTerminalData({ sessionId, data: "\x1b[?1049h\x1b[?10" });
      controller.handleTerminalData({ sessionId, data: "03h\x1b[?1006h" });
      controller.handleTerminalData({ sessionId, data: "working" });
      if (action === "restart") controller.handleTerminalExit({ sessionId, exitCode: 0, intentional: true });
      if (action === "replay") controller.handleTerminalReplay({ sessionId, data: "fresh" });
      if (action === "dispose") controller.disposeTerminalView(sessionId);
      controller.handleTerminalData({ sessionId, data: "!" });
      controller.attachTerminalPane(sessionId, document.createElement("div"));
      const writes = views.value.get(sessionId).term.write.mock.calls as [string][];
      const { Terminal } = await import("@xterm/headless");
      const term = new Terminal({ allowProposedApi: true });
      try {
        await new Promise<void>((resolve) => term.write(writes.map(([data]) => data).join(""), resolve));
        expect(term.buffer.active.type).toBe(action === "attach" ? "alternate" : "normal");
        expect(term.modes.mouseTrackingMode).toBe(action === "attach" ? "any" : "none");
        expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe(
          action === "attach" ? "working!" : action === "replay" ? "fresh!" : "!",
        );
      } finally {
        term.dispose();
      }
    },
  );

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
