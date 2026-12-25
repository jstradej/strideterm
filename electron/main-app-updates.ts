import { app, BrowserWindow, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { existsSync } from "node:fs";
import { inspect } from "node:util";
import { AppUpdateFailure, createAppUpdateController, supportsAppUpdates } from "./backend/app-update-controller.js";
import { createDesktopUpdater } from "./backend/desktop-updater.js";
import { APP_UPDATE_RELEASES_URL, type AppUpdateStatus } from "./shared/app-update.js";
import type { ipcMain } from "electron";
import type { getLogger } from "./backend/logger.js";
import type { detectAppDistribution } from "./shared/app-distribution.js";
import { mainState } from "./main-state.js";
import type { RuntimeState } from "./main-state.js";

export interface AppUpdatesCtx {
  log: ReturnType<typeof getLogger>;
  windowRegistry: Map<string, BrowserWindow>;
  packageVersion: string;
  appDistribution: ReturnType<typeof detectAppDistribution>;
  resourcesDir: string;
  emitToWindow: (windowId: string, channel: string, payload: unknown) => void;
}

export function createMainAppUpdates(ctx: AppUpdatesCtx) {
  const { log, windowRegistry, packageVersion, appDistribution, resourcesDir, emitToWindow } = ctx;

  const appUpdates = createAppUpdateController({
    enabled: supportsAppUpdates({
      distribution: appDistribution,
      version: packageVersion,
      hasFeed:
        app.isPackaged &&
        !process.env.SNAP &&
        (appDistribution !== "appimage" || !existsSync(path.join(resourcesDir, "package-type"))) &&
        existsSync(path.join(resourcesDir, "app-update.yml")),
    }),
    currentVersion: packageVersion,
    loadDriver: () => (mainState.desktopUpdater ??= createDesktopUpdater(appDistribution)),
    publishStatus: (status) => {
      for (const windowId of windowRegistry.keys()) {
        try {
          emitToWindow(windowId, "app:update-status-changed", status);
        } catch (error) {
          log.warn("Could not send update status to the renderer", { windowId, error });
        }
      }
    },
    logFailure: (phase, error) => log.error("Desktop update failed", { phase, error: inspect(error, { depth: 2 }) }),
  });

  return appUpdates;
}

export interface AppUpdateIpcCtx {
  log: ReturnType<typeof getLogger>;
  runtimeState: RuntimeState;
  windowRegistry: Map<string, BrowserWindow>;
  webContentsToWindowId: Map<number, string>;
  isRendererOrigin: (target: string) => boolean;
  distIndexUrl: string;
  appDistribution: ReturnType<typeof detectAppDistribution>;
  handleIpc: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  confirmCloseFlow: (reason?: "install-update", requestingWindow?: BrowserWindow) => Promise<boolean>;
  runShutdownCleanupOnce: () => Promise<void>;
  flushPersistWindowSlot: (windowId: string, win: BrowserWindow) => void;
  SHUTDOWN_TIMEOUT_MS: number;
  appUpdates: ReturnType<typeof createAppUpdateController>;
}

export function registerAppUpdateIpc(ctx: AppUpdateIpcCtx): void {
  const {
    log,
    runtimeState,
    windowRegistry,
    webContentsToWindowId,
    isRendererOrigin,
    distIndexUrl,
    appDistribution,
    handleIpc,
    confirmCloseFlow,
    runShutdownCleanupOnce,
    flushPersistWindowSlot,
    SHUTDOWN_TIMEOUT_MS,
    appUpdates,
  } = ctx;

  function handle(channel: string, action: (win: BrowserWindow) => AppUpdateStatus | Promise<void>): void {
    handleIpc(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const windowId = webContentsToWindowId.get(event.sender.id);
      const win = windowId ? windowRegistry.get(windowId) : undefined;
      if (
        args.length ||
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame ||
        (app.isPackaged
          ? event.senderFrame.url.split(/[?#]/, 1)[0] !== distIndexUrl
          : !isRendererOrigin(event.senderFrame.url))
      ) {
        log.warn("Rejected update IPC call outside the main desktop renderer", { channel, windowId });
        throw new Error("Desktop update request is unavailable.");
      }
      return await action(win);
    });
  }

  handle("app:update-status", () => appUpdates.getStatus());
  handle("app:download-update", () => appUpdates.checkAndDownload());
  handle("app:open-update-release", async () => {
    try {
      await shell.openExternal(APP_UPDATE_RELEASES_URL);
    } catch (error) {
      log.error("Could not open the update release page", { error: inspect(error) });
      throw new Error("Could not open the GitHub release page.", { cause: error });
    }
  });
  handle("app:restart-for-update", (win) =>
    appUpdates.restart(async (downloadedFile) => {
      if (mainState.shutdownCleanupPromise || !runtimeState.runtimeInteractive || !mainState.desktopUpdater) {
        throw new Error("The desktop runtime is not ready to restart");
      }
      await mainState.desktopUpdater.preflight(downloadedFile);
      if (!(await confirmCloseFlow("install-update", win))) return false;
      mainState.preparingUpdateInstall = true;
      mainState.installingUpdate = true;
      try {
        await mainState.desktopUpdater.prepareInstall();
        // Squirrel can close windows before before-quit and the NSIS installer
        // can terminate a still-running app. Flush slots and stop first.
        // AppImage replaces the binary atomically and relaunches after quit.
        if (appDistribution !== "appimage") {
          for (const [id, window] of windowRegistry) flushPersistWindowSlot(id, window);
          runtimeState.runtimeInteractive = false;
          let timeout: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              runShutdownCleanupOnce(),
              new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => reject(new Error("Timed out stopping the runtime")), SHUTDOWN_TIMEOUT_MS);
              }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        }
        mainState.preparingUpdateInstall = false;
        await mainState.desktopUpdater.quitAndInstall();
        return true;
      } catch (error) {
        if (mainState.shutdownCleanupPromise) {
          throw new AppUpdateFailure(
            "Could not finish the update. Close strIDEterm and download it from GitHub, or reopen strIDEterm and try again.",
            false,
            { cause: error },
          );
        }
        mainState.closeFlowConfirmed = false;
        mainState.installingUpdate = false;
        throw error;
      } finally {
        mainState.preparingUpdateInstall = false;
      }
    }),
  );
}
