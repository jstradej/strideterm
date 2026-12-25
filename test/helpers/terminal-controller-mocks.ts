/**
 * The hoisted state behind the module mocks of the `terminal-controller*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";

// Backing spy for the path-link providers' shared error-reporting helper
// (reportOpenPathError). Declared via vi.hoisted so it's safe to reference
// from the vi.mock factories below.
export const { mockShowError, mockPushToast, mockDismissToast, webglMockState, internalViewer } = {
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
};
export function mockNotificationsStore() {
  return {
    useNotificationStore: () => ({
      showError: mockShowError,
      pushEphemeralToast: mockPushToast,
      dismissPersistentToast: mockDismissToast,
    }),
  };
}
export function mockAppStore() {
  return {
    useAppStore: () => ({
      activeProfile: { id: "test-profile" },
      get activeWorkspace() {
        return internalViewer.workspace;
      },
      getApi: vi.fn(),
      activateView: internalViewer.activateView,
    }),
  };
}
export function mockFileManagerStore() {
  return {
    useFileManagerStore: () => ({
      setApi: vi.fn(),
      init: internalViewer.init,
      openFileAbsPath: internalViewer.openFileAbsPath,
    }),
  };
}

// Mock xterm so ensureTerminal() can run in jsdom without a real canvas.
// vi.fn() can't be used with `new`, so we use classes with instance-level spies.
export function mockXterm() {
  return {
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
  };
}
export function mockFitAddon() {
  return {
    FitAddon: class {
      fit = vi.fn();
      proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 }));
      dispose = vi.fn();
    },
  };
}
export function mockWebLinksAddon() {
  return {
    WebLinksAddon: class {
      dispose = vi.fn();
    },
  };
}
export function mockWebglAddon() {
  return {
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
  };
}
export function mockSearchAddon() {
  return {
    SearchAddon: class {
      findNext = vi.fn(() => true);
      findPrevious = vi.fn(() => true);
      clearDecorations = vi.fn();
      onDidChangeResults = vi.fn(() => ({ dispose: vi.fn() }));
      dispose = vi.fn();
    },
  };
}
