// Module-level variables of the main process that more than one main-*.ts file reads or writes, and the runtime state's type.
import type { BrowserWindow } from "electron";
import type { createDesktopUpdater } from "./backend/desktop-updater.js";
import type { UsageHistoryWindow } from "./main-popout-windows.js";

export interface RuntimeState {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runtime: any;
  runtimeReady: Promise<void>;
  runtimeInteractive: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bootstrapPayload: any;
  desiredWorkspaceId: string;
  desiredSessionId: string;
  disposeIpc: (() => void) | null;
  remoteServer: { close?: () => Promise<void> } | null;
  remoteServerRestart: Promise<void>;
  unsubscribeRemoteConfig: (() => void) | null;
  peerServer: { close?: () => Promise<void>; revokePeerDevice?: (deviceId: string) => void } | null;
  peerServerRestart: Promise<void>;
  unsubscribePeerEvents: (() => void) | null;
  unsubscribeStateUpdated: (() => void) | null;
  lastAttentionCount: number;
  /** Convenience getter – returns the last-focused non-minimized window. */
  readonly window: BrowserWindow | null;
}

export const mainState = {
  desktopUpdater: undefined as ReturnType<typeof createDesktopUpdater> | undefined,
  usageHistoryWindow: null as UsageHistoryWindow | null,
  // --- Close-confirmation flow ---
  // Global gate: once the user has approved closing/quitting via the in-app
  // ConfirmDialog, every subsequent close/quit path short-circuits to allow.
  // An update that fails before shutdown clears the confirmation so future quits ask again.
  closeFlowConfirmed: false,
  // Stops the freeze watchdog (heartbeat + worker thread) on shutdown.
  stopFreezeWatchdog: null as (() => Promise<void>) | null,
  // Tracks the shutdown cleanup so it runs exactly once even if before-quit
  // fires multiple times (it does — the second re-entry after app.quit() from
  // the dialog callback would otherwise tear the runtime down twice).
  shutdownCleanupPromise: null as Promise<void> | null,
  preparingUpdateInstall: false,
  // The installer may start while we are still exiting; a leftover backstop process from the install directory could block it.
  installingUpdate: false,
};
