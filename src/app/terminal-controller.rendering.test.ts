import { describe, expect, test, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { webglMockState } from "../../test/helpers/terminal-controller-mocks.js";
import {
  registerTerminalControllerHooks,
  installFakeResizeObserver,
  buildAttachController,
  installFontLoader,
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

describe("Sixel decoder startup", () => {
  function withDelayedDecoder() {
    vi.useFakeTimers();
    const { controller } = buildAttachController();
    const sessionId = "workspace-1:shell-1";
    const view = controller.ensureTerminal(sessionId);
    const handler = { _dec: undefined as object | undefined };
    vi.spyOn(view.term, "loadAddon").mockImplementation((addon) => {
      if ("onImageAdded" in addon) Object.assign(addon, { _handlers: new Map([["sixel", handler]]) });
    });
    controller.attachTerminalPane(sessionId, document.body.appendChild(document.createElement("div")));
    const writes = vi.mocked(view.term.write);
    const send = (data: string) => controller.handleTerminalData({ sessionId, data });
    return { controller, sessionId, handler, writes, send };
  }

  test("text proceeds immediately and a split DCS holds subsequent frames in order", () => {
    const { handler, writes, send } = withDelayedDecoder();
    send("text");
    send("\x1b");
    send("Pq!4~\x1b\\");
    send("after image");
    vi.advanceTimersByTime(10);
    expect(writes.mock.calls.map(([data]) => data)).toEqual(["text"]);
    handler._dec = {};
    vi.advanceTimersByTime(10);
    expect(writes.mock.calls.map(([data]) => data)).toEqual(["text", "\x1b", "Pq!4~\x1b\\", "after image"]);
  });

  test("a replacement replay drops stale pending images and a missing decoder cannot stall the terminal", () => {
    const { controller, sessionId, writes, send } = withDelayedDecoder();
    send("\x1bPqold\x1b\\");
    controller.handleTerminalReplay({ sessionId, data: "\x1bPqnew\x1b\\" });
    send("tail");
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(writes.mock.calls.map(([data]) => data)).toEqual(["\x1bPqnew\x1b\\", "tail"]);
  });
});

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
