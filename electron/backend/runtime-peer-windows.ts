import { mobileSessionInfo } from "../shared/panel-presentation.js";
import { parseSessionId } from "./default-state.js";
import {
  continuityPhoneIdentity,
  PEER_DESKTOP_ACTIVITY_PATH,
  DESKTOP_ACTIVITY_TTL_MS,
} from "./mobile/mobile-continuity.js";
import type { PeerHostingSettings, PeerListenerInfo, PeerAttachmentCopyRequest } from "../shared/peers.js";
import type { AttachmentReadRequest } from "../shared/attachment-upload.js";
import type { SaveInstallationNote, UndoInstallationNote } from "../shared/sidebar-notes.js";
import type { createRuntimePeers } from "./runtime-peers.js";
import type { AppState } from "../shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimePeerWindowsLate {
  readonly runtimePeers: ReturnType<typeof createRuntimePeers>;
  readonly mobileManager: Untyped;
}

export interface RuntimePeerWindowsCtx {
  late: RuntimePeerWindowsLate;
  getState: () => AppState;
  broadcastState: () => void;
}

export function createRuntimePeerWindows(ctx: RuntimePeerWindowsCtx) {
  const { late, getState, broadcastState } = ctx;
  const nativeDesktopInput = new Map<string, number>();
  const peerActivitySent = new Map<string, { at: number; hostId: string; profileId: string }>();
  const peerActivityHosts = new Map<string, { clientId: string; at: number }>();
  const peerLockedAt = new Map<string, number>();
  const peerInputAt = new Map<string, number>();
  const peerActivityTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let desktopActivityLocked = false;
  const peerWindowNavigation = new Set([
    "/api/workspace/activate",
    "/api/project/activate",
    "/api/session/activate",
    "/api/session/activate-in-window",
    "/api/profile/activate",
    "/api/remote-client/profile/activate",
    "/api/remote-client/session/activate",
    "/api/remote-client/target/activate",
    "/api/remote-client/workspace/activate",
  ]);
  function desktopActivityTarget(profileId: string, workspaceId: string, sessionId: string) {
    const state = getState();
    if (state.settings.remoteAccess.paused || !state.profiles.some((profile) => profile.id === profileId)) return null;
    const workspace = state.workspaces.find((item) => item.id === workspaceId && item.kind !== "group");
    if (!workspace || (workspace.profileId || "default") !== profileId) return null;
    const descriptor = parseSessionId(sessionId);
    const panel =
      descriptor?.workspaceId === workspaceId
        ? workspace.panels.find((item) => item.id === descriptor.panelId && !item.hostedBy)
        : undefined;
    return {
      profileId,
      workspaceId,
      ...(panel ? { panelId: panel.id, sessionInfo: mobileSessionInfo(workspace, panel) } : {}),
    };
  }
  function publishPeerDesktopInput(windowId: string, at: number, navigated = false): void {
    const backend = late.runtimePeers.getWindowBackend(windowId);
    if (backend.kind !== "peer" || desktopActivityLocked || getState().settings.remoteAccess.paused) return;
    const sent = peerActivitySent.get(windowId);
    if (
      sent?.hostId === backend.hostId &&
      sent.profileId === backend.remoteProfileId &&
      at - sent.at < 60_000 &&
      !navigated
    ) {
      if (!peerActivityTimers.has(windowId)) {
        const timer = setTimeout(
          () => {
            peerActivityTimers.delete(windowId);
            const pendingAt = nativeDesktopInput.get(windowId);
            const binding = late.runtimePeers.getWindowBackend(windowId);
            if (
              pendingAt &&
              pendingAt > sent.at &&
              binding.kind === "peer" &&
              binding.hostId === sent.hostId &&
              binding.remoteProfileId === sent.profileId
            ) {
              publishPeerDesktopInput(windowId, pendingAt, true);
            }
          },
          Math.max(0, sent.at + 60_000 - Date.now()),
        );
        timer.unref?.();
        peerActivityTimers.set(windowId, timer);
      }
      return;
    }
    clearTimeout(peerActivityTimers.get(windowId));
    peerActivityTimers.delete(windowId);
    const phones = late.mobileManager.desktopActivityRecipients(true).map(continuityPhoneIdentity);
    if (!phones.length) return;
    peerActivitySent.set(windowId, { at, hostId: backend.hostId, profileId: backend.remoteProfileId });
    peerActivityHosts.set(backend.hostId, { clientId: backend.clientId, at });
    void late.runtimePeers
      .peerWindowRequest(windowId, {
        method: "POST",
        pathname: PEER_DESKTOP_ACTIVITY_PATH,
        body: JSON.stringify({ at, ageMs: Date.now() - at, phones }),
        headers: { "content-type": "application/json" },
      })
      .catch(() => undefined);
  }

  function stopActivityTimers(): void {
    for (const timer of peerActivityTimers.values()) clearTimeout(timer);
  }

  return {
    stopActivityTimers,
    api: {
      getPeerHostState: () => late.runtimePeers.getHostState(),
      setPeerHosting: (input: PeerHostingSettings) => late.runtimePeers.setHosting(input),
      approvePeerPairing: (input: { pairingId: string; code: string }) => late.runtimePeers.approvePairing(input),
      rejectPeerPairing: (pairingId: string) => late.runtimePeers.rejectPairing(pairingId),
      removePeerDevice: (deviceId: string) => late.runtimePeers.removeDevice(deviceId),
      renamePeerDevice: (input: { deviceId: string; name: string }) => late.runtimePeers.renameDevice(input),
      peerHello: () => late.runtimePeers.hello(),
      peerAttention: () => late.runtimePeers.attention(),
      peerListDirectories: (requested: string) => late.runtimePeers.listDirectories(requested),
      peerListAttachments: () => late.runtimePeers.listAttachments(),
      peerReadAttachment: (request: AttachmentReadRequest) => late.runtimePeers.readAttachment(request),
      getPeerHostAttention: () => late.runtimePeers.getPeerHostAttention(),
      setPeerListenerInfo: (info: PeerListenerInfo) => late.runtimePeers.setListenerInfo(info),
      // Attaching profiles between desktops (device side). Desktop IPC only: no remote route reaches any of these, and
      // the window-bound ones resolve the host from the window's binding, never from the caller's request.
      listPeerHosts: () => late.runtimePeers.listHosts(),
      listPeerAttachments: (hostId: string) => late.runtimePeers.listHostAttachments(hostId),
      getPeerGlobalNote: (hostId: string) => late.runtimePeers.getHostGlobalNote(hostId),
      savePeerGlobalNote: (hostId: string, input: SaveInstallationNote) =>
        late.runtimePeers.saveHostGlobalNote(hostId, input),
      undoPeerGlobalNote: (hostId: string, input: UndoInstallationNote) =>
        late.runtimePeers.undoHostGlobalNote(hostId, input),
      startPeerAttachmentCopy: (request: PeerAttachmentCopyRequest, windowId: string) =>
        late.runtimePeers.startAttachmentCopy(request, windowId),
      cancelPeerAttachmentCopy: (copyId: string, windowId: string) =>
        late.runtimePeers.cancelAttachmentCopy(copyId, windowId),
      refreshPeerHost: (hostId: string, options?: { force?: boolean }) =>
        late.runtimePeers.refreshHost(hostId, options),
      startPeerPairing: (target: { address: string; port: number }) => late.runtimePeers.startPairing(target),
      cancelPeerPairing: (attemptId: string) => late.runtimePeers.cancelPairing(attemptId),
      removePeerHost: (hostId: string) => late.runtimePeers.removeHost(hostId),
      updatePeerHostAddress: (target: { hostId: string; address: string; port: number }) =>
        late.runtimePeers.updateHostAddress(target),
      renamePeerHost: (input: { hostId: string; label: string }) => late.runtimePeers.renameHost(input),
      acceptPeerHostVersion: (input: { hostId: string; hostAppVersion: string }) =>
        late.runtimePeers.acceptHostVersion(input),
      getWindowBackend: (windowId: string) => late.runtimePeers.getWindowBackend(windowId),
      hasNativeDesktopActivityRecipients(): boolean {
        return !getState().settings.remoteAccess.paused && late.mobileManager.desktopActivityRecipients().length > 0;
      },
      recordNativeDesktopInput(windowId: string, at: number): void {
        if (desktopActivityLocked) return;
        const now = Date.now();
        for (const [id, timestamp] of nativeDesktopInput) {
          if (now - timestamp > DESKTOP_ACTIVITY_TTL_MS) nativeDesktopInput.delete(id);
        }
        for (const [id, sample] of peerActivitySent) {
          if (now - sample.at > DESKTOP_ACTIVITY_TTL_MS) peerActivitySent.delete(id);
        }
        for (const [id, sample] of peerActivityHosts) {
          if (now - sample.at > DESKTOP_ACTIVITY_TTL_MS) peerActivityHosts.delete(id);
        }
        const previous = nativeDesktopInput.get(windowId);
        nativeDesktopInput.set(windowId, at);
        if (late.runtimePeers.isPeerWindow(windowId)) {
          publishPeerDesktopInput(windowId, at, previous === undefined || at - previous >= DESKTOP_ACTIVITY_TTL_MS);
          return;
        }
        const slot = getState().windowSlots.find((item) => item.id === windowId);
        if (!slot) return;
        const target = desktopActivityTarget(slot.profileId, slot.activeWorkspaceId, slot.activeSessionId);
        if (target) late.mobileManager.recordDesktopInput("local", target, at);
      },
      setNativeDesktopActivityLocked(locked: boolean): void {
        desktopActivityLocked = locked;
        if (!locked) return;
        late.mobileManager.lockDesktopActivity("local");
        const at = Date.now();
        for (const [hostId, { clientId }] of peerActivityHosts) {
          void late.runtimePeers.peerClient
            .request(hostId, {
              method: "POST",
              pathname: PEER_DESKTOP_ACTIVITY_PATH,
              body: JSON.stringify({ at, locked: true }),
              headers: { "content-type": "application/json", "x-strideterm-client-id": clientId },
            })
            .catch(() => undefined);
        }
        for (const timer of peerActivityTimers.values()) clearTimeout(timer);
        peerActivityTimers.clear();
        nativeDesktopInput.clear();
        peerActivitySent.clear();
        peerActivityHosts.clear();
      },
      recordPeerDesktopInput(
        deviceId: string,
        view: { profileId: string; activeWorkspaceId: string; activeSessionId: string },
        at: number,
        phones: string[],
      ): void {
        if (!getState().settings.integrations.peers.devices.some((device) => device.id === deviceId)) return;
        if (at <= (peerLockedAt.get(deviceId) ?? 0) || at < (peerInputAt.get(deviceId) ?? 0)) return;
        peerLockedAt.delete(deviceId);
        for (const [id, timestamp] of peerInputAt) {
          if (Date.now() - timestamp > DESKTOP_ACTIVITY_TTL_MS) peerInputAt.delete(id);
        }
        peerInputAt.set(deviceId, at);
        const target = desktopActivityTarget(view.profileId, view.activeWorkspaceId, view.activeSessionId);
        if (target)
          late.mobileManager.recordDesktopInput(`peer:${deviceId}`, target, Math.min(at, Date.now()), new Set(phones));
      },
      lockPeerDesktopActivity(deviceId: string, at = Date.now()): void {
        if (at < (peerInputAt.get(deviceId) ?? 0)) return;
        peerInputAt.delete(deviceId);
        const now = Date.now();
        for (const [id, timestamp] of peerLockedAt) {
          if (now - timestamp > DESKTOP_ACTIVITY_TTL_MS) peerLockedAt.delete(id);
        }
        peerLockedAt.set(deviceId, Math.max(at, peerLockedAt.get(deviceId) ?? 0));
        late.mobileManager.lockDesktopActivity(`peer:${deviceId}`);
      },
      isPeerWindow: (windowId: string) => late.runtimePeers.isPeerWindow(windowId),
      getLocalProfilesOverview: () => late.runtimePeers.getLocalProfilesOverview(),
      createPeerWindowSlot: (input: { hostId: string; profileId: string; cloneFromWindowId?: string }) =>
        late.runtimePeers.createPeerWindowSlot(input),
      requirePeerHostOnline: (hostId: string) => late.runtimePeers.requireHostOnline(hostId),
      retargetPeerWindow: (windowId: string, target: { hostId: string; profileId: string }) =>
        late.runtimePeers.retargetPeerWindow(windowId, target),
      async setPeerWindowFontSize(size: number): Promise<void> {
        await late.runtimePeers.setTerminalFontSize(size);
        broadcastState();
      },
      removePeerWindowSlot: (windowId: string) => late.runtimePeers.removePeerWindowSlot(windowId),
      updatePeerWindowSlotBounds: (
        windowId: string,
        bounds: { x: number; y: number; width: number; height: number },
        displayId?: number,
      ) => late.runtimePeers.updatePeerWindowSlotBounds(windowId, bounds, displayId),
      setPeerWindowProfile: (windowId: string, profileId: string) =>
        late.runtimePeers.setPeerWindowProfile(windowId, profileId),
      async peerWindowRequest(
        windowId: string,
        request: { method: string; pathname: string; headers?: Record<string, string>; body?: string },
      ) {
        const pathname = new URL(request.pathname, "http://localhost").pathname;
        if (pathname === PEER_DESKTOP_ACTIVITY_PATH) throw new Error("Desktop activity requires native input");
        const startedAt = Date.now();
        const result = await late.runtimePeers.peerWindowRequest(windowId, request);
        const at = nativeDesktopInput.get(windowId);
        if (
          result.status === 200 &&
          request.method === "POST" &&
          peerWindowNavigation.has(pathname) &&
          at !== undefined &&
          Math.abs(startedAt - at) < 400 &&
          Date.now() - at < 2_000
        ) {
          publishPeerDesktopInput(windowId, at, true);
        }
        return result;
      },
      peerWindowOpenSocket: (windowId: string, query: Record<string, string>) =>
        late.runtimePeers.peerWindowOpenSocket(windowId, query),
    },
  };
}
