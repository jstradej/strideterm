import type { ipcMain } from "electron";
import { describeIpcFailure, type Runtime } from "./ipc-support.js";
import { validateIpc } from "./ipc-schemas.js";
import {
  peerApproveSchema,
  peerAttachmentCopyCancelSchema,
  peerAttachmentCopySchema,
  peerConnectSchema,
  peerDeviceIdSchema,
  peerHostIdSchema,
  peerGlobalNoteSaveSchema,
  peerGlobalNoteUndoSchema,
  peerHostingSettingsSchema,
  peerHttpSchema,
  peerPairCancelSchema,
  peerPairingIdSchema,
  peerRefreshSchema,
  peerUpdateAddressSchema,
  peerRenameHostSchema,
  peerAcceptHostVersionSchema,
  peerRenameDeviceSchema,
  peerWindowAttentionSchema,
  peerWindowFontSizeSchema,
  peerWindowLocalSchema,
  peerWindowOpenSchema,
  peerWsCloseSchema,
  peerWsOpenSchema,
  peerWsSendSchema,
  type PeerWindowActivateResult,
  type PeerWindowOpenResult,
  type PeerWindowSlot,
  type PeerWsState,
} from "../shared/peers.js";
import { type PeerClientSocket } from "./peers/peer-client.js";
import type { PeerWindowsAdapter } from "./ipc.js";

export interface PeerIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  on: (channel: string, listener: Parameters<typeof ipcMain.on>[1]) => void;
  emitToWindow: ((windowId: string, channel: string, payload: unknown) => void) | undefined;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
  peerWindows: PeerWindowsAdapter | undefined;
}

/** The host must be reachable and the same version before a slot exists; a slot whose window fails to open is removed again. */
export async function openPeerHostWindow(
  runtime: Pick<Runtime, "requirePeerHostOnline" | "createPeerWindowSlot" | "removePeerWindowSlot">,
  adapter: Pick<PeerWindowsAdapter, "open">,
  target: { hostId: string; profileId: string; cloneFromWindowId?: string },
): Promise<PeerWindowSlot> {
  await runtime.requirePeerHostOnline(target.hostId);
  const slot = await runtime.createPeerWindowSlot(target);
  try {
    await adapter.open(slot);
  } catch (err) {
    await runtime.removePeerWindowSlot(slot.id).catch(() => undefined);
    throw err;
  }
  return slot;
}

export function registerPeerIpc(ctx: PeerIpcCtx): () => void {
  const { runtime, handle, on, emitToWindow, getWindowIdByWebContentsId, peerWindows } = ctx;

  // Attaching profiles between desktops (host side): desktop only, no remote counterpart exists.
  handle("peers:host:get", async () => runtime.getPeerHostState());
  handle("peers:host:set-hosting", async (_event, payload) =>
    runtime.setPeerHosting(validateIpc(peerHostingSettingsSchema, payload, "peers:host:set-hosting")),
  );
  handle("peers:host:approve", async (_event, payload) =>
    runtime.approvePeerPairing(validateIpc(peerApproveSchema, payload, "peers:host:approve")),
  );
  handle("peers:host:reject", async (_event, payload) =>
    runtime.rejectPeerPairing(validateIpc(peerPairingIdSchema, payload, "peers:host:reject").pairingId),
  );
  handle("peers:host:remove-device", async (_event, payload) =>
    runtime.removePeerDevice(validateIpc(peerDeviceIdSchema, payload, "peers:host:remove-device").deviceId),
  );
  handle("peers:host:device:rename", async (_event, payload) =>
    runtime.renamePeerDevice(validateIpc(peerRenameDeviceSchema, payload, "peers:host:device:rename")),
  );
  // Attaching profiles between desktops (device side): desktop only, no remote counterpart exists.
  handle("peers:client:list", async () => runtime.listPeerHosts());
  handle("peers:client:refresh", async (_event, payload) => {
    const { hostId, force } = validateIpc(peerRefreshSchema, payload, "peers:client:refresh");
    return runtime.refreshPeerHost(hostId, { force: force === true });
  });
  handle("peers:client:attachments:list", async (_event, payload) =>
    runtime.listPeerAttachments(validateIpc(peerHostIdSchema, payload, "peers:client:attachments:list").hostId),
  );
  handle("peers:client:global-note:get", async (_event, payload) =>
    runtime.getPeerGlobalNote(validateIpc(peerHostIdSchema, payload, "peers:client:global-note:get").hostId),
  );
  handle("peers:client:global-note:save", async (_event, payload) => {
    const { hostId, ...input } = validateIpc(peerGlobalNoteSaveSchema, payload, "peers:client:global-note:save");
    return runtime.savePeerGlobalNote(hostId, input);
  });
  handle("peers:client:global-note:undo", async (_event, payload) => {
    const { hostId, ...input } = validateIpc(peerGlobalNoteUndoSchema, payload, "peers:client:global-note:undo");
    return runtime.undoPeerGlobalNote(hostId, input);
  });
  handle("peers:client:attachments:copy", async (event, payload) =>
    runtime.startPeerAttachmentCopy(
      validateIpc(peerAttachmentCopySchema, payload, "peers:client:attachments:copy"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("peers:client:attachments:cancel", async (event, payload) =>
    runtime.cancelPeerAttachmentCopy(
      validateIpc(peerAttachmentCopyCancelSchema, payload, "peers:client:attachments:cancel").copyId,
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("peers:client:pair:start", async (_event, payload) =>
    runtime.startPeerPairing(validateIpc(peerConnectSchema, payload, "peers:client:pair:start")),
  );
  handle("peers:client:pair:cancel", async (_event, payload) =>
    runtime.cancelPeerPairing(validateIpc(peerPairCancelSchema, payload, "peers:client:pair:cancel").attemptId),
  );
  handle("peers:client:remove", async (_event, payload) =>
    runtime.removePeerHost(validateIpc(peerHostIdSchema, payload, "peers:client:remove").hostId),
  );
  handle("peers:client:update-address", async (_event, payload) =>
    runtime.updatePeerHostAddress(validateIpc(peerUpdateAddressSchema, payload, "peers:client:update-address")),
  );
  handle("peers:client:rename", async (_event, payload) =>
    runtime.renamePeerHost(validateIpc(peerRenameHostSchema, payload, "peers:client:rename")),
  );
  handle("peers:client:accept-version", async (_event, payload) =>
    runtime.acceptPeerHostVersion(validateIpc(peerAcceptHostVersionSchema, payload, "peers:client:accept-version")),
  );
  handle("peers:local-profiles", async () => runtime.getLocalProfilesOverview());

  const callerWindowIdOf = (event: Electron.IpcMainInvokeEvent): string => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This request needs an application window.");
    return windowId;
  };
  const requirePeerWindows = (): PeerWindowsAdapter => {
    if (!peerWindows) throw new Error("Windows attached to another desktop are not available here.");
    return peerWindows;
  };
  handle("peers:window:open", async (event, payload): Promise<PeerWindowOpenResult> => {
    const adapter = requirePeerWindows();
    const { hostId, profileId } = validateIpc(peerWindowOpenSchema, payload, "peers:window:open");
    const slot = await openPeerHostWindow(runtime, adapter, {
      hostId,
      profileId,
      cloneFromWindowId: getWindowIdByWebContentsId?.(event.sender.id),
    });
    return { windowId: slot.id };
  });
  handle("peers:window:activate", async (event, payload): Promise<PeerWindowActivateResult> => {
    const adapter = requirePeerWindows();
    const { hostId, profileId } = validateIpc(peerWindowOpenSchema, payload, "peers:window:activate");
    const windowId = callerWindowIdOf(event);
    await runtime.requirePeerHostOnline(hostId);
    const backend = runtime.getWindowBackend(windowId);
    if (backend.kind === "peer" && backend.hostId === hostId) {
      await runtime.setPeerWindowProfile(windowId, profileId);
      return { reloaded: false };
    }
    if (backend.kind === "peer") {
      await runtime.retargetPeerWindow(windowId, { hostId, profileId });
      closePeerSocket(windowId, 1000, "retargeted");
    } else {
      await runtime.convertWindowToPeer(windowId, { hostId, profileId });
    }
    await adapter.reload(windowId);
    return { reloaded: true };
  });
  handle("peers:window:activate-local", async (event, payload): Promise<PeerWindowActivateResult> => {
    const adapter = requirePeerWindows();
    const { profileId } = validateIpc(peerWindowLocalSchema, payload, "peers:window:activate-local");
    const windowId = callerWindowIdOf(event);
    await runtime.convertWindowToLocal(windowId, profileId);
    closePeerSocket(windowId, 1000, "detached");
    await adapter.reload(windowId);
    return { reloaded: true };
  });
  handle("peers:window:set-profile", async (event, payload) => {
    const { profileId } = validateIpc(peerWindowLocalSchema, payload, "peers:window:set-profile");
    await runtime.setPeerWindowProfile(callerWindowIdOf(event), profileId);
    return true;
  });
  handle("peers:window:attention", async (event, payload) => {
    const { count } = validateIpc(peerWindowAttentionSchema, payload, "peers:window:attention");
    const windowId = callerWindowIdOf(event);
    if (runtime.isPeerWindow(windowId) !== true) throw new Error("This window is not attached to another desktop.");
    peerWindows?.setAttention(windowId, count);
  });
  handle("peers:window:font-size", async (event, payload) => {
    const { size } = validateIpc(peerWindowFontSizeSchema, payload, "peers:window:font-size");
    if (runtime.isPeerWindow(callerWindowIdOf(event)) !== true) {
      throw new Error("This window is not attached to another desktop.");
    }
    await runtime.setPeerWindowFontSize(size);
    return true;
  });

  handle("peer:http", async (event, payload) => {
    const request = validateIpc(peerHttpSchema, payload, "peer:http");
    return runtime.peerWindowRequest(callerWindowIdOf(event), request);
  });

  // One logical socket per window. Events of a socket that was replaced or closed are never delivered.
  const peerSockets = new Map<string, PeerClientSocket>();
  const peerSocketOwners = new Map<string, Electron.WebContents>();
  const peerSocketWatchedSenders = new WeakSet<object>();
  const emitPeerSocketState = (windowId: string, state: PeerWsState): void => {
    emitToWindow?.(windowId, "peer:ws:state", state);
  };
  const closePeerSocket = (windowId: string, code: number, reason: string): void => {
    const socket = peerSockets.get(windowId);
    if (!socket) return;
    peerSockets.delete(windowId);
    peerSocketOwners.delete(windowId);
    try {
      socket.close(code, reason);
    } catch {
      // The connection is already gone; nothing is left to close.
    }
  };
  on("peer:ws:open", (event, query) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const parsed = peerWsOpenSchema.safeParse(query);
    if (!parsed.success) {
      emitPeerSocketState(windowId, { state: "closed", code: 1008, reason: "The socket request is not valid." });
      return;
    }
    closePeerSocket(windowId, 1000, "replaced");
    let socket: PeerClientSocket;
    try {
      socket = runtime.peerWindowOpenSocket(windowId, parsed.data);
    } catch (err) {
      emitPeerSocketState(windowId, { state: "closed", code: 1008, reason: describeIpcFailure(err) });
      return;
    }
    peerSockets.set(windowId, socket);
    peerSocketOwners.set(windowId, event.sender);
    const current = () => peerSockets.get(windowId) === socket;
    socket.on("open", () => {
      if (current()) emitPeerSocketState(windowId, { state: "open" });
    });
    socket.on("message", (data) => {
      if (current()) emitToWindow?.(windowId, "peer:ws:message", data);
    });
    socket.on("close", ({ code, reason }) => {
      if (!current()) return;
      peerSockets.delete(windowId);
      peerSocketOwners.delete(windowId);
      emitPeerSocketState(windowId, { state: "closed", code, reason });
    });
    if (!peerSocketWatchedSenders.has(event.sender) && !event.sender.isDestroyed()) {
      peerSocketWatchedSenders.add(event.sender);
      const sender = event.sender;
      sender.once("destroyed", () => {
        peerSocketWatchedSenders.delete(sender);
        for (const [ownedWindowId, owner] of [...peerSocketOwners]) {
          if (owner === sender) closePeerSocket(ownedWindowId, 1001, "window closed");
        }
      });
    }
  });
  on("peer:ws:send", (event, data) => {
    const parsed = peerWsSendSchema.safeParse(data);
    if (!parsed.success) return;
    try {
      peerSockets.get(getWindowIdByWebContentsId?.(event.sender.id) ?? "")?.send(parsed.data);
    } catch {
      // Not open any more: the close event already told the renderer, and typing must not raise a toast per key.
    }
  });
  on("peer:ws:close", (event, payload) => {
    const parsed = peerWsCloseSchema.safeParse(payload ?? {});
    if (!parsed.success) return;
    peerSockets.get(getWindowIdByWebContentsId?.(event.sender.id) ?? "")?.close(parsed.data.code, parsed.data.reason);
  });

  return () => {
    for (const windowId of [...peerSockets.keys()]) closePeerSocket(windowId, 1001, "shutting down");
  };
}
