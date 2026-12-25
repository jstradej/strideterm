/**
 * The hoisted state behind the module mocks of the `ipc*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";
import type { LogCall } from "./ipc-harness.js";

export const {
  ipcMainMock,
  handleRegistry,
  onRegistry,
  removeHandlerCalls,
  removeAllListenersCalls,
  resetIpcMainMock,
} = (() => {
  const handleRegistry = new Map<string, unknown>();
  const onRegistry = new Map<string, Set<unknown>>();
  const removeHandlerCalls: string[] = [];
  const removeAllListenersCalls: string[] = [];

  const ipcMainMock = {
    handle: (channel: string, listener: unknown) => {
      // Mirrors real Electron behavior: registering a second handler for
      // the same channel without removing the first throws.
      if (handleRegistry.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      handleRegistry.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      handleRegistry.delete(channel);
      removeHandlerCalls.push(channel);
    },
    on: (channel: string, listener: unknown) => {
      if (!onRegistry.has(channel)) onRegistry.set(channel, new Set());
      (onRegistry.get(channel) as Set<unknown>).add(listener);
    },
    removeAllListeners: (channel: string) => {
      onRegistry.delete(channel);
      removeAllListenersCalls.push(channel);
    },
    removeListener: () => {},
  };

  function resetIpcMainMock(): void {
    handleRegistry.clear();
    onRegistry.clear();
    removeHandlerCalls.length = 0;
    removeAllListenersCalls.length = 0;
  }

  return { ipcMainMock, handleRegistry, onRegistry, removeHandlerCalls, removeAllListenersCalls, resetIpcMainMock };
})();
export const logCalls = [] as LogCall[];
export const usageCandidateFixtures = {
  current: [] as Array<{ id: string; provider: "claude" | "codex"; directory: string; label: string }>,
};
export function mockDiscoverProfiles() {
  return {
    discoverUsageProfiles: vi.fn(async () => usageCandidateFixtures.current),
  };
}
export async function mockLogger(importOriginal: <T>() => Promise<T>) {
  const actual = await importOriginal<typeof import("../../electron/backend/logger.js")>();
  return {
    ...actual,
    getLogger: (label: string) => {
      const real = actual.getLogger(label);
      const wrapped = {} as Record<string, (message: string, meta?: Record<string, unknown>) => void>;
      for (const level of ["error", "warn", "info", "debug", "trace"] as const) {
        wrapped[level] = (message, meta) => {
          logCalls.push({ level, label, message, meta });
          real[level](message, meta);
        };
      }
      return wrapped;
    },
  };
}

export function mockElectron() {
  return {
    ipcMain: ipcMainMock,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    BrowserWindow: {
      fromWebContents: () => null,
      getFocusedWindow: () => null,
      getAllWindows: () => [],
    },
    shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
    clipboard: {
      writeText: vi.fn(),
      write: vi.fn(async () => {}),
      read: vi.fn(async () => []),
      has: vi.fn(async () => false),
    },
    ClipboardItem: class {
      types: string[];
      constructor(private readonly entries: Record<string, unknown>) {
        this.types = Object.keys(entries);
      }
      async getType(type: string): Promise<unknown> {
        return this.entries[type];
      }
    },
    Notification: class {
      static isSupported(): boolean {
        return false;
      }
      on(): void {}
      show(): void {}
    },
    app: { getAppPath: () => "", getPath: () => "" },
  };
}
