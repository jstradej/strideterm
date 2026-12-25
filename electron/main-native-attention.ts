import { app, BrowserWindow, nativeImage, Notification } from "electron";
import path from "node:path";
import { openPeerHostWindow } from "./backend/ipc.js";
import { summarizeAttentionForProfile } from "./backend/runtime-utils.js";
import { shouldShowSystemNotification } from "./backend/notifications/system-notification-dedupe.js";
import {
  computeAppBadge,
  peerAttentionBody,
  pickPeerWindowToFocus,
  shouldNotifyPeerAttention,
  topAttentionProfile,
} from "./peer-attention-native.js";
import { APP_CONFIG } from "../config/app-config.js";
import type { AppState as StoredAppState } from "./shared/types/state.js";
import type { PeerWindowsAdapter } from "./backend/ipc.js";
import type { getLogger } from "./backend/logger.js";
import type { RuntimeState } from "./main-state.js";

export interface MainNativeAttentionCtx {
  log: ReturnType<typeof getLogger>;
  runtimeState: RuntimeState;
  windowRegistry: Map<string, BrowserWindow>;
  isPeerWindowId: (windowId: string | undefined) => boolean;
  reportedInboxes: Map<string, { profileId: string; count: number }>;
  peerWindowAttention: Map<string, number>;
  windowAttentionCount: Map<string, number>;
  peerWindowTitle: (windowId: string) => string;
  dataDirTitleSuffix: () => string;
  getWindowProfileId: (windowId: string) => string | null;
  peerWindowsAdapter: PeerWindowsAdapter;
}

export function createMainNativeAttention(ctx: MainNativeAttentionCtx) {
  const {
    log,
    runtimeState,
    windowRegistry,
    isPeerWindowId,
    reportedInboxes,
    peerWindowAttention,
    windowAttentionCount,
    peerWindowTitle,
    dataDirTitleSuffix,
    getWindowProfileId,
    peerWindowsAdapter,
  } = ctx;

  function createOverlayIcon(count: number, waitingCount: number): Electron.NativeImage {
    const label = count > 9 ? "9+" : String(count);
    const fill = waitingCount > 0 ? "#ff6f8d" : "#ffb347";
    const fontSize = count > 9 ? 15 : 18;
    const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <circle cx="16" cy="16" r="15" fill="${fill}" />
      <text
        x="16"
        y="21"
        text-anchor="middle"
        font-family="Segoe UI, Arial, sans-serif"
        font-size="${fontSize}"
        font-weight="700"
        fill="#09111b"
      >${label}</text>
    </svg>
  `;
    return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
  }

  /** Title, overlay icon and taskbar flash of one window for `winCount` alerts. */
  function applyWindowAttention(
    windowId: string,
    win: BrowserWindow,
    baseTitle: string,
    winCount: number,
    winWaitingCount: number,
  ): void {
    win.setTitle(winCount > 0 ? `(${winCount}) ${baseTitle}` : baseTitle);

    if (process.platform === "win32") {
      win.setOverlayIcon(
        winCount > 0 ? createOverlayIcon(winCount, winWaitingCount) : null,
        winCount > 0
          ? `${winCount} workspace alert${winCount === 1 ? "" : "s"}${winWaitingCount ? `, ${winWaitingCount} waiting for input` : ""}`
          : "",
      );
    }

    const prevCount = windowAttentionCount.get(windowId) ?? 0;
    const shouldFlash = winCount > prevCount && !win.isFocused();
    if (shouldFlash) {
      log.debug("flashing taskbar", { windowId, winCount, winWaitingCount, prevCount });
      win.flashFrame(true);
    } else if (winCount === 0 || win.isFocused()) {
      win.flashFrame(false);
    }
    windowAttentionCount.set(windowId, winCount);
  }

  /** The app-wide badge: this machine's alerts plus those of every open window attached to another desktop. */
  function updateAppBadge(): void {
    if (!app.setBadgeCount) return;
    const windowCounts = new Map<string, number[]>();
    for (const { id, hostId } of peerWindowsOfHost()) {
      windowCounts.set(hostId, [...(windowCounts.get(hostId) ?? []), peerWindowAttention.get(id) ?? 0]);
    }
    const polled = new Map<string, number>();
    for (const host of runtimeState.runtime?.getPeerHostAttention?.() ?? []) polled.set(host.hostId, host.total);
    const hostIds = new Set([...windowCounts.keys(), ...polled.keys()]);
    app.setBadgeCount(
      computeAppBadge(
        runtimeState.lastAttentionCount,
        [...hostIds].map((hostId) => ({
          polledTotal: polled.get(hostId) ?? null,
          windowCounts: windowCounts.get(hostId) ?? [],
        })),
      ),
    );
  }

  /** Open windows attached to another desktop, with the host and profile each one shows. */
  function peerWindowsOfHost(
    hostId?: string,
  ): Array<{ id: string; win: BrowserWindow; hostId: string; remoteProfileId: string }> {
    const found: Array<{ id: string; win: BrowserWindow; hostId: string; remoteProfileId: string }> = [];
    for (const [id, win] of windowRegistry) {
      if (win.isDestroyed()) continue;
      const backend = runtimeState.runtime?.getWindowBackend?.(id);
      if (backend?.kind !== "peer" || (hostId !== undefined && backend.hostId !== hostId)) continue;
      found.push({ id, win, hostId: backend.hostId, remoteProfileId: backend.remoteProfileId });
    }
    return found;
  }

  const peerAttentionNotifications = new Map<string, Notification>();

  function focusPeerHost(hostId: string): void {
    const runtime = runtimeState.runtime;
    const profiles =
      runtime?.getPeerHostAttention?.().find((host: { hostId: string }) => host.hostId === hostId)?.profiles ?? [];
    const windows = peerWindowsOfHost(hostId);
    const targetId = pickPeerWindowToFocus(windows, profiles);
    const target = windows.find((entry) => entry.id === targetId);
    if (target) {
      if (target.win.isMinimized()) target.win.restore();
      target.win.show();
      target.win.focus();
      return;
    }
    const profileId =
      topAttentionProfile(profiles) ??
      runtime?.listPeerHosts?.().find((host: { id: string }) => host.id === hostId)?.profiles[0]?.id;
    if (!profileId) {
      log.warn("no profile to open for an attached desktop's alerts", { hostId });
      return;
    }
    void openPeerHostWindow(runtime, peerWindowsAdapter, { hostId, profileId }).catch((error: Error) => {
      log.warn("could not open a window for an attached desktop's alerts", { hostId, err: error.message });
    });
  }

  function onPeerHostAttention(payload: { hostId?: string; total?: number; previousTotal?: number | null }): void {
    updateAppBadge();
    const hostId = String(payload?.hostId ?? "");
    const total = Number(payload?.total ?? 0);
    if (!hostId) return;
    const windows = peerWindowsOfHost(hostId);
    if (
      !shouldNotifyPeerAttention({
        previousTotal: payload.previousTotal ?? null,
        total,
        hostWindowFocused: windows.some((entry) => entry.win.isFocused()),
      })
    ) {
      return;
    }
    for (const entry of windows) entry.win.flashFrame(true);
    if (!Notification.isSupported() || !shouldShowSystemNotification(`peer-attention:${hostId}`)) return;
    const label =
      runtimeState.runtime?.listPeerHosts?.().find((host: { id: string }) => host.id === hostId)?.label || "strIDEterm";
    peerAttentionNotifications.get(hostId)?.close();
    const notification = new Notification({
      title: label,
      body: peerAttentionBody(total),
      icon: path.join(app.getAppPath(), "assets", "icon.png"),
    });
    peerAttentionNotifications.set(hostId, notification);
    notification.on("click", () => focusPeerHost(hostId));
    notification.on("close", () => {
      if (peerAttentionNotifications.get(hostId) === notification) peerAttentionNotifications.delete(hostId);
    });
    notification.show();
  }

  function setPeerWindowAttention(windowId: string, count: number): void {
    peerWindowAttention.set(windowId, count);
    const win = windowRegistry.get(windowId);
    if (win && !win.isDestroyed()) applyWindowAttention(windowId, win, peerWindowTitle(windowId), count, 0);
    updateAppBadge();
  }

  function updateNativeAttention(payload: Record<string, unknown> | null | undefined): void {
    if (!payload) return;
    const appState = payload.appState as StoredAppState | undefined;
    const profiles = appState?.profiles || [];
    const windowProfiles = new Map(appState?.windowSlots?.map((slot) => [slot.id, slot.profileId]));
    const reportedCounts = new Map<string, number>();
    for (const [windowId, report] of reportedInboxes) {
      if (windowProfiles.get(windowId) === report.profileId) reportedCounts.set(report.profileId, report.count);
    }
    const profileIds = new Set(["default", ...profiles.map((profile) => profile.id)]);
    const summaries = new Map(
      [...profileIds].map((id) => [
        id,
        summarizeAttentionForProfile(
          payload as Parameters<typeof summarizeAttentionForProfile>[0],
          id,
          reportedCounts.get(id),
        ),
      ]),
    );
    const count = [...summaries.values()].reduce((total, summary) => total + summary.count, 0);

    if (count !== runtimeState.lastAttentionCount) {
      log.trace("attention count changed", { prevCount: runtimeState.lastAttentionCount, newCount: count });
    }
    runtimeState.lastAttentionCount = count;
    updateAppBadge();

    // Per-window title + overlay icon + flash (§4.2: route to every window
    // whose profile owns the alert — a profile may be open in several windows,
    // and each of them gets the same badge/flash).
    for (const [windowId, win] of windowRegistry) {
      if (win.isDestroyed()) continue;
      if (isPeerWindowId(windowId)) {
        applyWindowAttention(windowId, win, peerWindowTitle(windowId), peerWindowAttention.get(windowId) ?? 0, 0);
        continue;
      }
      const profileId = getWindowProfileId(windowId);
      const activeProfile = profiles.find((p) => p.id === profileId);
      const profileSuffix = activeProfile && profileId !== "default" ? ` [${activeProfile.name}]` : "";

      // Alert count for this window = alerts in the window's profile.
      const { count: winCount, waitingCount: winWaitingCount } = summaries.get(profileId ?? "default") ?? {
        count: 0,
        waitingCount: 0,
      };

      applyWindowAttention(
        windowId,
        win,
        APP_CONFIG.electron.title + profileSuffix + dataDirTitleSuffix(),
        winCount,
        winWaitingCount,
      );
    }
  }

  return { onPeerHostAttention, setPeerWindowAttention, updateNativeAttention };
}
