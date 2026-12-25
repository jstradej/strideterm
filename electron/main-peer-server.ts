import { app } from "electron";
import os from "node:os";
import path from "node:path";
import { type PeerWindowsAdapter } from "./backend/ipc.js";
import { startRemoteServer } from "./backend/remote-server.js";
import type { BrowserWindow } from "electron";
import type { getLogger } from "./backend/logger.js";
import type { WindowSlot } from "./shared/types/state.js";
import type { PeerWindowSlot } from "./shared/peers.js";
import type { AppState } from "./main-bootstrap-ipc.js";
import type { RuntimeState } from "./main-state.js";

export interface MainPeerServerCtx {
  log: ReturnType<typeof getLogger>;
  runtimeState: RuntimeState;
  windowRegistry: Map<string, BrowserWindow>;
  createWindow: (windowId: string, slot?: Partial<WindowSlot> | PeerWindowSlot, commander?: boolean) => void;
  createWindowForProfile: (
    profileId: string,
    options?: { cloneFromWindowId?: string; commander?: boolean },
  ) => Promise<{ windowId?: string; error?: string }>;
  isPeerWindowId: (windowId: string | undefined) => boolean;
  reportedInboxes: Map<string, { profileId: string; count: number }>;
  peerWindowAttention: Map<string, number>;
  updateNativeAttention: (payload: Record<string, unknown> | null | undefined) => void;
  setPeerWindowAttention: (windowId: string, count: number) => void;
}

export function createMainPeerServer(ctx: MainPeerServerCtx) {
  const {
    log,
    runtimeState,
    windowRegistry,
    createWindow,
    createWindowForProfile,
    isPeerWindowId,
    reportedInboxes,
    peerWindowAttention,
    updateNativeAttention,
    setPeerWindowAttention,
  } = ctx;

  async function restartPeerServer(): Promise<void> {
    runtimeState.peerServerRestart = runtimeState.peerServerRestart
      .catch(() => {})
      .then(async () => {
        const runtime = runtimeState.runtime;
        await runtimeState.peerServer?.close?.();
        runtimeState.peerServer = null;
        const { enabled, port } = runtime.getPeerHostState().hosting;
        if (!enabled) {
          runtime.setPeerListenerInfo({ listening: false, port, addresses: [], error: "" });
          return;
        }
        try {
          const handle = await startRemoteServer({
            runtime,
            staticRoot: path.join(app.getAppPath(), "dist"),
            peerOrigin: {
              host: "0.0.0.0",
              port,
              peerHost: runtime.peerHost,
              hello: () => runtime.peerHello(),
              listDirectories: (requested: string) => runtime.peerListDirectories(requested),
              attention: () => runtime.peerAttention(),
              listAttachments: () => runtime.peerListAttachments(),
              readAttachment: (request) => runtime.peerReadAttachment(request),
              getGlobalNote: () => runtime.getInstallationNote(),
              saveGlobalNote: (input) => runtime.saveInstallationNote(input),
              undoGlobalNote: (input) => runtime.undoInstallationNote(input),
            },
          });
          runtimeState.peerServer = handle;
          const bound = handle.address?.port ?? port;
          const addresses = Object.values(os.networkInterfaces())
            .flatMap((entries) => entries ?? [])
            .filter((entry) => entry.family === "IPv4" && !entry.internal)
            .map((entry) => entry.address);
          runtime.setPeerListenerInfo({ listening: true, port: bound, addresses, error: "" });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log.warn("peer listener could not start", { port, err: message });
          runtime.setPeerListenerInfo({
            listening: false,
            port,
            addresses: [],
            error: /EADDRINUSE/.test(message)
              ? `Port ${port} is already in use by another program or another strIDEterm on this computer. Choose a different port, for example ${port + 1}.`
              : `The listener could not start: ${message}`,
          });
        }
      });

    await runtimeState.peerServerRestart;
  }

  const peerWindowsAdapter: PeerWindowsAdapter = {
    open(slot) {
      createWindow(slot.id, slot);
    },
    reload(windowId) {
      const win = windowRegistry.get(windowId);
      if (!win || win.isDestroyed()) throw new Error("This window is no longer open.");
      if (!isPeerWindowId(windowId)) peerWindowAttention.delete(windowId);
      reportedInboxes.delete(windowId);
      updateNativeAttention(runtimeState.runtime?.getPayload?.() as Record<string, unknown> | undefined);
      win.webContents.reload();
    },
    setAttention: setPeerWindowAttention,
  };

  /** A host that was removed took its windows with it; keep the app alive when they were all there was. */
  async function closePeerWindowsOfRemovedHost(windowIds: string[]): Promise<void> {
    const closing = new Set(windowIds);
    const survivors = [...windowRegistry].some(([id, win]) => !win.isDestroyed() && !closing.has(id));
    if (!survivors && windowRegistry.size > 0) {
      const profileId = (runtimeState.runtime?.getPayload?.()?.appState as AppState | undefined)?.profiles?.[0]?.id;
      const opened = profileId ? await createWindowForProfile(profileId) : { error: "no profile" };
      if (opened.error) log.warn("could not open a local window before closing the removed host's windows", opened);
    }
    for (const windowId of windowIds) {
      const win = windowRegistry.get(windowId);
      if (win && !win.isDestroyed()) win.close();
    }
  }

  return { restartPeerServer, peerWindowsAdapter, closePeerWindowsOfRemovedHost };
}
