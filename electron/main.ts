import { bindCommanderMediaKey } from "./commander-media-key.js";
import { applicationMenu } from "./application-menu.js";
import {
  app,
  BrowserWindow,
  globalShortcut,
  systemPreferences,
  nativeTheme,
  safeStorage,
  shell,
  Menu,
  screen,
  powerMonitor,
} from "electron";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createRuntime } from "./backend/runtime.js";
import { registerIpc } from "./backend/ipc.js";
import { startRemoteServer } from "./backend/remote-server.js";
import { loadUiPackageDescriptor } from "./backend/ui-package-descriptor.js";
import { parseReviewBridgeMcpArgs, runReviewBridgeMcpServer } from "./backend/review-bridge-mcp.js";
import { runSshMcpStdioServer } from "./backend/ssh-mcp-stdio.js";
import { runInternalMcpStdioServer } from "./backend/internal-mcp/internal-mcp-stdio.js";
import { normalizeState, MIGRATION_WINDOW_SLOT_ID } from "./backend/default-state.js";
import { inheritShellPath } from "./backend/fix-path.js";
import { startFreezeWatchdog } from "./backend/freeze-watchdog.js";
import { APP_CONFIG, getRendererDevUrl } from "../config/app-config.js";
import { getLogger, getLogDir, setLogDir } from "./backend/logger.js";
import { applySystemCaTrust } from "./backend/net/system-ca.js";
import { SMOKE_READY_MARKER } from "./shared/smoke-protocol.js";
import { detectAppDistribution } from "./shared/app-distribution.js";
import { createPerformanceSampler } from "./performance-metrics.js";
import type { FilePopoutPayload } from "./shared/ipc-bridge.js";
import type { AppState as StoredAppState, WindowSlot } from "./shared/types/state.js";
import type { PeerWindowSlot } from "./shared/peers.js";
import { notePopoutTargetSchema } from "./shared/sidebar-notes.js";
import { PEER_HOST_NOTE_CHANGED_CHANNEL } from "./shared/peer-host-note-events.js";
import { isEventAllowedInPeerWindow } from "./shared/peer-window-channels.js";
import type { CpuProfileCaptureResult, RevealResult } from "./shared/performance.js";
import { createMainShutdown } from "./main-shutdown.js";
import { createMainPopoutWindows, type DiffPopoutPayload } from "./main-popout-windows.js";
import { createMainPeerServer } from "./main-peer-server.js";
import { createMainNativeAttention } from "./main-native-attention.js";
import { createMainAppUpdates, registerAppUpdateIpc } from "./main-app-updates.js";
import { createMainBootstrapIpc, type AppState } from "./main-bootstrap-ipc.js";
import { mainState, type RuntimeState } from "./main-state.js";

// --- Custom data directory (--data-dir <path> or STRIDETERM_DATA_DIR env) ---
function resolveDataDir(): string {
  const args = process.argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--data-dir" && args[i + 1]) return path.resolve(args[i + 1]);
    if (args[i].startsWith("--data-dir=")) return path.resolve(args[i].slice("--data-dir=".length));
  }
  return process.env.STRIDETERM_DATA_DIR ? path.resolve(process.env.STRIDETERM_DATA_DIR) : "";
}

// --- WebGL terminal renderer opt-out (--no-webgl or STRIDETERM_DISABLE_WEBGL) ---
// CLI flag wins over env var; the renderer reads the resolved value through
// the preload bridge so a user can disable WebGL without rebuilding when
// their device's WebGL2 stack is broken (some older Macs, certain Intel iGPUs).
function resolveWebglDisabled(): boolean {
  if (process.argv.slice(1).some((arg) => arg === "--no-webgl")) {
    return true;
  }
  return APP_CONFIG.terminal.disableWebgl;
}

const customDataDir = resolveDataDir();
const userDataPath = customDataDir || path.join(os.homedir(), ".strideterm");
const webglDisabled = resolveWebglDisabled();

// Expose the resolved data dir via env so modules that read it lazily
// (DEFAULT_REVIEW_ROOT getters, strideDataDir() helper in default-state.js,
// runtime fallbacks) see the same path — including when the user passed
// --data-dir on the CLI rather than setting the env var manually.
if (customDataDir) {
  process.env.STRIDETERM_DATA_DIR = customDataDir;
}

// Resolve where extraResources live at runtime. In packaged apps that's
// `process.resourcesPath` (loose files next to app.asar — readable by
// external programs like bash/zsh/child processes). In dev we walk up to
// the repo root because process.resourcesPath there points to Electron's
// own resources dir, not ours.
//
// Anything passed to a shell or executed as a script (shell-integration
// rc files, plugin scripts) MUST come from this dir, not from app.asar/.
function resolveResourcesDir(): string {
  if (app.isPackaged) return process.resourcesPath;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (dir !== path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  return dir;
}
const resourcesDir = resolveResourcesDir();
process.env.STRIDETERM_RESOURCES_DIR = resourcesDir;

// When using a custom data dir, change the app name so Electron uses a
// separate single-instance lock and separate session data.
if (customDataDir) {
  const suffix = path.basename(customDataDir);
  app.name = `strideterm-${suffix}`;
  app.setPath("userData", path.join(customDataDir, "electron-data"));
  setLogDir(path.join(customDataDir, "logs"));
}

const log = getLogger("main");

// Trust the OS certificate store alongside Node's bundled roots, so fetch/ws work behind corporate
// TLS inspection. Top level, before app.whenReady() and before anything can open a pooled
// connection; logs counts and time only, never certificates.
log.info("tls trust store", applySystemCaTrust());
// Use app.getVersion() instead of require("../package.json") to avoid
// path resolution issues after compilation to dist-electron/.
const packageVersion = app.getVersion();

// Diagnostic: trace every app.quit() / app.exit() caller. Multi-window debugging
// needs to know which code path triggers shutdown when only one of several
// windows is closed (Electron's before-quit handler runs async, so a callstack
// captured inside the handler doesn't reach the original caller — we have to
// snapshot it at the call site).
const _origQuit = app.quit.bind(app);
const _origExit = app.exit.bind(app);
app.quit = (() => {
  log.warn("app.quit() called", { stack: new Error("app.quit").stack });
  _origQuit();
}) as typeof app.quit;
app.exit = ((code?: number) => {
  log.warn("app.exit() called", { code, stack: new Error("app.exit").stack });
  _origExit(code);
}) as typeof app.exit;

// Suppress EPIPE errors that occur when the renderer disconnects during dev reload
process.on("uncaughtException", (error: NodeJS.ErrnoException) => {
  if (error?.code === "EPIPE" || error?.message?.includes("EPIPE")) {
    return;
  }
  // Don't quit on uncaughtException: a recoverable bug deep in some background
  // task (e.g. TDZ in runtime bootstrap, a stale event firing on a destroyed
  // BrowserWindow) used to shut down every window the user had open, losing
  // their work. Log loudly instead and let the user decide whether to restart.
  log.error("uncaughtException (NOT quitting)", {
    err: error?.message,
    code: error?.code,
    stack: error?.stack,
  });
  console.error("Uncaught exception (continuing):", error);
});

process.on("unhandledRejection", (reason: unknown) => {
  const err = reason as { message?: string; stack?: string; code?: string } | undefined;
  log.error("unhandledRejection", {
    err: err?.message ?? String(reason),
    code: err?.code,
    stack: err?.stack,
  });
});

const isDev = !app.isPackaged;
// WHICH REMOTE ENVIRONMENT this launch talks to, when nothing else declared one. This is the
// launcher's explicit default, not a guess from a project id, a data directory or a Git branch —
// `bootstrap-trust.ts#bootstrapEnvironmentFor` never derives one itself. `dev.ps1` explicitly sets
// `STRIDETERM_ENV=local` for the development loop. All other bare Electron launches default to prod,
// whether packaged or run from source. This only declares the environment; online services are
// prepared lazily when the user requests an online action.
if (process.env.STRIDETERM_ENV === undefined) {
  process.env.STRIDETERM_ENV = "prod";
}
const appDistribution = detectAppDistribution({
  isPackaged: app.isPackaged,
  platform: process.platform,
  windowsStore: process.windowsStore === true,
  env: process.env,
});
const rendererUrl = getRendererDevUrl();
const isSmokeTest = process.env.STRIDETERM_SMOKE_TEST === "1";
const forceDist = process.env.STRIDETERM_FORCE_DIST === "1" || isSmokeTest;

// --- Window registry ---
// Maps stable windowId (UUID) → BrowserWindow
const windowRegistry = new Map<string, BrowserWindow>();
const appUpdates = createMainAppUpdates({
  log,
  windowRegistry,
  packageVersion,
  appDistribution,
  resourcesDir,
  emitToWindow,
});
// Maps webContents ID → windowId (for IPC source-window resolution)
const webContentsToWindowId = new Map<number, string>();
// Per-window focus timestamps (ms since epoch) for primary-window selection
const windowFocusedAt = new Map<string, number>();
// Per-window attention count (for flash logic)
const windowAttentionCount = new Map<string, number>();
const reportedInboxes = new Map<string, { profileId: string; count: number }>();
// Attention count a window attached to another desktop reported for itself. Never derived from a local profile.
const peerWindowAttention = new Map<string, number>();
// Peer windows restored at startup, for the moments before the runtime exists to answer which windows are peers.
const bootPeerWindowIds = new Set<string>();
let markIpcRegistered: () => void = () => {};
let markIpcFailed: (error: unknown) => void = () => {};
// Settles when registerIpc has run (or the runtime failed to start); a peer window's boot waits on it.
const ipcRegistered = new Promise<void>((resolve, reject) => {
  markIpcRegistered = resolve;
  markIpcFailed = reject;
});
ipcRegistered.catch(() => undefined);

// Set once runShutdownCleanupOnce has settled (or timed out) — the re-entrant
// before-quit then falls through and lets the quit proceed.
let shutdownCleanupComplete = false;

function parseFilePopoutPayload(raw: unknown): FilePopoutPayload | string {
  if (!raw || typeof raw !== "object") return "payload required";
  const p = raw as Record<string, unknown>;
  for (const key of ["rootPath", "relativePath", "name"] as const) {
    if (typeof p[key] !== "string" || !(p[key] as string).trim()) return `${key} must be a non-empty string`;
  }
  if (p.content !== undefined && typeof p.content !== "string") return "content must be a string";
  if (p.dirty !== undefined && typeof p.dirty !== "boolean") return "dirty must be a boolean";
  return {
    rootPath: p.rootPath as string,
    relativePath: p.relativePath as string,
    name: p.name as string,
    ...(p.content !== undefined ? { content: p.content as string } : {}),
    ...(p.dirty !== undefined ? { dirty: p.dirty as boolean } : {}),
  };
}

function applyNativeTheme(payload: Record<string, unknown> | undefined): void {
  const themeSetting =
    ((payload?.appState as Record<string, unknown> | undefined)?.settings as Record<string, unknown> | undefined)
      ?.theme || "dark";
  nativeTheme.themeSource = (themeSetting === "system" ? "system" : themeSetting) as "system" | "dark" | "light";
}

/**
 * Return the window that had focus most recently (non-minimized preferred). `localOnly` skips windows attached to
 * another desktop, for callers that act on THIS machine's data (a screenshot sent to a chat).
 */
function getPrimaryWindow(options: { localOnly?: boolean } = {}): BrowserWindow | null {
  const eligible = (id: string) => !options.localOnly || !isPeerWindowId(id);
  let best: BrowserWindow | null = null;
  let bestTime = -1;
  for (const [id, win] of windowRegistry) {
    if (win.isDestroyed()) continue;
    if (win.isMinimized()) continue;
    if (!eligible(id)) continue;
    const t = windowFocusedAt.get(id) ?? 0;
    if (t > bestTime) {
      bestTime = t;
      best = win;
    }
  }
  if (!best) {
    // Fallback: first non-destroyed window
    for (const [id, win] of windowRegistry) {
      if (!win.isDestroyed() && eligible(id)) return win;
    }
  }
  return best;
}

let desktopScreenLocked = false;
let desktopSuspended = false;
let desktopActivityLockGeneration = 0;

function syncNativeDesktopActivityLock(): void {
  const locked = desktopScreenLocked || desktopSuspended;
  if (locked) desktopActivityLockGeneration += 1;
  runtimeState.runtime?.setNativeDesktopActivityLocked?.(locked);
}

const runtimeState: RuntimeState = {
  runtime: null,
  runtimeReady: Promise.resolve(),
  runtimeInteractive: false,
  bootstrapPayload: null,
  desiredWorkspaceId: "",
  desiredSessionId: "",
  disposeIpc: null,
  remoteServer: null,
  remoteServerRestart: Promise.resolve(),
  unsubscribeRemoteConfig: null,
  peerServer: null,
  peerServerRestart: Promise.resolve(),
  unsubscribePeerEvents: null,
  unsubscribeStateUpdated: null,
  lastAttentionCount: 0,
  get window() {
    return getPrimaryWindow();
  },
};

const mcpMode = parseReviewBridgeMcpArgs(process.argv.slice(1));
const sshMcpMode = process.argv.slice(1).includes("--ssh-mcp");
const internalMcpMode = process.argv.slice(1).includes("--internal-mcp");
const gotSingleInstanceLock = !mcpMode && !sshMcpMode && !internalMcpMode && app.requestSingleInstanceLock();

/** The local profile a window shows; null for a window attached to another desktop, which shows none of ours. */
function getWindowProfileId(windowId: string): string | null {
  if (isPeerWindowId(windowId)) return null;
  const appState = runtimeState.runtime?.getPayload?.()?.appState as Record<string, unknown> | undefined;
  const windowSlots = (appState?.windowSlots as Array<{ id: string; profileId: string }> | undefined) || [];
  return windowSlots.find((s) => s.id === windowId)?.profileId || "default";
}

/** Find ALL live BrowserWindows currently showing a profile (a profile may be open in any number of windows). */
function findWindowsForProfile(profileId: string): { windowId: string; win: BrowserWindow }[] {
  const result: { windowId: string; win: BrowserWindow }[] = [];
  for (const [wid, win] of windowRegistry) {
    if (win.isDestroyed()) continue;
    if (getWindowProfileId(wid) === profileId) result.push({ windowId: wid, win });
  }
  return result;
}

/**
 * Pick the best window of a profile for a UI action:
 *  1. explicit `opts.windowId` when it's a live window of the profile;
 *  2. a window already showing `opts.workspaceId`;
 *  3. the most recently focused non-minimized window of the profile;
 *  4. any live window of the profile.
 * Returns null when the profile has no live window — callers that truly need
 * a desktop window create one via ensureWindowForProfile.
 */
function selectWindowForProfile(
  profileId: string,
  opts: { windowId?: string; workspaceId?: string } = {},
): { windowId: string; win: BrowserWindow } | null {
  const candidates = findWindowsForProfile(profileId);
  if (candidates.length === 0) return null;
  if (opts.windowId) {
    const explicit = candidates.find((c) => c.windowId === opts.windowId);
    if (explicit) return explicit;
  }
  const appState = runtimeState.runtime?.getPayload?.()?.appState as Record<string, unknown> | undefined;
  const slots =
    (appState?.windowSlots as Array<{ id: string; activeWorkspaceId?: string; lastFocusedAt?: number }> | undefined) ||
    [];
  const slotById = new Map(slots.map((s) => [s.id, s]));
  if (opts.workspaceId) {
    const visible = candidates.find((c) => slotById.get(c.windowId)?.activeWorkspaceId === opts.workspaceId);
    if (visible) return visible;
  }
  const byFocus = [...candidates].sort(
    (a, b) => (slotById.get(b.windowId)?.lastFocusedAt || 0) - (slotById.get(a.windowId)?.lastFocusedAt || 0),
  );
  return byFocus.find((c) => !c.win.isMinimized()) || byFocus[0];
}

/**
 * Ensure a desktop window exists for `profileId`. If one already does, focus
 * the best candidate (selectWindowForProfile) and return its id. Otherwise
 * create a new window slot in state, spawn a BrowserWindow for it, and wait
 * until the renderer is ready to receive IPC.
 *
 * Used by the runtime (Telegram dispatch, alert navigation) so a click on a
 * notification for a closed profile just opens the right window. Returns
 * null only when the underlying runtime isn't ready yet (very early startup).
 */
async function ensureWindowForProfile(profileId: string): Promise<string | null> {
  if (!profileId) return null;
  const existing = selectWindowForProfile(profileId);
  if (existing) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.focus();
    return existing.windowId;
  }
  if (!runtimeState.runtimeInteractive || !runtimeState.runtime) {
    log.warn("ensureWindowForProfile: runtime not ready", { profileId });
    return null;
  }
  let newSlot: { id?: string; profileId?: string } | null = null;
  try {
    newSlot = (await runtimeState.runtime.createWindowSlot?.(profileId)) ?? null;
  } catch (err) {
    log.error("ensureWindowForProfile: createWindowSlot threw", {
      profileId,
      err: (err as Error)?.message,
    });
  }
  const newWindowId = newSlot?.id ?? randomUUID();
  log.info("ensureWindowForProfile: spawning new window", { profileId, newWindowId });
  try {
    createWindow(newWindowId, newSlot ?? { profileId });
  } catch (err) {
    log.error("ensureWindowForProfile: createWindow threw", {
      profileId,
      newWindowId,
      err: (err as Error)?.message,
    });
    return null;
  }
  // Wait for the renderer to finish loading so the subsequent IPC actually
  // hits a live process. Without this, the first activateWorkspace / alert
  // navigation fires before the window registers its IPC listeners and the
  // event is silently dropped.
  const win = windowRegistry.get(newWindowId);
  if (win) {
    await new Promise<void>((resolve) => {
      if (!win.webContents.isLoading()) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      win.webContents.once("did-finish-load", finish);
      // Hard cap so a stuck renderer doesn't hang the Telegram dispatch.
      setTimeout(finish, 8_000);
    });
  }
  return newWindowId;
}

/**
 * Create a brand-new window for `profileId` — always a new slot, never the
 * focus-existing shortcut (that's ensureWindowForProfile's job). Shared by
 * the window:create IPC and the second-instance launch path.
 */
async function createWindowForProfile(
  profileId: string,
  options?: { cloneFromWindowId?: string; commander?: boolean },
): Promise<{ windowId?: string; error?: string }> {
  // Create the window slot in state first
  let newSlot: Awaited<ReturnType<typeof runtimeState.runtime.createWindowSlot>> | null = null;
  try {
    newSlot = (await runtimeState.runtime?.createWindowSlot?.(profileId, options)) ?? null;
  } catch (err) {
    log.error("createWindowForProfile: createWindowSlot threw", {
      profileId,
      err: (err as Error)?.message,
      stack: (err as Error)?.stack,
    });
  }
  const newWindowId = newSlot?.id ?? randomUUID();
  log.info("createWindowForProfile: invoking createWindow", { newWindowId, profileId, hasSlot: !!newSlot });
  try {
    createWindow(newWindowId, newSlot ?? { profileId }, options?.commander);
  } catch (err) {
    log.error("createWindowForProfile: createWindow threw", {
      newWindowId,
      err: (err as Error)?.message,
      stack: (err as Error)?.stack,
    });
    return { error: `Failed to create window: ${(err as Error)?.message ?? "unknown"}` };
  }
  return { windowId: newWindowId };
}

const dataDirTitleSuffix = () => (customDataDir ? ` (${path.basename(customDataDir)})` : "");

function peerWindowTitle(windowId: string): string {
  const backend = runtimeState.runtime?.getWindowBackend?.(windowId) as
    { kind?: string; hostLabel?: string } | undefined;
  const label = backend?.kind === "peer" && backend.hostLabel ? ` — ${backend.hostLabel}` : "";
  return APP_CONFIG.electron.title + label + dataDirTitleSuffix();
}

function syncTitleBarTheme(): void {
  if (process.platform === "darwin") return;
  const isDark = nativeTheme.shouldUseDarkColors;
  for (const win of windowRegistry.values()) {
    if (win.isDestroyed()) continue;
    win.setTitleBarOverlay({
      color: isDark ? APP_CONFIG.electron.backgroundColor : "#f6f7f9",
      symbolColor: isDark ? "#dcdce0" : "#18181b",
    });
  }
}

const distFileUrl = (file: string) => pathToFileURL(path.join(app.getAppPath(), "dist", file)).href;
const distIndexUrl = distFileUrl("index.html");
const distPopoutUrl = distFileUrl("popout.html");
const distJiraPopoutUrl = distFileUrl("jira-popout.html");

function isRendererOrigin(target: string): boolean {
  if (!target) return false;
  if (target.startsWith("file://")) {
    const bare = target.split("?")[0].split("#")[0];
    return bare === distIndexUrl || bare === distPopoutUrl || bare === distJiraPopoutUrl;
  }
  // A packaged app never loads from the dev server, so whatever listens there is not our renderer.
  if (!isDev) return false;
  try {
    const url = new URL(target);
    const allowed = new URL(rendererUrl);
    return url.origin === allowed.origin;
  } catch {
    return false;
  }
}

/**
 * Resolve safe window bounds from a persisted slot.
 * If the saved display is gone or the bounds are mostly off-screen, fall back
 * to default size centered on the primary display.
 */
function resolveSafeBounds(slot?: Partial<WindowSlot>): { x?: number; y?: number; width: number; height: number } {
  const defaultW = APP_CONFIG.electron.windowWidth;
  const defaultH = APP_CONFIG.electron.windowHeight;
  if (!slot?.bounds) return { width: defaultW, height: defaultH };

  const { x, y, width, height } = slot.bounds;
  const w = Math.max(width || defaultW, APP_CONFIG.electron.minWindowWidth);
  const h = Math.max(height || defaultH, APP_CONFIG.electron.minWindowHeight);

  // If displayId is set, try to find that display first; fall back to display at (x,y)
  const displays = screen.getAllDisplays();
  let targetDisplay = slot.displayId ? displays.find((d) => d.id === slot.displayId) : undefined;
  if (!targetDisplay) {
    // Find the display containing most of the window's area
    targetDisplay = screen.getDisplayMatching({ x, y, width: w, height: h });
  }
  if (!targetDisplay) {
    targetDisplay = screen.getPrimaryDisplay();
  }

  const { bounds: db, workArea: wa } = targetDisplay;
  // Check if at least 100px of the window is visible on the target display
  const visibleX = Math.max(x, db.x) < Math.min(x + w, db.x + db.width);
  const visibleY = Math.max(y, db.y) < Math.min(y + h, db.y + db.height);
  if (visibleX && visibleY) {
    // Clamp so the title bar stays reachable
    const clampedX = Math.max(wa.x, Math.min(x, wa.x + wa.width - 100));
    const clampedY = Math.max(wa.y, Math.min(y, wa.y + wa.height - 40));
    return { x: clampedX, y: clampedY, width: Math.min(w, wa.width), height: Math.min(h, wa.height) };
  }

  // Saved display gone or window off-screen — center on the target display's work area
  const cx = wa.x + Math.max(0, Math.floor((wa.width - w) / 2));
  const cy = wa.y + Math.max(0, Math.floor((wa.height - h) / 2));
  return { x: cx, y: cy, width: Math.min(w, wa.width), height: Math.min(h, wa.height) };
}

// --- On-demand renderer CPU profiler (Ctrl+Shift+F12) -----------------------
// Renderer-side analog of the main-thread freeze-watchdog. When the desktop
// renderer pegs a core in a JS loop (e.g. a reactive oscillation), DevTools may
// be unavailable — it's not auto-opened in the packaged build. This records a
// V8 CPU profile through webContents.debugger (no --remote-debugging-port
// needed) and writes a .cpuprofile to the logs dir for offline analysis. The
// V8 sampling profiler captures a saturated-but-still-yielding main thread; a
// truly wedged (never-yielding) renderer can't service the protocol, which is
// itself a useful signal. In dev, DevTools is already attached, so attach()
// throws — the log line then points the user at the Performance tab instead.
let rendererProfileInFlight = false;
async function captureRendererCpuProfile(win: BrowserWindow, durationMs = 6000): Promise<CpuProfileCaptureResult> {
  if (rendererProfileInFlight) {
    return { ok: false, error: "A CPU profile capture is already in progress." };
  }
  rendererProfileInFlight = true;
  const dbg = win.webContents.debugger;
  let attachedHere = false;
  try {
    if (!dbg.isAttached()) {
      dbg.attach("1.3");
      attachedHere = true;
    }
    await dbg.sendCommand("Profiler.enable");
    await dbg.sendCommand("Profiler.setSamplingInterval", { interval: 200 });
    await dbg.sendCommand("Profiler.start");
    log.info("renderer CPU profile: recording", { durationMs });
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    const { profile } = (await dbg.sendCommand("Profiler.stop")) as { profile: unknown };
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outPath = path.join(getLogDir(), `renderer-cpu-${stamp}.cpuprofile`);
    await writeFile(outPath, JSON.stringify(profile), "utf8");
    log.info("renderer CPU profile written", { path: outPath });
    return { ok: true, path: outPath, durationMs };
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    log.warn("renderer CPU profile failed (in dev, close DevTools / use its Performance tab instead)", {
      err: message,
    });
    return {
      ok: false,
      error: `Profile capture failed: ${message}. In dev, close DevTools (or use its own Performance tab) first.`,
    };
  } finally {
    try {
      if (attachedHere && dbg.isAttached()) dbg.detach();
    } catch {
      /* ignore */
    }
    rendererProfileInFlight = false;
  }
}

// Shared performance-metrics sampler. A single cached instance so concurrent
// requests from multiple windows share one `app.getAppMetrics()` reading and
// therefore a consistent CPU interval (see performance-metrics.ts).
const performanceSampler = createPerformanceSampler({
  getAppMetrics: () => app.getAppMetrics(),
  getSystemMemoryInfo: () => process.getSystemMemoryInfo(),
  now: () => Date.now(),
});

function createWindow(windowId?: string, slot?: Partial<WindowSlot>, commander = false): void {
  const id = windowId || randomUUID();
  const windowIconPath =
    process.platform === "win32"
      ? path.join(app.getAppPath(), "assets", "icon.ico")
      : path.join(app.getAppPath(), "assets", "icon.png");

  const safeBounds = resolveSafeBounds(slot);
  log.info("createWindow: starting", {
    windowId: id,
    profileId: slot?.profileId,
    bounds: safeBounds,
    existingWindowCount: windowRegistry.size,
  });
  const win = new BrowserWindow({
    width: safeBounds.width,
    height: safeBounds.height,
    x: safeBounds.x,
    y: safeBounds.y,
    minWidth: APP_CONFIG.electron.minWindowWidth,
    minHeight: APP_CONFIG.electron.minWindowHeight,
    title: isPeerWindowId(id) ? peerWindowTitle(id) : APP_CONFIG.electron.title,
    icon: windowIconPath,
    backgroundColor: APP_CONFIG.electron.backgroundColor,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: {
      color: APP_CONFIG.electron.backgroundColor,
      symbolColor: "#dcdce0",
      height: 32,
    },
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist-electron", "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      backgroundThrottling: false,
      spellcheck: false,
      additionalArguments: [
        ...(webglDisabled ? ["--strideterm-disable-webgl"] : []),
        `--strideterm-window-id=${id}`,
        ...(commander ? ["--strideterm-commander"] : []),
      ],
    },
  });

  if (slot?.isMaximized) {
    win.maximize();
  }

  // Register in window registry. Capture webContents.id at construction time
  // so the `closed` handler can clean up the reverse-map entry even after
  // the BrowserWindow's webContents has been destroyed (accessing
  // `win.webContents.id` after destruction throws "Object has been destroyed").
  const webContentsId = win.webContents.id;
  windowRegistry.set(id, win);
  webContentsToWindowId.set(webContentsId, id);
  windowFocusedAt.set(id, Date.now());
  log.info("createWindow: BrowserWindow constructed", {
    windowId: id,
    webContentsId,
    registrySize: windowRegistry.size,
  });

  // Persist bounds debounced: Electron streams move/resize events during a
  // drag, and each immediate persist costs a full state write. The pending
  // update is flushed in the "close" handler so the final position survives.
  win.on("move", () => schedulePersistWindowSlot(id, win));
  win.on("resize", () => schedulePersistWindowSlot(id, win));

  win.on("focus", () => {
    windowFocusedAt.set(id, Date.now());
    // The runtime keeps its own copy: the phone's profile picker puts the profile of the most
    // recently focused window first.
    runtimeState.runtime?.noteWindowFocused?.(id);
    win.flashFrame(false);
  });

  // The renderer can't work out on its own that nobody is watching it: with
  // backgroundThrottling disabled (above, for the xterm WebGL renderer)
  // Electron pins document.visibilityState to "visible" forever and never
  // fires visibilitychange. So push the transitions from here instead — this
  // drives the `html.app-hidden` animation freeze in base.css.
  //
  // Covers minimize and win.hide() only. A window merely *covered* by other
  // windows can't be detected: Chromium tracks native occlusion internally but
  // exposes no API for it — BrowserWindow.isOccluded() was reverted five days
  // after landing (electron/electron#41311) and is absent from Electron 43.
  const sendVisibility = (hidden: boolean) => {
    if (win.isDestroyed()) return;
    win.webContents.send("window:visibility", { hidden });
  };
  win.on("minimize", () => sendVisibility(true));
  win.on("hide", () => sendVisibility(true));
  win.on("restore", () => sendVisibility(false));
  win.on("show", () => sendVisibility(false));

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log.error("createWindow: did-fail-load", {
      windowId: id,
      errorCode,
      errorDescription,
      url: validatedUrl,
    });
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    log.error("createWindow: render-process-gone", { windowId: id, ...details });
  });

  win.on("unresponsive", () => log.warn("createWindow: window unresponsive", { windowId: id }));
  win.on("ready-to-show", () => log.debug("createWindow: ready-to-show", { windowId: id }));

  // Intercept close to prompt "Really close?" when closing the LAST main
  // window AND there are workspaces or running task agents that would be
  // lost on app shutdown. Closing a non-last window is always safe (other
  // windows + the shared runtime stay alive), so we let those through.
  win.on("close", (event) => {
    if (mainState.preparingUpdateInstall) {
      event.preventDefault();
      return;
    }
    // A debounced bounds update may still be pending — persist it while the
    // window is alive so the final position isn't lost. Harmless when the
    // close ends up cancelled below.
    flushPersistWindowSlot(id, win);
    // Global flag short-circuits after the user has approved the flow.
    if (mainState.closeFlowConfirmed) {
      closingWindows.add(id);
      return;
    }
    // Mark this window as in-progress for the cascading-close detection.
    closingWindows.add(id);
    // How many main windows remain that haven't been asked to close yet?
    // (windowRegistry only holds main windows — diff popouts are tracked
    // separately and aren't counted here.)
    let othersOpen = 0;
    for (const [wid, w] of windowRegistry) {
      if (wid === id) continue;
      if (closingWindows.has(wid)) continue;
      if (w.isDestroyed()) continue;
      othersOpen++;
    }
    if (othersOpen > 0) {
      // Not the last → closing is harmless, allow through.
      return;
    }
    if (process.platform === "darwin") {
      // macOS keeps the app alive after the last window closes (see the
      // window-all-closed handler below), so the runtime + work persist.
      // The confirmation belongs on Cmd+Q (before-quit), not here.
      return;
    }
    // Last window on Windows/Linux. Need confirmation if there's risky
    // state; confirmCloseFlow resolves immediately when there isn't. Roll
    // back our closingWindows mark so a cancel + retry path starts fresh.
    event.preventDefault();
    closingWindows.delete(id);
    void confirmCloseFlow().then((confirmed) => {
      if (!confirmed) return;
      if (win.isDestroyed()) return;
      win.close();
    });
  });

  win.on("closed", () => {
    const remaining = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
    log.info("createWindow: window closed", {
      windowId: id,
      remainingBrowserWindows: remaining,
      registrySizeBefore: windowRegistry.size,
    });
    windowRegistry.delete(id);
    closeJiraIssuePopoutsOf(id);
    closeNotePopoutsOf(id);
    closeUsageHistoryWindowOf(id);
    webContentsToWindowId.delete(webContentsId);
    windowFocusedAt.delete(id);
    windowAttentionCount.delete(id);
    reportedInboxes.delete(id);
    peerWindowAttention.delete(id);
    bootPeerWindowIds.delete(id);
    closingWindows.delete(id);
    const pending = pendingCloseConfirmations.get(id);
    if (pending) {
      pendingCloseConfirmations.delete(id);
      pending(false);
    }
    // Remove slot from persistent state — but not for windows the app's own quit is closing: their
    // slots are what the next start restores, and the store stays writable after runtime.stop().
    if (!mainState.shutdownCleanupPromise && runtimeState.runtimeInteractive && runtimeState.runtime) {
      const removal: Promise<void> = isPeerWindowId(id)
        ? runtimeState.runtime.removePeerWindowSlot?.(id)
        : runtimeState.runtime.removeWindowSlot?.(id);
      removal?.catch((err: unknown) =>
        log.warn("removing the window slot failed", { windowId: id, err: (err as Error)?.message }),
      );
    }
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isRendererOrigin(url)) {
      log.warn("blocked main-window navigation away from renderer origin", { url: url.slice(0, 200) });
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { action: "deny" };
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const safeUrl = parsed.toString();
      void import("electron").then(({ shell }) => shell.openExternal(safeUrl));
    } else {
      log.warn("blocked openExternal for non-http(s) protocol", { protocol: parsed.protocol });
    }
    return { action: "deny" };
  });

  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- legacy preload key still honoured by Electron
    delete (webPreferences as any).preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;

    const src = params.src || "";
    if (!/^https?:\/\//i.test(src) && src !== "about:blank") {
      log.warn("blocked webview attach with non-http(s) src", { src: src.slice(0, 200) });
      event.preventDefault();
    }
  });

  win.webContents.once("dom-ready", () => {
    if (isSmokeTest) {
      log.info("createWindow: dom-ready, keeping smoke window hidden", { windowId: id });
    } else {
      log.info("createWindow: dom-ready, showing window", { windowId: id });
      win.show();
    }
  });

  if (process.platform === "darwin") {
    bindCommanderMediaKey(
      win,
      globalShortcut,
      () => systemPreferences.isTrustedAccessibilityClient(false),
      (message) => log.warn("Commander media shortcut unavailable", { message }),
    );
  }

  let nativeInputTimer: ReturnType<typeof setTimeout> | undefined;
  let nativeInputAt = 0;
  const noteNativeInput = (): void => {
    if (!win.isFocused() || !win.isVisible() || desktopScreenLocked || desktopSuspended) return;
    if (!runtimeState.runtime?.hasNativeDesktopActivityRecipients?.()) return;
    nativeInputAt = Date.now();
    if (nativeInputTimer) return;
    // Give the click or shortcut time to settle on its new workspace or tab.
    const lockGeneration = desktopActivityLockGeneration;
    nativeInputTimer = setTimeout(() => {
      nativeInputTimer = undefined;
      if (win.isDestroyed() || lockGeneration !== desktopActivityLockGeneration) return;
      runtimeState.runtime?.recordNativeDesktopInput?.(id, nativeInputAt);
    }, 150);
    nativeInputTimer.unref?.();
  };
  win.once("closed", () => {
    if (nativeInputTimer) clearTimeout(nativeInputTimer);
  });
  win.webContents.on("before-mouse-event", (_event, input) => {
    if (input.type === "mouseDown") noteNativeInput();
  });

  // Intercept Ctrl+1-9 / Ctrl+Shift+N before Chromium/xterm can eat them
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (!["Control", "Shift", "Alt", "Meta"].includes(input.key)) noteNativeInput();

    // Ctrl+1-9 — switch workspace in this window. A window attached to another desktop switches through its own
    // renderer: the workspaces of this machine are not what it shows.
    if (input.control && !input.alt && !input.shift && !isPeerWindowId(id)) {
      const digit =
        input.code?.match(/^Digit([1-9])$/)?.[1] || (input.key >= "1" && input.key <= "9" ? input.key : null);
      if (digit) {
        event.preventDefault();
        const appState = runtimeState.runtime?.getPayload?.()?.appState as
          | {
              windowSlots?: Array<{ id: string; profileId: string }>;
              workspaces?: Array<{ id: string; profileId?: string }>;
            }
          | undefined;
        const slot = (appState?.windowSlots || []).find((s) => s.id === id);
        const profileId = slot?.profileId || "default";
        const workspaces = (appState?.workspaces || []).filter((w) => (w.profileId || "default") === profileId);
        const workspace = workspaces[parseInt(digit, 10) - 1];
        if (workspace) {
          runtimeState.runtime.activateWorkspaceInWindow(workspace.id, id).catch((err: unknown) =>
            log.warn("Ctrl+digit activateWorkspaceInWindow failed", {
              windowId: id,
              workspaceId: workspace.id,
              err: (err as Error)?.message,
            }),
          );
        }
        return;
      }
    }

    // Ctrl+Shift+N — open new window
    if (input.control && input.shift && (input.key === "N" || input.key === "n")) {
      event.preventDefault();
      win.webContents.send("shortcut:new-window");
      return;
    }

    // Ctrl+Shift+F12 — capture a renderer CPU profile to the logs dir. Diagnostic
    // escape hatch for a pegged/looping renderer when DevTools isn't available.
    if (input.control && input.shift && input.code === "F12") {
      event.preventDefault();
      void captureRendererCpuProfile(win);
      return;
    }
  });

  updateNativeAttention(runtimeState.runtime?.getPayload?.() as Record<string, unknown> | undefined);

  if (isSmokeTest) {
    const hardExit = setTimeout(() => {
      process.stderr.write("Smoke failed: renderer did not finish loading.\n");
      app.exit(1);
    }, APP_CONFIG.electron.smokeHardExitMs);
    win.webContents.once("did-finish-load", () => {
      clearTimeout(hardExit);
      process.stdout.write(`${SMOKE_READY_MARKER}\n`);
      setTimeout(() => app.exit(0), APP_CONFIG.electron.smokeReadyExitMs);
    });
  }

  const distIndexPath = path.join(app.getAppPath(), "dist", "index.html");

  if (isDev && !forceDist) {
    let fellBackToDist = false;
    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || fellBackToDist || validatedUrl !== rendererUrl) {
        return;
      }

      fellBackToDist = true;
      console.warn(`Renderer URL failed (${errorCode}: ${errorDescription}). Falling back to dist build.`);
      log.warn("createWindow: dev renderer failed, falling back to dist", {
        windowId: id,
        errorCode,
        errorDescription,
      });
      win.loadFile(distIndexPath);
    });

    log.debug("createWindow: loadURL (dev)", { windowId: id, url: rendererUrl });
    win.loadURL(rendererUrl);
    win.webContents.openDevTools({ mode: "detach" });
    return;
  }

  log.debug("createWindow: loadFile (prod/dist)", { windowId: id, file: distIndexPath });
  win.loadFile(distIndexPath);
}

function persistWindowSlot(windowId: string, win: BrowserWindow): void {
  if (!runtimeState.runtimeInteractive || !runtimeState.runtime || win.isDestroyed()) return;
  if (win.isMinimized() || win.isMaximized()) return;
  const b = win.getBounds();
  const [wx, wy] = win.getPosition();
  const display = screen.getDisplayNearestPoint({ x: wx, y: wy });
  const displayId = display?.id;
  const update: Promise<void> | undefined = isPeerWindowId(windowId)
    ? runtimeState.runtime.updatePeerWindowSlotBounds?.(windowId, b, displayId)
    : runtimeState.runtime.updateWindowSlotBounds?.(windowId, b, displayId);
  update?.catch((err: unknown) =>
    log.debug("updating the window bounds failed", { windowId, err: (err as Error)?.message }),
  );
}

const windowSlotPersistTimers = new Map<string, NodeJS.Timeout>();
const WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS = 300;

function schedulePersistWindowSlot(windowId: string, win: BrowserWindow): void {
  clearTimeout(windowSlotPersistTimers.get(windowId));
  const timer = setTimeout(() => {
    windowSlotPersistTimers.delete(windowId);
    persistWindowSlot(windowId, win);
  }, WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS);
  windowSlotPersistTimers.set(windowId, timer);
}

function flushPersistWindowSlot(windowId: string, win: BrowserWindow): void {
  const timer = windowSlotPersistTimers.get(windowId);
  if (!timer) return;
  clearTimeout(timer);
  windowSlotPersistTimers.delete(windowId);
  persistWindowSlot(windowId, win);
}

function emitToWindow(windowId: string, channel: string, payload: unknown): void {
  const win = windowRegistry.get(windowId);
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(channel, payload);
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (err?.code === "EPIPE" || err?.message?.includes("EPIPE")) return;
    throw error;
  }
}

function emitToRenderer(channel: string, payload: unknown): void {
  if (channel === "state:updated") broadcastToJiraIssuePopouts(channel, payload);
  if (channel === "state:updated" || channel === PEER_HOST_NOTE_CHANGED_CHANNEL)
    broadcastToNotePopouts(channel, payload);
  if (channel === "state:updated" && mainState.usageHistoryWindow && !mainState.usageHistoryWindow.win.isDestroyed()) {
    try {
      mainState.usageHistoryWindow.win.webContents.send(channel, payload);
    } catch (error: unknown) {
      const err = error as { code?: string; message?: string };
      if (err?.code !== "EPIPE" && !err?.message?.includes("EPIPE")) throw error;
    }
  }
  const peerEvent = isEventAllowedInPeerWindow(channel);
  for (const [windowId, win] of windowRegistry) {
    if (win.isDestroyed()) continue;
    // This machine's state, terminals and notifications are not what a window attached to another desktop shows.
    if (!peerEvent && isPeerWindowId(windowId)) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (error: unknown) {
      const err = error as { code?: string; message?: string };
      if (err?.code === "EPIPE" || err?.message?.includes("EPIPE")) continue;
      throw error;
    }
  }
}

// Expose for IPC handler access
function getWindowIdByWebContentsId(webContentsId: number): string | undefined {
  return webContentsToWindowId.get(webContentsId);
}

async function restartRemoteServer(): Promise<void> {
  runtimeState.remoteServerRestart = runtimeState.remoteServerRestart
    .catch(() => {})
    .then(async () => {
      await runtimeState.remoteServer?.close?.();
      runtimeState.remoteServer = await startRemoteServer({
        runtime: runtimeState.runtime,
        staticRoot: path.join(app.getAppPath(), "dist"),
      });
    });

  await runtimeState.remoteServerRestart;
}

async function startServices(): Promise<void> {
  runtimeState.runtimeInteractive = false;
  runtimeState.runtime = await createRuntime({
    userDataPath,
    builtinPluginsDir: path.join(resourcesDir, "plugins"),
    deferInitialRefresh: true,
    dependencies: {
      safeStorage,
      onSystemResume: (listener) => {
        powerMonitor.on("resume", listener);
        return () => powerMonitor.removeListener("resume", listener);
      },
      enableAgentSshMcp: true,
      enableInternalMcp: true,
      distribution: appDistribution,
      getUiPackageDescriptor: () => loadUiPackageDescriptor(path.join(app.getAppPath(), "dist")),
      /**
       * The managed relay's internal origin.
       *
       * Wired here rather than inside the runtime because this is the only place that knows where
       * the built web client lives, and because `runtime.ts` importing `remote-server.ts` would be
       * an import cycle. A build that does not wire this has no relay at all, whatever the setting
       * says — which is what makes "no relay" the default rather than something to remember.
       *
       * This is a SECOND server instance, loopback-only, with no master token and no reported URL.
       * It does not touch the user's LAN/tunnel listener, which `restartRemoteServer` above keeps
       * owning on its own terms.
       */
      startRelayOrigin: async (loopbackOrigin) =>
        startRemoteServer({
          runtime: runtimeState.runtime,
          staticRoot: path.join(app.getAppPath(), "dist"),
          loopbackOrigin,
        }),
      // Telegram `📸 Screenshot` uses this to grab a PNG of the live
      // BrowserWindow. Only the renderer view is captured (not surrounding
      // OS chrome / other windows) which is exactly what the user asked
      // for. Returns Buffer; the runtime hands it off to TelegramManager
      // which uploads via sendPhoto.
      captureMainWindowPng: async (windowId?: string): Promise<Buffer> => {
        let win: BrowserWindow | null = null;
        if (windowId && !isPeerWindowId(windowId)) {
          win = windowRegistry.get(windowId) ?? null;
        }
        if (!win || win.isDestroyed()) {
          win = getPrimaryWindow({ localOnly: true });
        }
        if (!win || win.isDestroyed()) {
          throw new Error("No available window for screenshot.");
        }
        const image = await win.webContents.capturePage();
        return image.toPNG();
      },
      ensureWindowForProfile,
    },
  });

  unregisterBootstrapIpcHandlers();
  runtimeState.disposeIpc = registerIpc(runtimeState.runtime, emitToRenderer, {
    includeStateGet: true,
    getWindowIdByWebContentsId,
    emitToWindow,
    reportWindowInbox(windowId, inbox) {
      if (getWindowProfileId(windowId) !== inbox.profileId) return;
      const previous = reportedInboxes.get(windowId);
      if (previous?.profileId === inbox.profileId && previous.count === inbox.count) return;
      // Other windows showing this profile share its inbox. The most recent
      // change wins until their storage synchronization catches up.
      reportedInboxes.delete(windowId);
      reportedInboxes.set(windowId, inbox);
      updateNativeAttention(runtimeState.runtime?.getPayload?.() as Record<string, unknown> | undefined);
    },
    openJiraIssuePopout: openJiraIssuePopoutWindow,
    getJiraIssuePopoutInit: (webContentsId) => jiraIssuePopoutsByWebContentsId.get(webContentsId)?.target ?? null,
    peerWindows: peerWindowsAdapter,
  });
  markIpcRegistered();
  runtimeState.unsubscribeRemoteConfig = runtimeState.runtime.on("remote:config-changed", async () => {
    await restartRemoteServer().catch((error: Error) => {
      console.warn(`Remote access server restart failed: ${error.message}`);
    });
  });
  const unsubscribePeerHosting = runtimeState.runtime.on("peers:hosting-changed", () => {
    void restartPeerServer().catch((error: Error) => {
      log.warn("peer listener restart failed", { err: error.message });
    });
  });
  const unsubscribePeerRemoval = runtimeState.runtime.on("peers:device-removed", (payload: { deviceId?: string }) => {
    if (payload?.deviceId) runtimeState.peerServer?.revokePeerDevice?.(payload.deviceId);
  });
  const unsubscribePeerHostRemoved = runtimeState.runtime.on(
    "peers:host-removed",
    (payload: { windowIds?: string[] }) => {
      void closePeerWindowsOfRemovedHost(Array.isArray(payload?.windowIds) ? payload.windowIds : []);
    },
  );
  // A host's label is part of its windows' titles.
  const unsubscribePeerLabels = runtimeState.runtime.on("peers:updated", () => {
    updateNativeAttention(runtimeState.runtime.getPayload?.());
  });
  const unsubscribePeerAttention = runtimeState.runtime.on("peers:attention", onPeerHostAttention);
  runtimeState.unsubscribePeerEvents = () => {
    unsubscribePeerAttention();
    unsubscribePeerHosting();
    unsubscribePeerRemoval();
    unsubscribePeerHostRemoved();
    unsubscribePeerLabels();
  };
  runtimeState.unsubscribeStateUpdated = runtimeState.runtime.on(
    "state:updated",
    (payload: Record<string, unknown>) => {
      applyNativeTheme(payload);
      updateNativeAttention(payload);
      syncTitleBarTheme();
    },
  );
  applyNativeTheme(runtimeState.runtime.getPayload?.());
  nativeTheme.on("updated", () => syncTitleBarTheme());
  await restartRemoteServer();
  await restartPeerServer().catch((error: Error) => {
    log.warn("peer listener start failed", { err: error.message });
  });
  const desiredWorkspaceId =
    runtimeState.desiredWorkspaceId ||
    (runtimeState.bootstrapPayload?.appState as AppState | undefined)?.activeWorkspaceId ||
    "";
  const runtimeWorkspaceId =
    (runtimeState.runtime.getPayload?.()?.appState as AppState | undefined)?.activeWorkspaceId || "";
  if (desiredWorkspaceId && desiredWorkspaceId !== runtimeWorkspaceId) {
    await runtimeState.runtime.activateWorkspace(desiredWorkspaceId).catch(() => {});
  }
  if (runtimeState.desiredSessionId) {
    await runtimeState.runtime.activateSession(runtimeState.desiredSessionId).catch(() => {});
  }
  runtimeState.runtimeInteractive = true;
  emitToRenderer("state:updated", runtimeState.runtime.getPayload());
}

// The main-*.ts modules. Each factory only defines; nothing starts until main.ts calls it.
const {
  SHUTDOWN_TIMEOUT_MS,
  closingWindows,
  pendingCloseConfirmations,
  confirmCloseFlow,
  runShutdownCleanupOnce,
  armQuitBackstop,
  finishShutdownOnce,
  isPeerWindowId,
  handleIpc,
} = createMainShutdown({
  log,
  runtimeState,
  windowRegistry,
  webContentsToWindowId,
  bootPeerWindowIds,
  getPrimaryWindow,
});
const {
  diffPopoutPayloads,
  filePopoutPayloads,
  jiraIssuePopoutsByWebContentsId,
  notePopoutsByWebContentsId,
  createDiffPopoutWindow,
  createFilePopoutWindow,
  closeJiraIssuePopoutsOf,
  broadcastToJiraIssuePopouts,
  openJiraIssuePopoutWindow,
  closeNotePopoutsOf,
  broadcastToNotePopouts,
  openNotePopoutWindow,
  closeUsageHistoryWindowOf,
  openUsageHistoryWindow,
} = createMainPopoutWindows({ log, webContentsToWindowId, webglDisabled, isDev, rendererUrl, isRendererOrigin });
const { restartPeerServer, peerWindowsAdapter, closePeerWindowsOfRemovedHost } = createMainPeerServer({
  log,
  runtimeState,
  windowRegistry,
  createWindow,
  createWindowForProfile,
  isPeerWindowId,
  reportedInboxes,
  peerWindowAttention,
  updateNativeAttention: (payload) => updateNativeAttention(payload),
  setPeerWindowAttention: (windowId, count) => setPeerWindowAttention(windowId, count),
});
const { onPeerHostAttention, setPeerWindowAttention, updateNativeAttention } = createMainNativeAttention({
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
});
const { registerBootstrapIpcHandlers, unregisterBootstrapIpcHandlers } = createMainBootstrapIpc({
  runtimeState,
  webContentsToWindowId,
  bootPeerWindowIds,
  packageVersion,
  appDistribution,
  userDataPath,
  emitToRenderer,
  handleIpc,
  ipcRegistered,
});

if (mcpMode) {
  runReviewBridgeMcpServer(mcpMode)
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
} else if (sshMcpMode) {
  runSshMcpStdioServer()
    .then(() => app.quit())
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
      app.quit();
    });
} else if (internalMcpMode) {
  runInternalMcpStdioServer()
    .then(() => app.quit())
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
      process.exitCode = 1;
      app.quit();
    });
} else if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Off-main-thread freeze detector — see freeze-watchdog.ts. Not started in
  // mcp mode (short-lived headless process, no UI to freeze).
  mainState.stopFreezeWatchdog = startFreezeWatchdog();

  registerBootstrapIpcHandlers();
  registerAppUpdateIpc({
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
  });

  // IPC: renderer requests its own windowId
  handleIpc("window:get-id", (event) => {
    return webContentsToWindowId.get(event.sender.id) ?? "";
  });

  handleIpc("window:focus-current", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  });

  // IPC: renderer creates a new window for a given profileId. A profile may
  // be open in any number of windows — no exclusivity. Optional
  // cloneFromWindowId makes the new window start with the caller window's
  // workspace/session/grid ("Duplicate current window").
  handleIpc(
    "window:create",
    async (event, profileId: string, options?: { cloneFromWindowId?: string; commander?: boolean }) => {
      log.info("window:create IPC received", { profileId, registrySize: windowRegistry.size });
      if (!profileId || typeof profileId !== "string") {
        log.warn("window:create: rejected, profileId required");
        return { error: "profileId required" };
      }
      const cloneFromWindowId =
        options && typeof options.cloneFromWindowId === "string" ? options.cloneFromWindowId : undefined;
      return createWindowForProfile(profileId, { cloneFromWindowId, commander: options?.commander === true });
    },
  );

  // IPC: renderer closes its own window
  handleIpc("window:close", (event) => {
    const windowId = webContentsToWindowId.get(event.sender.id);
    if (windowId) {
      const win = windowRegistry.get(windowId);
      win?.close();
    }
  });

  // IPC: renderer responds to a confirm-close-request shown via ConfirmDialog.
  // Resolves the pending promise so the close handler can decide whether to
  // re-trigger win.close() with the closeConfirmed flag set.
  handleIpc("window:confirm-close-response", (event, confirmed: boolean) => {
    const windowId = webContentsToWindowId.get(event.sender.id);
    if (!windowId) return;
    const resolver = pendingCloseConfirmations.get(windowId);
    if (!resolver) return;
    pendingCloseConfirmations.delete(windowId);
    resolver(!!confirmed);
  });

  // IPC: Performance panel requests a process-metrics snapshot. The current
  // renderer is identified by the caller's OS process id so the panel can
  // highlight "this window" among sibling Tab processes. The sampler caches a
  // single reading briefly so multiple windows polling at once don't corrupt
  // each other's CPU interval.
  handleIpc("perf:get-snapshot", (event) => {
    const rendererPid = event.sender.getOSProcessId() ?? null;
    return performanceSampler.sample(rendererPid);
  });

  // IPC: Performance panel's "Capture CPU profile" button. Always derives the
  // BrowserWindow from event.sender so it profiles the calling window (not
  // whichever window happens to be focused), reusing the same mechanism as
  // Ctrl+Shift+F12. Returns the written path or a structured error.
  handleIpc("perf:capture-cpu-profile", async (event): Promise<CpuProfileCaptureResult> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
      return { ok: false, error: "No window available to profile." };
    }
    return captureRendererCpuProfile(win);
  });

  // IPC: reveal a captured profile in the OS file manager. Cross-platform via
  // shell.showItemInFolder (Explorer / Finder / default Linux file manager).
  // Hardened: only a .cpuprofile that lives inside our own logs dir may be
  // revealed, so a compromised renderer can't open an arbitrary filesystem
  // location in the user's file manager.
  handleIpc("perf:reveal-cpu-profile", (_event, filePath: unknown): RevealResult => {
    if (typeof filePath !== "string" || !filePath) {
      return { ok: false, error: "No profile path provided." };
    }
    const resolved = path.resolve(filePath);
    const logDir = path.resolve(getLogDir());
    const withinLogDir = resolved === logDir || resolved.startsWith(logDir + path.sep);
    if (!withinLogDir || !resolved.toLowerCase().endsWith(".cpuprofile")) {
      log.warn("perf:reveal-cpu-profile rejected path outside logs dir", { resolved });
      return { ok: false, error: "Refused to reveal a path outside the logs directory." };
    }
    if (!existsSync(resolved)) {
      return { ok: false, error: "Profile file no longer exists." };
    }
    shell.showItemInFolder(resolved);
    return { ok: true };
  });

  // IPC: renderer requests a new "diff popout" window. The payload is a
  // self-contained MonacoDiffPanel.payload plus a title — we cache it
  // keyed by the new window's webContents.id so the popout (which loads
  // the same renderer bundle) can pull it via diff:popout:get-init.
  handleIpc("diff:popout:open", (event, payload: DiffPopoutPayload) => {
    if (!payload || typeof payload !== "object") {
      return { error: "payload required" };
    }
    try {
      const win = createDiffPopoutWindow(payload);
      return { ok: true, webContentsId: win.webContents.id };
    } catch (err) {
      log.error("diff:popout:open failed", { err: (err as Error)?.message });
      return { error: (err as Error)?.message || "Failed to open diff popout" };
    }
  });

  // IPC: the popout renderer asks for its initial payload. Returns the
  // entry we stashed at create time (or null after the window has been
  // closed and reopened from a stale handle).
  handleIpc("diff:popout:get-init", (event) => {
    return diffPopoutPayloads.get(event.sender.id) ?? null;
  });

  handleIpc("file:popout:open", (_event, raw: unknown) => {
    const payload = parseFilePopoutPayload(raw);
    if (typeof payload === "string") return { error: payload };
    try {
      createFilePopoutWindow(payload);
      return { ok: true };
    } catch (err) {
      log.error("file:popout:open failed", { err: (err as Error)?.message });
      return { error: (err as Error)?.message || "Failed to open file popout" };
    }
  });

  handleIpc("notes:popout:open", (event, raw: unknown) => {
    const target = notePopoutTargetSchema.parse(raw);
    const openerWindowId = webContentsToWindowId.get(event.sender.id);
    if (!openerWindowId || isPeerWindowId(openerWindowId))
      throw new Error("Note pop-out is only available in the desktop app.");
    return openNotePopoutWindow(target, openerWindowId);
  });

  handleIpc("agent-usage:history:open", (event) => {
    const openerWindowId = webContentsToWindowId.get(event.sender.id);
    if (!openerWindowId || isPeerWindowId(openerWindowId))
      throw new Error("Usage history is only available in the desktop app.");
    return openUsageHistoryWindow(openerWindowId);
  });

  handleIpc("notes:popout:get-init", (event) => notePopoutsByWebContentsId.get(event.sender.id)?.target ?? null);

  handleIpc("file:popout:get-init", (event) => filePopoutPayloads.get(event.sender.id) ?? null);

  app.on("second-instance", (_event, argv) => {
    // Launching the exe while the app is already running means "give me
    // another window", not just "focus what's there". With a single profile
    // there is nothing to choose — open a new window of it directly; with
    // several, surface the profile picker (the same NewWindowModal as
    // Ctrl/Cmd+Shift+N) in the primary window.
    log.info("second-instance fired", {
      argv: argv.slice(0, 10),
      registrySize: windowRegistry.size,
      runtimeInteractive: runtimeState.runtimeInteractive,
    });
    const primary = getPrimaryWindow();
    if (!primary || primary.isDestroyed()) {
      log.warn("second-instance: no primary window to focus");
      return;
    }
    if (primary.isMinimized()) primary.restore();
    primary.show();
    primary.focus();
    if (!runtimeState.runtimeInteractive) {
      // Still booting — focusing the primary window is all we can offer.
      return;
    }
    const appState = runtimeState.runtime?.getPayload?.()?.appState as { profiles?: Array<{ id: string }> } | undefined;
    const profiles = appState?.profiles || [];
    if (profiles.length === 1) {
      void createWindowForProfile(profiles[0].id);
    } else if (profiles.length > 1) {
      primary.webContents.send("shortcut:new-window");
    }
  });

  app.whenReady().then(async () => {
    powerMonitor.on("lock-screen", () => {
      desktopScreenLocked = true;
      syncNativeDesktopActivityLock();
    });
    powerMonitor.on("unlock-screen", () => {
      desktopScreenLocked = false;
      syncNativeDesktopActivityLock();
    });
    powerMonitor.on("suspend", () => {
      desktopSuspended = true;
      syncNativeDesktopActivityLock();
    });
    powerMonitor.on("resume", () => {
      desktopSuspended = false;
      syncNativeDesktopActivityLock();
    });
    // Inherit PATH from the user's login shell on macOS/Linux so child
    // processes (Claude/Codex/Gemini/Copilot/OpenCode detection, Docker, git,
    // btm, etc.) see the same binaries the user has in Terminal. Without
    // this, GUI launches from Finder/Dock get a degraded PATH that misses
    // brew, mise, nvm, pnpm, ~/.local/bin, etc. — every "is X installed"
    // probe then returns false even when the binary is right there.
    await inheritShellPath({ cacheFile: path.join(userDataPath, "shell-path.json") });
    runtimeState.runtimeReady = startServices();
    void runtimeState.runtimeReady.catch((error: unknown) => {
      markIpcFailed(error);
      log.error("Startup services failed", {
        error: (error as Error)?.message || String(error),
        stack: (error as Error)?.stack,
      });
    });

    const menuTemplate = applicationMenu(process.platform === "darwin", (action) => {
      const focused = BrowserWindow.getFocusedWindow();
      // Never send a file operation from a popout to a different workspace behind it.
      if (focused && !webContentsToWindowId.has(focused.webContents.id) && action !== "new-window") return;
      const target = focused && webContentsToWindowId.has(focused.webContents.id) ? focused : getPrimaryWindow();
      if (action === "new-window") target?.webContents.send("shortcut:new-window");
      else target?.webContents.send("shortcut:menu", action);
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));

    // Restore windows from windowSlots persisted in state
    const statePath = path.join(userDataPath, "strideterm-state.json");
    let slotsToRestore: Array<{
      id: string;
      profileId: string;
      bounds?: { x: number; y: number; width: number; height: number };
      isMaximized?: boolean;
    }> = [];
    // Windows attached to another desktop come from the normalized state, which drops those whose host is gone.
    let peerSlotsToRestore: PeerWindowSlot[] = [];
    try {
      const raw = await readFile(statePath, "utf8");
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (Array.isArray(parsed.windowSlots) && parsed.windowSlots.length > 0) {
          slotsToRestore = parsed.windowSlots as typeof slotsToRestore;
        }
        if (Array.isArray(parsed.peerWindows) && parsed.peerWindows.length > 0) {
          peerSlotsToRestore = (normalizeState(parsed) as StoredAppState).peerWindows ?? [];
        }
      }
    } catch {
      // Fall back to creating a single default window
    }

    log.info("startup: restoring windows from state", {
      count: slotsToRestore.length,
      slotIds: slotsToRestore.map((s) => s.id),
      peerSlotIds: peerSlotsToRestore.map((s) => s.id),
    });
    for (const slot of peerSlotsToRestore) bootPeerWindowIds.add(slot.id);
    if (slotsToRestore.length > 0) {
      for (const slot of slotsToRestore) {
        createWindow(slot.id, slot);
      }
    } else if (peerSlotsToRestore.length === 0) {
      // No slots in raw state — the backend's normalizeState will create a
      // migration slot with this exact id, so the boot window and its slot
      // agree (slot cleanup on close, "Duplicate current window", per-window
      // bookkeeping all key on windowId === slot.id).
      createWindow(MIGRATION_WINDOW_SLOT_ID);
    }
    for (const slot of peerSlotsToRestore) {
      createWindow(slot.id, slot);
    }
    if (peerSlotsToRestore.length > 0) {
      // The runtime has the last word on which of them are real.
      void runtimeState.runtimeReady
        .then(() => {
          for (const slot of peerSlotsToRestore) {
            if (runtimeState.runtime?.isPeerWindow?.(slot.id) === true) continue;
            log.warn("closing a restored window the runtime does not know as attached", { windowId: slot.id });
            const win = windowRegistry.get(slot.id);
            if (win && !win.isDestroyed()) win.close();
          }
        })
        .catch(() => undefined);
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        // Same reasoning as boot: with every window closed the slots were
        // removed too, so normalizeState recreates the migration slot.
        createWindow(MIGRATION_WINDOW_SLOT_ID);
      }
    });
  });
}

app.on("window-all-closed", () => {
  const live = Array.from(windowRegistry.values()).filter((w) => !w.isDestroyed());
  log.info("window-all-closed fired", {
    platform: process.platform,
    registrySize: windowRegistry.size,
    liveWindows: live.length,
  });
  // Safety net: if our registry still holds live BrowserWindows, do NOT quit.
  // This guards against Electron firing window-all-closed when a hidden/destroyed
  // window vanishes from getAllWindows() while a visible sibling is still up.
  if (live.length > 0) {
    log.warn("window-all-closed: registry still has live windows, suppressing quit", {
      liveIds: live.map((w) => [...windowRegistry.entries()].find(([, v]) => v === w)?.[0]),
    });
    return;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("will-quit", (event) => {
  log.info("will-quit fired", { defaultPrevented: event.defaultPrevented });
});

app.on("quit", (_event, exitCode) => {
  log.info("quit fired", { exitCode });
});

app.on("before-quit", (event) => {
  if (mainState.preparingUpdateInstall) {
    event.preventDefault();
    return;
  }
  // Cmd+Q / menubar Quit / OS shutdown all funnel through before-quit. If
  // the user hasn't approved the close flow yet, gate cleanup behind the
  // ConfirmDialog so a "Keep open" reply doesn't leave the app with a
  // torn-down runtime while a window is still up.
  if (!mainState.closeFlowConfirmed) {
    event.preventDefault();
    void confirmCloseFlow().then((confirmed) => {
      if (!confirmed) return;
      // closeFlowConfirmed is now true; re-entering will fall through to
      // cleanup + natural shutdown.
      app.quit();
    });
    return;
  }
  // Confirmed (or no risky state). Hold the quit until cleanup has finished —
  // without preventDefault Electron exits while the cleanup (runtime.stop,
  // the in-flight state persist it flushes, shutdownLogger) is still running.
  // That truncation is how quit-time persists were getting cut between
  // tmp-write and rename (full-content orphan .tmp + stale state file).
  // Time-capped so a hung cleanup can't make the app unquittable.
  if (!shutdownCleanupComplete) {
    event.preventDefault();
    void Promise.race([finishShutdownOnce(), new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS))])
      .catch((error: unknown) => log.error("Shutdown cleanup failed", { error }))
      .finally(() => {
        shutdownCleanupComplete = true;
        armQuitBackstop();
        app.quit();
      });
  }
});
