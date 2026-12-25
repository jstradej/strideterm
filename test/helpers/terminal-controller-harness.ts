/**
 * Shared set-up for the `terminal-controller*.test.ts` files: the suite hooks and shared helpers.
 */
import { vi, afterEach, beforeAll } from "vitest";
import { createTerminalController } from "../../src/app/terminal-controller.js";
import { webglMockState } from "./terminal-controller-mocks.js";

/** Call once at the top level of every test file of this suite. */
export function registerTerminalControllerHooks(): void {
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
}

export function buildAttachController(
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

export function installFakeResizeObserver() {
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

export function installFontLoader(load: FontFaceSet["load"] = vi.fn(() => Promise.resolve([]))) {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load },
  });
  return load;
}

export function installFakeAnimationFrames() {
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
