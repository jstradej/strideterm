import { BrowserWindow, ipcMain } from "electron";
import { armExitBackstop, EXIT_BACKSTOP_TIMEOUT_MS } from "./backend/exit-backstop.js";
import { shutdownLogger } from "./backend/logger.js";
import type { ConfirmCloseRequest } from "./shared/ipc-bridge.js";
import type { WorkspaceState } from "./shared/types/state.js";
import { isChannelAllowedInPeerWindow, PEER_WINDOW_REFUSED_MESSAGE } from "./shared/peer-window-channels.js";
import type { TaskExecutionState } from "./shared/types/task.js";
import type { getLogger } from "./backend/logger.js";
import { mainState } from "./main-state.js";
import type { AppState } from "./main-bootstrap-ipc.js";
import type { RuntimeState } from "./main-state.js";

export interface MainShutdownCtx {
  log: ReturnType<typeof getLogger>;
  runtimeState: RuntimeState;
  windowRegistry: Map<string, BrowserWindow>;
  webContentsToWindowId: Map<number, string>;
  bootPeerWindowIds: Set<string>;
  getPrimaryWindow: (options?: { localOnly?: boolean }) => BrowserWindow | null;
}

export function createMainShutdown(ctx: MainShutdownCtx) {
  const { log, runtimeState, windowRegistry, webContentsToWindowId, bootPeerWindowIds, getPrimaryWindow } = ctx;

  // In-flight confirmation. Coalesces concurrent close paths (last-window close
  // races with Cmd+Q before-quit) onto a single dialog.
  let closeFlowConfirmation: Promise<boolean> | null = null;
  let shutdownFinalizationPromise: Promise<void> | null = null;
  const SHUTDOWN_TIMEOUT_MS = 10000;
  // `closingWindows` tracks windows whose `close` event has already fired in
  // the current quit cascade. We need this because Electron's app.quit() loops
  // over BrowserWindow.getAllWindows() calling .close() on each, and the
  // `closed` cleanup (which removes from windowRegistry) is async — so a naive
  // "is this the last window" check would see the still-undestroyed siblings
  // and skip the dialog. Each close handler marks itself first so the genuine
  // last window finds no unmarked peers.
  const closingWindows = new Set<string>();
  // Pending confirm-close promises keyed by windowId. The renderer's response
  // IPC resolves the matching entry. Cleared on cancel, on resolve, or when
  // the window vanishes (defensive — the close handler creates one only when
  // it's about to await it).
  const pendingCloseConfirmations = new Map<string, (confirmed: boolean) => void>();

  // Task states that mean an agent is actively doing work and would be killed
  // by a runtime shutdown. Keep in sync with TaskExecutionState — the union is
  // open-ended so we enumerate the "live" states explicitly rather than
  // inverting a "finished" set.
  const RUNNING_TASK_STATES: ReadonlySet<TaskExecutionState> = new Set([
    "running",
    "evaluating",
    "judge-evaluating",
    "refreshing",
    "showering",
  ]);

  function summarizeCloseRisk(): ConfirmCloseRequest | null {
    const payload = runtimeState.runtime?.getPayload?.() as Record<string, unknown> | undefined;
    const appState = payload?.appState as AppState | undefined;
    const workspaces = (appState?.workspaces ?? []) as WorkspaceState[];
    const workspaceCount = workspaces.length;
    const runningTaskWorkspaceNames = workspaces
      .filter((ws) => ws.task && RUNNING_TASK_STATES.has(ws.task.state))
      .map((ws) => ws.name || ws.id);
    const runningTaskCount = runningTaskWorkspaceNames.length;
    if (workspaceCount === 0 && runningTaskCount === 0) return null;
    return { workspaceCount, runningTaskCount, runningTaskWorkspaceNames };
  }

  function requestConfirmClose(windowId: string, win: BrowserWindow, summary: ConfirmCloseRequest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      // Defensive: if a stale resolver lingers, reject it as "cancel" so we
      // never leak.
      const stale = pendingCloseConfirmations.get(windowId);
      if (stale) {
        pendingCloseConfirmations.delete(windowId);
        stale(false);
      }
      pendingCloseConfirmations.set(windowId, resolve);
      try {
        win.webContents.send("window:confirm-close-request", summary);
      } catch (err) {
        log.warn("requestConfirmClose: send failed", { windowId, err: (err as Error)?.message });
        pendingCloseConfirmations.delete(windowId);
        resolve(false);
      }
    });
  }

  /** Resolve windowId for a BrowserWindow by reverse-lookup in the registry. */
  function findWindowId(win: BrowserWindow): string | null {
    for (const [wid, w] of windowRegistry) {
      if (w === win) return wid;
    }
    return null;
  }

  /**
   * Single confirmation entry point for both "close last window" and
   * "before-quit". Returns true if it's safe to proceed with shutdown
   * (either no risky state, or the user approved the dialog). Idempotent:
   * once confirmed, future calls short-circuit to true; concurrent calls
   * share the same in-flight promise.
   */
  function confirmCloseFlow(reason?: "install-update", requestingWindow?: BrowserWindow): Promise<boolean> {
    if (mainState.closeFlowConfirmed) return Promise.resolve(true);
    if (closeFlowConfirmation) return closeFlowConfirmation;

    // Playwright drives `app.close()` and has no path to respond to the
    // renderer-side ConfirmDialog. Without this bypass, every e2e test
    // that closes the app hangs until the 25 min job timeout.
    if (process.env.STRIDETERM_E2E_SKIP_CLOSE_CONFIRM === "1") {
      mainState.closeFlowConfirmed = true;
      return Promise.resolve(true);
    }

    const summary = summarizeCloseRisk();
    if (!summary) {
      mainState.closeFlowConfirmed = true;
      return Promise.resolve(true);
    }
    const win = requestingWindow && !requestingWindow.isDestroyed() ? requestingWindow : getPrimaryWindow();
    const windowId = win ? findWindowId(win) : null;
    if (!win || !windowId) {
      // No window to host the dialog. Don't deadlock the app — let it close.
      log.warn("confirmCloseFlow: no window available, allowing close", { summary });
      mainState.closeFlowConfirmed = true;
      return Promise.resolve(true);
    }

    closeFlowConfirmation = requestConfirmClose(windowId, win, { ...summary, reason }).then((confirmed) => {
      closeFlowConfirmation = null;
      if (confirmed) mainState.closeFlowConfirmed = true;
      return confirmed;
    });
    return closeFlowConfirmation;
  }

  async function runShutdownCleanupOnce(): Promise<void> {
    if (mainState.shutdownCleanupPromise) return mainState.shutdownCleanupPromise;
    mainState.shutdownCleanupPromise = (async () => {
      log.info("app quitting", { quitTrigger: new Error("trigger-trace").stack });
      try {
        runtimeState.unsubscribeStateUpdated?.();
        runtimeState.unsubscribeRemoteConfig?.();
        runtimeState.unsubscribePeerEvents?.();
        runtimeState.disposeIpc?.();
        await runtimeState.remoteServer?.close?.();
        await runtimeState.peerServer?.close?.().catch(() => {});
        (await runtimeState.runtime?.stop?.()) as Promise<void>;
      } finally {
        // Last, so a freeze during the cleanup above is still recorded; its worker must be gone before Node tears down.
        await mainState.stopFreezeWatchdog?.().catch(() => undefined);
        armQuitBackstop();
      }
    })();
    return mainState.shutdownCleanupPromise;
  }

  // Both shutdown caps are main-thread timers; a main thread blocked in native teardown never fires them.
  function armQuitBackstop(): void {
    if (mainState.installingUpdate || process.env.STRIDETERM_E2E_SKIP_CLOSE_CONFIRM === "1") return;
    try {
      const backstopPid = armExitBackstop();
      if (backstopPid) log.info("exit backstop armed", { backstopPid, timeoutMs: EXIT_BACKSTOP_TIMEOUT_MS });
    } catch (error) {
      log.warn("exit backstop could not start", { error: (error as Error)?.message });
    }
  }

  function finishShutdownOnce(): Promise<void> {
    return (shutdownFinalizationPromise ??= runShutdownCleanupOnce().finally(shutdownLogger));
  }

  /** True for a window that shows a profile of another desktop. The runtime answers once it exists. */
  function isPeerWindowId(windowId: string | undefined): boolean {
    if (!windowId) return false;
    const runtime = runtimeState.runtime;
    return runtime ? runtime.isPeerWindow?.(windowId) === true : bootPeerWindowIds.has(windowId);
  }

  const peerRefusalsLogged = new Set<string>();

  /** A window attached to another desktop must not reach this machine's data through a channel main.ts registers itself. */
  function refusedForPeerWindow(channel: string, event: { sender: { id: number } }): boolean {
    if (isChannelAllowedInPeerWindow(channel)) return false;
    const windowId = webContentsToWindowId.get(event.sender.id);
    if (!isPeerWindowId(windowId)) return false;
    const key = `${windowId}
${channel}`;
    if (!peerRefusalsLogged.has(key)) {
      if (peerRefusalsLogged.size >= 500) peerRefusalsLogged.clear();
      peerRefusalsLogged.add(key);
      log.warn("refused a channel from a window attached to another desktop", { windowId, channel });
    }
    return true;
  }

  /** Every channel main.ts registers directly goes through here, so none of them skips the peer-window decision. */
  function handleIpc(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
    ipcMain.handle(channel, (event, ...args) => {
      if (refusedForPeerWindow(channel, event)) throw new Error(PEER_WINDOW_REFUSED_MESSAGE);
      return listener(event, ...args);
    });
  }

  return {
    SHUTDOWN_TIMEOUT_MS,
    closingWindows,
    pendingCloseConfirmations,
    confirmCloseFlow,
    runShutdownCleanupOnce,
    armQuitBackstop,
    finishShutdownOnce,
    isPeerWindowId,
    handleIpc,
  };
}
