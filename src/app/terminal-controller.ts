import { attachKittyImages } from "./kitty-images.js";
import type { TerminalReplayClaim } from "../../electron/shared/ipc-bridge.js";
import { ImageAddon } from "@xterm/addon-image";
import type { TerminalSize } from "../../electron/shared/ipc-bridge.js";
import { Terminal } from "@xterm/xterm";
import type { ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon } from "@xterm/addon-search";
import type { Ref } from "vue";
import type { APP_CONFIG } from "../../config/app-config.js";
import type { StatePayload, WorkspaceState } from "../../electron/shared/types/state.js";
import { detectPaths, parseLineFragment } from "./path-detector.js";
import { userFacingMessage } from "../lib/error-message.js";
import { trackLastCommandOutput } from "./last-command-output.js";
import { buildTerminalTextSnapshot } from "./terminal-text-snapshot.js";
import { isLightAppTheme } from "./app-theme.js";
import { terminalVtExtensions } from "./terminal-options.js";
import { LIGHT_TERMINAL_THEME, terminalMinimumContrastRatio } from "./terminal-light-theme.js";
import { openPathInWorkspaceFilesTab, type OpenFilePosition } from "./open-in-files-tab.js";
import { isWebClient } from "../lib/client-kind.js";
import { canUploadToTerminal, pastedImageName, uploadFilesToTerminal } from "../lib/terminal-attachment-upload.js";
import type { Transport } from "../transport.js";
import { isTerminalReply } from "../../electron/shared/terminal-input.js";
import { PROGRAM_MODES_OFF } from "../../electron/shared/terminal-modes.js";
import { DEFAULT_TERMINAL_FONT_SIZE, readTerminalFontSize, writeTerminalFontSize } from "../lib/terminal-font-size.js";
import type { TerminalTextSnapshot, TerminalTextSnapshotOptions } from "./terminal-text-snapshot.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TerminalView {
  lastCommand?: ReturnType<typeof trackLastCommandOutput>;
  kitty?: ReturnType<typeof attachKittyImages>;
  mount: HTMLDivElement;
  term: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  lastSizeKey: string | null;
  resizeFrame: number | null;
  resizeObserver: ResizeObserver | null;
  opened: boolean;
  /**
   * True while a `WebglAddon` instance is live on this terminal. Flipped
   * back to false when xterm fires `onContextLoss` (and the addon disposes
   * itself), which lets the re-attach path know it needs to create a new
   * addon instance — without this, a workspace switch on macOS that loses
   * the GL context leaves the terminal silently stuck on the DOM
   * fallback (or worse, a black canvas) until the session is restarted.
   */
  webglAttached: boolean;
  /** Live `WebglAddon` instance, or null on the DOM fallback. */
  webglAddon: WebglAddon | null;
  webglAttachPending: boolean;
  /**
   * Failure budget for this view's GL renderer: GPU context losses plus
   * recovery attempts that failed to activate. Drives the bounded re-arm
   * schedule and is reset by a long healthy stretch on WebGL.
   */
  webglContextLosses: number;
  webglRetryTimer: number | null;
  /** Invalidates delayed fits when the pane detaches or attaches again. */
  deferredFitGeneration: number;
  /** Pending grace-period timer that releases the GL context of a pane that
   *  was detached from the DOM. Cleared when the pane comes back. */
  webglIdleDisposeTimer: number | null;
  /** Disposer for the (always-registered, gated) diagnostics onRender hook. */
  diagRenderDisposer: { dispose(): void } | null;
  /**
   * Releases the touch-gesture resources that outlive a single event: the
   * long-press timer and the window-level listeners that swallow the
   * synthetic click / contextmenu a consumed long press leaves behind.
   * Called on detach as well as on dispose — a parked pane must not keep a
   * pending timer or a global capture listener alive.
   */
  releaseTouchGesture: () => void;
}

/**
 * Renderer-local terminal diagnostics. Never crosses IPC or the remote
 * WebSocket and never enters Pinia server state — the Performance panel holds
 * the history itself. Delta fields (`data*`, `render*`, `resize*`,
 * `fullRefreshes`, `webgl*Failures`/`Losses`/`Fallbacks`) accumulate since the
 * previous snapshot and reset on read; instantaneous fields (`liveViews`,
 * `webglRenderers`, `domRenderers`, `parkedViews`) reflect the current view set.
 */
export interface TerminalDiagnosticsSnapshot {
  enabled: boolean;
  sampledAt: number;
  /** ms since the counters were last reset (enable or previous snapshot). */
  intervalMs: number | null;
  dataChunks: number;
  dataBytes: number;
  renderEvents: number;
  renderedRows: number;
  resizeCallbacks: number;
  resizeChanges: number;
  fullRefreshes: number;
  webglAttachFailures: number;
  webglContextLosses: number;
  webglFallbacks: number;
  liveViews: number;
  /**
   * Renderer split across the *attached* views only. A parked (detached) view
   * has no renderer worth reporting — it paints nothing and holds no GL
   * context — so counting it as a DOM fallback would make the fallback look
   * epidemic while the app is behaving exactly as intended.
   */
  webglRenderers: number;
  domRenderers: number;
  /** Live views not currently in the DOM: alive, not painting, no GL context. */
  parkedViews: number;
  topSessions: Array<{ sessionId: string; dataChunks: number; dataBytes: number; renderEvents: number }>;
}

type LogLevel = "info" | "warn" | "error" | "debug";

const IS_MAC = typeof navigator !== "undefined" && navigator.userAgent.toLowerCase().includes("mac");
const OSC52_MAX_ENCODED_CHARS = 4 * 1024 * 1024;
const WEBGL_CONTEXT_LOSS_RETRY_MS = 1_000;
const WEBGL_CONTEXT_LOSS_RETRIES = 1;
/**
 * Cooldown between the slow re-arm attempts that follow the fast retries.
 * Long enough that a systemic failure (GPU reset, driver crash) doesn't turn
 * into a busy loop, short enough that a visible pane heals within a minute.
 */
const WEBGL_CONTEXT_LOSS_REARM_MS = 60_000;
/** Losses after which a still-visible pane stops re-arming on its own. */
const WEBGL_CONTEXT_LOSS_MAX_ATTEMPTS = 5;
/**
 * A context that ran this long before dying counts as healthy: the loss was
 * an isolated incident, so the next one starts from a fresh retry budget
 * instead of inheriting hours-old failures.
 */
const WEBGL_HEALTHY_UPTIME_MS = 5 * 60_000;
/**
 * Grace period before a detached pane's GL context is released, so rapid
 * pane/workspace switching doesn't thrash dispose → attach.
 */
const WEBGL_IDLE_DISPOSE_MS = 2_000;
const FOCUS_IN_REPORT = "\x1b[I";
const FOCUS_OUT_REPORT = "\x1b[O";

function decodeOsc52Clipboard(data: string): string | null {
  const separator = data.indexOf(";");
  if (separator < 0) return null;
  const encoded = data.slice(separator + 1);
  if (encoded === "?" || encoded.length > OSC52_MAX_ENCODED_CHARS) return null;
  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

interface TerminalControllerApi {
  resizeTerminal: (sessionId: string, size: TerminalSize) => void;
  writeTerminal: (sessionId: string, data: string, replyToSeq?: number) => void;
  /** A click synthesised from a tap: `arrival` (motion) first, then `click`, sequenced by the backend. */
  clickTerminal?: (sessionId: string, click: string, arrival: string) => void;
  getTerminalReplay?: (sessionId: string) => Promise<{ data: string }>;
  /** Optional — desktop only. Path link clicks are no-ops in remote mode. */
  openTerminalPath?: (request: {
    path: string;
    workspaceCwd?: string;
    line?: number;
    column?: number;
    /** Bypass the configured opener and hand the path straight to the OS. */
    forceSystem?: boolean;
  }) => Promise<{
    ok: boolean;
    absPath?: string;
    error?: string;
    internal?: boolean;
    line?: number;
    column?: number;
  }>;
  /** Optional — desktop only. Resolves an image-in-clipboard paste to a file path. */
  pasteClipboardImageForTerminal?: () => Promise<
    { ok: true; path: string; source?: string } | { ok: false; reason?: string }
  >;
  /** Optional — desktop only. The SSH tab (Built-in or not) a session belongs to, null for any other terminal. */
  getSshPasteTarget?: (sessionId: string) => { workspaceId: string; panelId: string } | null;
  /** Optional — desktop only. Uploads a saved screenshot to the SSH host; rejects with `code: "unsupported-host"` without SFTP. */
  sshFilePasteImage?: (payload: { workspaceId: string; panelId: string; localPath: string }) => Promise<{
    path: string;
  }>;
  isRemote?: boolean;
  hasNativeShell?: boolean;
  startupFlags?: {
    disableWebgl?: boolean;
    windowId?: string;
  };
  logRenderer?: (level: LogLevel, message: string, meta?: Record<string, unknown>) => void;
  updateSettings?: (settings: Record<string, unknown>) => void;
  /** Fired when the user presses Ctrl/Cmd+F while a terminal is focused — the
   * renderer is expected to surface the per-pane search overlay. */
  onSearchRequested?: (sessionId: string) => void;
}

/**
 * Recover the cwd of the workspace that owns a given session. Session IDs
 * are formatted `<workspaceId>:<panelId>`, so we split on the first colon
 * and look up the workspace in the current state. Returns the cwd or an
 * empty string when unknown — the backend `terminal:open-path` handler
 * falls back to process.cwd() in that case, which is right for paths the
 * user pastes into a terminal that's not bound to a worktree.
 */
function resolveWorkspaceCwdForSession(sessionId: string, payload: StatePayload | null | undefined): string {
  if (!sessionId || !payload) return "";
  const colonIdx = sessionId.indexOf(":");
  const workspaceId = colonIdx >= 0 ? sessionId.slice(0, colonIdx) : sessionId;
  const workspaces = (payload.appState?.workspaces || []) as WorkspaceState[];
  const ws = workspaces.find((w) => w.id === workspaceId);
  return ws?.cwd || "";
}

/**
 * Read one *logical* line out of the terminal buffer — i.e. a row plus every
 * soft-wrap continuation row that belongs with it — as an array of row
 * strings, along with the 1-based buffer line number the group starts at.
 *
 * xterm hands link providers one buffer row at a time. A path long enough to
 * soft-wrap therefore arrived as two unrelated fragments, and the tail row
 * (`epo/acf-mobile-bff/…`, the remains of `…acfspa-mono-repo/acf-mobile-bff/…`)
 * got read as a bogus relative path that failed to open. Re-joining the group
 * before running the detector is what makes the whole path one match.
 *
 * Rows are kept separate rather than pre-joined so `offsetToBufferPos` can map
 * a match offset back to a buffer cell. Only the final row is right-trimmed:
 * continuation rows are full by construction, and trimming them would shift
 * every subsequent offset.
 */
const MAX_WRAPPED_LINE_CHARS = 2048;

interface LogicalLine {
  rows: string[];
  /** 1-based buffer line number of `rows[0]`. */
  startLine: number;
}

function readLogicalLine(term: Terminal, bufferLineNumber: number): LogicalLine | null {
  const buffer = term.buffer.active;
  if (!buffer.getLine(bufferLineNumber - 1)) return null;

  // Walk back to the row that started the wrap group.
  let startIdx = bufferLineNumber - 1;
  let budget = MAX_WRAPPED_LINE_CHARS;
  while (budget > 0 && buffer.getLine(startIdx)?.isWrapped && buffer.getLine(startIdx - 1)) {
    startIdx--;
    budget -= term.cols;
  }

  const rows: string[] = [];
  budget = MAX_WRAPPED_LINE_CHARS;
  for (let idx = startIdx; ; idx++) {
    const line = buffer.getLine(idx);
    if (!line) break;
    const wrapsToNext = !!buffer.getLine(idx + 1)?.isWrapped;
    rows.push(line.translateToString(!wrapsToNext));
    budget -= term.cols;
    if (!wrapsToNext || budget <= 0) break;
  }
  return rows.length ? { rows, startLine: startIdx + 1 } : null;
}

/**
 * Map a character offset within `rows.join("")` back to a 1-based buffer
 * position. Offsets past the end clamp to the last known cell so a range can
 * never point outside the group.
 */
function offsetToBufferPos(line: LogicalLine, offset: number): { x: number; y: number } {
  let remaining = offset;
  for (let i = 0; i < line.rows.length; i++) {
    if (remaining < line.rows[i].length) return { x: remaining + 1, y: line.startLine + i };
    remaining -= line.rows[i].length;
  }
  const last = line.rows.length - 1;
  return { x: Math.max(1, line.rows[last].length), y: line.startLine + last };
}

/**
 * Drive the in-app FileManager pane to a path resolved from a terminal
 * link. Used by the path-link `activate` handler when the user has chosen
 * the "internal" external-path-opener mode.
 *
 * Requires the active workspace to expose a Files tab (a panel with
 * `command: "__files__"`). If no Files tab exists, surfaces a hint toast and
 * bails — the user can then either open a Files tab or switch the opener mode
 * in Settings.
 *
 * The Files pane is rooted at the workspace cwd, so it can't display a path
 * outside it. Agents routinely print paths that live elsewhere (a scratch file
 * in /tmp, something on the desktop, a sibling checkout); rather than
 * dead-ending those, `retryViaSystem` hands them back to the backend with
 * `forceSystem` so the OS opener takes over.
 *
 * Imports are deferred so this module doesn't pull the renderer stores into
 * its own load graph (terminal-controller is loaded eagerly; the stores
 * shouldn't be).
 */
async function openInInternalViewer(
  absPath: string,
  retryViaSystem: () => Promise<void>,
  position?: OpenFilePosition,
): Promise<void> {
  const [appMod, notifMod] = await Promise.all([import("../stores/app.js"), import("../stores/notifications.js")]);
  const appStore = appMod.useAppStore();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const profileId = ((appStore as any).activeProfile?.id as string) || "default";
  const ws = appStore.activeWorkspace;
  const result = ws ? await openPathInWorkspaceFilesTab(ws, absPath, position) : "no-workspace";
  if (result === "no-workspace") {
    notifMod
      .useNotificationStore()
      .showError("Open in Files failed", "No active workspace to open the file in.", { profileId });
  } else if (result === "no-files-tab") {
    notifMod
      .useNotificationStore()
      .showError(
        "Open in Files failed",
        "Add a Files tab to this workspace or choose another action in Settings → Terminal → File links.",
        { profileId },
      );
  } else if (result === "outside") {
    await retryViaSystem();
  }
}

type AppConfig = typeof APP_CONFIG;

// ---------------------------------------------------------------------------

/** The palette tints the terminal through --surface-term; the theme's own value is the fallback. */
function paletteTerminalBackground(fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--surface-term").trim() || fallback;
}

function resolveTerminalTheme(appConfig: AppConfig): ITheme {
  if (isLightAppTheme()) {
    const background = paletteTerminalBackground(LIGHT_TERMINAL_THEME.background!);
    return { ...LIGHT_TERMINAL_THEME, background, cursorAccent: background };
  }
  return {
    background: paletteTerminalBackground("#141416"),
    foreground: appConfig?.ui?.terminalForegroundColor || "#d8e4f5",
    cursor: "#ffa424",
    selectionBackground: "rgba(255,255,255,0.15)",
  };
}

// xterm processes writes in order, sometimes synchronously. A linked queue
// lets us discard a parsed or trimmed frame without shifting the backlog.
type LiveFrame = { length: number; seq?: number; next?: LiveFrame };
class LiveFrames {
  first?: LiveFrame;
  private last?: LiveFrame;

  push(length: number, seq?: number) {
    const frame = { length, seq };
    if (this.last) this.last.next = frame;
    else this.first = frame;
    this.last = frame;
  }

  advance = () => {
    this.first = this.first?.next;
    if (!this.first) this.last = undefined;
  };
}

export function createTerminalController({
  views,
  buffers,
  outputSessions = new Set<string>(),
  getActiveSessionId,
  getOverlay,
  getPayload,
  api,
  appConfig,
  openTerminalLink,
  getWindowsPtyOptions,
  shortcutTabDirection,
  downloadTextFile,
  safeFilenamePart,
  onOverscrollRefresh,
  onTextSelectionRequested,
  onUserInput,
}: {
  views: Ref<Map<string, TerminalView>>;
  buffers: Ref<Map<string, string>>;
  outputSessions?: Set<string>;
  getActiveSessionId: () => string | null;
  getOverlay: () => unknown;
  getPayload: () => StatePayload | null | undefined;
  api: TerminalControllerApi;
  appConfig: AppConfig;
  openTerminalLink: (event: { preventDefault?: () => void } | null | undefined, uri: string) => void;
  getWindowsPtyOptions: (payload: StatePayload | null | undefined) => { backend: string; buildNumber: number } | null;
  shortcutTabDirection: (event: KeyboardEvent) => number;
  downloadTextFile: (filename: string, content: string) => void;
  safeFilenamePart: (value: unknown, fallback?: string) => string;
  /** Called when the user does a long swipe past the bottom of the terminal
   * scroll buffer — i.e. they tried to scroll further toward newer content
   * but there's nothing more. Acts as a manual pull-up-to-refresh gesture
   * on mobile remote clients. Optional — desktop and tests don't wire it. */
  onOverscrollRefresh?: () => void;
  /** Called when the user long-presses a terminal with one finger — the
   * renderer is expected to open the "Select text" panel for that session.
   * The gesture is consumed: it does not scroll, focus, refresh, or reach the
   * PTY. Optional — when it isn't wired the long-press timer is never armed,
   * so desktop and tests keep exactly the touch behaviour they had. */
  onTextSelectionRequested?: (sessionId: string) => void;
  /** Called with every write that originates from the user typing into this
   * terminal (xterm's onData). Deliberately NOT called for the synthetic
   * writes this controller makes on the user's behalf (scroll-to-arrow-key
   * translation, word-jump shortcuts), which are navigation rather than
   * input. Optional — tests don't wire it. */
  onUserInput?: (_sessionId: string, _data: string) => void;
}) {
  // An unopened pane may buffer live bytes after its replay. Keep the boundary
  // so only historical queries are muted, even when both arrive before open.
  type Replay = { length: number; onParsed?: () => void };
  const pendingReplays = new Map<string, Replay>();
  const parsingReplay = new WeakMap<Terminal, Replay>();
  // The parser may lag several frames behind delivery. Keep the sequence at
  // the head of xterm's write queue, not the most recently received one.
  const parsingFrames = new WeakMap<Terminal, LiveFrames>();
  const bufferedFrames = new Map<string, LiveFrames>();
  // ---------------------------------------------------------------------------
  // Font size: per-transport zoom (Ctrl+wheel, Ctrl+0, pinch, Settings)
  // ---------------------------------------------------------------------------

  // A phone or browser has an on-screen keyboard and touch; a desktop window attached to another computer does not.
  const touchClient = isWebClient(api);

  function readFontSize(): number {
    const s = getPayload()?.appState?.settings as Record<string, unknown> | undefined;
    return readTerminalFontSize(s, api.isRemote) ?? DEFAULT_TERMINAL_FONT_SIZE;
  }

  function setTerminalFontSize(view: TerminalView, size: number): void {
    const clamped = Math.min(32, Math.max(8, Math.round(size)));
    if ((view.term.options.fontSize ?? 13) === clamped) return;
    view.term.options.fontSize = clamped;
    const sid = view.mount.dataset.sessionId;
    if (sid) scheduleSessionResize(sid, { force: true });
  }

  function syncFontSize(size: number): void {
    for (const view of views.value.values()) {
      setTerminalFontSize(view, size);
    }
  }

  let applyFontSizeTimer: ReturnType<typeof setTimeout> | null = null;
  function applyFontSize(size: number): void {
    const clamped = Math.min(32, Math.max(8, Math.round(size)));
    syncFontSize(clamped);
    if (applyFontSizeTimer !== null) clearTimeout(applyFontSizeTimer);
    applyFontSizeTimer = setTimeout(() => {
      applyFontSizeTimer = null;
      writeTerminalFontSize(clamped, api.isRemote, (settings) => api.updateSettings?.(settings)).catch(
        (err: unknown) => {
          api.logRenderer?.("warn", "[terminal] could not save the font size", { error: (err as Error)?.message });
        },
      );
    }, 200);
  }

  // ---------------------------------------------------------------------------

  const sessionsWithRendererData = new Set<string>();
  // Per-session `throughSeq` from the most recent remote replay. A live
  // terminal:data frame whose seq <= this is a defensive duplicate (already
  // covered by the replay snapshot) and is dropped. Only ever set on the remote
  // transport; on Electron no replay arrives so the guard never engages.
  const throughSeqBySession = new Map<string, number>();
  // Remote delta replay: the history each terminal holds and the last sequence of it that was written
  // with nothing missing. Set by a replay, advanced by consecutive live frames, dropped as soon as the
  // content may differ from the server's history; without an entry the next replay is a full one.
  const haveBySession = new Map<string, TerminalReplayClaim>();

  // Reports xterm emits while a tap is being turned into a click are collected
  // here instead of sent (see captureReports).
  let capturedReports: string[] | null = null;

  // --- Focus reports from a remote client ------------------------------------
  // A remote client's terminal counts as focused the way a terminal emulator's
  // pane does: it is this client's active terminal, on a visible page, in a
  // focused window — not whether xterm's hidden textarea (never focused here)
  // holds the caret. The backend combines this with every other viewer's.
  const remoteFocusSent = new Map<string, boolean>();

  function remoteFocusedSessionId(): string | null {
    if (document.visibilityState !== "visible" || !document.hasFocus()) return null;
    return getActiveSessionId();
  }

  /** `always`: the app just asked (it turned focus reports on) — answer even if unchanged. */
  function reportRemoteFocus(sessionId: string, always: boolean): void {
    if (!views.value.get(sessionId)?.term.modes?.sendFocusMode) return;
    const focused = remoteFocusedSessionId() === sessionId;
    if (!always && remoteFocusSent.get(sessionId) === focused) return;
    remoteFocusSent.set(sessionId, focused);
    api.writeTerminal(sessionId, focused ? FOCUS_IN_REPORT : FOCUS_OUT_REPORT);
  }

  /** Re-evaluate after the active terminal, page visibility or window focus changed. */
  function syncRemoteFocus(): void {
    if (!api.isRemote) return;
    for (const sessionId of views.value.keys()) reportRemoteFocus(sessionId, false);
  }

  // --- Performance diagnostics (gated; off unless the Performance panel is
  // open) --------------------------------------------------------------------
  // When disabled the only hot-path cost is a single boolean check with zero
  // allocation. Counters are interval deltas: getDiagnosticsSnapshot() returns
  // the accumulated values and resets them so the next interval starts clean.
  let diagnosticsEnabled = false;
  interface SessionCounter {
    dataChunks: number;
    dataBytes: number;
    renderEvents: number;
  }
  const diag = {
    intervalStart: 0,
    dataChunks: 0,
    dataBytes: 0,
    renderEvents: 0,
    renderedRows: 0,
    resizeCallbacks: 0,
    resizeChanges: 0,
    fullRefreshes: 0,
    webglAttachFailures: 0,
    webglContextLosses: 0,
    webglFallbacks: 0,
    perSession: new Map<string, SessionCounter>(),
  };

  function resetDiagnosticsInterval(now: number): void {
    diag.intervalStart = now;
    diag.dataChunks = 0;
    diag.dataBytes = 0;
    diag.renderEvents = 0;
    diag.renderedRows = 0;
    diag.resizeCallbacks = 0;
    diag.resizeChanges = 0;
    diag.fullRefreshes = 0;
    diag.webglAttachFailures = 0;
    diag.webglContextLosses = 0;
    diag.webglFallbacks = 0;
    diag.perSession.clear();
  }

  /** Get-or-create the per-session counter. Only ever called behind the
   *  `diagnosticsEnabled` gate, so the small object alloc happens at most once
   *  per active session per interval — never per data chunk. */
  function sessionCounter(sessionId: string): SessionCounter {
    let c = diag.perSession.get(sessionId);
    if (!c) {
      c = { dataChunks: 0, dataBytes: 0, renderEvents: 0 };
      diag.perSession.set(sessionId, c);
    }
    return c;
  }

  function setDiagnosticsEnabled(enabled: boolean): void {
    if (enabled === diagnosticsEnabled) return;
    diagnosticsEnabled = enabled;
    // Fresh baseline on enable so the first snapshot doesn't report a delta
    // accumulated against a stale interval start.
    if (enabled) resetDiagnosticsInterval(Date.now());
  }

  function getDiagnosticsSnapshot(): TerminalDiagnosticsSnapshot {
    const now = Date.now();
    let liveViews = 0;
    let webglRenderers = 0;
    let domRenderers = 0;
    let parkedViews = 0;
    for (const view of views.value.values()) {
      liveViews++;
      if (!view.mount.isConnected) parkedViews++;
      else if (view.webglAttached) webglRenderers++;
      else domRenderers++;
    }
    const topSessions = [...diag.perSession.entries()]
      .map(([sessionId, c]) => ({
        sessionId,
        dataChunks: c.dataChunks,
        dataBytes: c.dataBytes,
        renderEvents: c.renderEvents,
      }))
      .sort((a, b) => b.dataBytes - a.dataBytes)
      .slice(0, 5);
    const snapshot: TerminalDiagnosticsSnapshot = {
      enabled: diagnosticsEnabled,
      sampledAt: now,
      intervalMs: diagnosticsEnabled ? now - diag.intervalStart : null,
      dataChunks: diag.dataChunks,
      dataBytes: diag.dataBytes,
      renderEvents: diag.renderEvents,
      renderedRows: diag.renderedRows,
      resizeCallbacks: diag.resizeCallbacks,
      resizeChanges: diag.resizeChanges,
      fullRefreshes: diag.fullRefreshes,
      webglAttachFailures: diag.webglAttachFailures,
      webglContextLosses: diag.webglContextLosses,
      webglFallbacks: diag.webglFallbacks,
      liveViews,
      webglRenderers,
      domRenderers,
      parkedViews,
      topSessions,
    };
    // Atomically hand back the deltas and start the next interval.
    if (diagnosticsEnabled) resetDiagnosticsInterval(now);
    return snapshot;
  }

  function focusActiveTerminal(): void {
    // The remote/mobile UI has a real composer input. Focusing xterm would
    // focus its hidden textarea and make Android/iOS raise the keyboard while
    // a workspace is merely opening or switching. On remote clients only a
    // direct tap in MobileInputBar's editor is allowed to summon it. A desktop window attached to another
    // computer has a physical keyboard and focuses like any desktop window.
    if (touchClient) return;
    if (getOverlay()) return;
    const activeSessionId = getActiveSessionId();
    if (!activeSessionId) return;
    window.requestAnimationFrame(() => {
      if (getOverlay() || getActiveSessionId() !== activeSessionId) return;
      // A newly selected pane mounts on Vue's next tick. Looking up the view
      // before the frame can miss its first attachment and lose focus entirely.
      views.value.get(activeSessionId)?.term.focus();
    });
  }

  function cancelWebglRetry(view: TerminalView): void {
    if (view.webglRetryTimer === null) return;
    window.clearTimeout(view.webglRetryTimer);
    view.webglRetryTimer = null;
  }

  /**
   * Bounded self-healing schedule for a view that just dropped to the DOM
   * renderer: one fast retry (transient hiccup), then slow re-arms, then stop
   * until the pane is reattached. Returns the delay it scheduled, or null when
   * the budget is spent or the view is gone/parked (a parked pane re-tries on
   * reattach anyway, so there is nothing to schedule).
   */
  function scheduleWebglRearm(view: TerminalView, sessionId: string, attempt: number): number | null {
    const retryDelayMs =
      attempt <= WEBGL_CONTEXT_LOSS_RETRIES
        ? WEBGL_CONTEXT_LOSS_RETRY_MS
        : attempt <= WEBGL_CONTEXT_LOSS_MAX_ATTEMPTS
          ? WEBGL_CONTEXT_LOSS_REARM_MS
          : null;
    if (retryDelayMs === null) return null;
    if (views.value.get(sessionId) !== view || !view.mount.isConnected) return null;
    cancelWebglRetry(view);
    view.webglRetryTimer = window.setTimeout(() => {
      view.webglRetryTimer = null;
      tryAttachWebglAddon(view, "context-loss-retry");
    }, retryDelayMs);
    return retryDelayMs;
  }

  function cancelWebglIdleDispose(view: TerminalView): void {
    if (view.webglIdleDisposeTimer === null) return;
    window.clearTimeout(view.webglIdleDisposeTimer);
    view.webglIdleDisposeTimer = null;
  }

  /**
   * Release the GL context of a pane that is no longer in the DOM.
   *
   * Chromium caps a renderer process at 16 live WebGL contexts and forcibly
   * loses the oldest one past that — and a forced loss drops that terminal
   * onto the (much more expensive) DOM renderer. Keeping a context alive for
   * every *live* terminal instead of every *visible* one kept the cap
   * permanently saturated, so the degradation accumulated over a day of use.
   *
   * A detached terminal paints nothing (xterm's render service pauses itself
   * via IntersectionObserver), so the context is pure waste while hidden.
   */
  function scheduleWebglIdleDispose(view: TerminalView): void {
    if (!view.webglAddon) return;
    cancelWebglIdleDispose(view);
    view.webglIdleDisposeTimer = window.setTimeout(() => {
      view.webglIdleDisposeTimer = null;
      // Re-attached during the grace period, or already released — nothing to do.
      if (view.mount.isConnected || !view.webglAddon) return;
      // Deliberately silent: this fires on every pane switch, and the state it
      // would report is already visible as `parkedViews` in the diagnostics
      // snapshot (which costs nothing while the Performance panel is closed).
      disposeWebglAddon(view, view.webglAddon);
    }, WEBGL_IDLE_DISPOSE_MS);
  }

  function disposeWebglAddon(view: TerminalView, addon: WebglAddon): void {
    if (view.webglAddon === addon) {
      view.webglAddon = null;
      view.webglAttached = false;
    }
    try {
      addon.dispose();
    } catch (err) {
      api.logRenderer?.("warn", "[webgl] addon dispose failed", {
        error: (err as Error)?.message || String(err),
      });
    }
  }

  function disposeTerminalView(sessionId: string): void {
    bufferedFrames.delete(sessionId);
    pendingReplays.delete(sessionId);
    haveBySession.delete(sessionId);
    if (api.isRemote) {
      window.dispatchEvent(new CustomEvent("strideterm:terminal-view-disposed", { detail: { sessionId } }));
    }
    const view = views.value.get(sessionId);
    if (!view) {
      buffers.value.delete(sessionId);
      sessionsWithRendererData.delete(sessionId);
      outputSessions.delete(sessionId);
      throughSeqBySession.delete(sessionId);
      return;
    }
    window.cancelAnimationFrame(view.resizeFrame || 0);
    view.resizeObserver?.disconnect();
    cancelWebglRetry(view);
    cancelWebglIdleDispose(view);
    view.releaseTouchGesture?.();
    view.diagRenderDisposer?.dispose();
    view.diagRenderDisposer = null;
    // Dispose the WebGL addon explicitly, before term.dispose(), so the GL
    // context/canvas tears down in a controlled order. Disposing it implicitly
    // via term.dispose() during rapid workspace deletion is what historically
    // tripped a native GPU-driver access violation on Windows.
    if (view.webglAddon) disposeWebglAddon(view, view.webglAddon);
    parsingReplay.delete(view.term);
    view.kitty?.dispose();
    view.lastCommand?.dispose();
    view.term.dispose();
    view.mount.remove();
    views.value.delete(sessionId);
    buffers.value.delete(sessionId);
    sessionsWithRendererData.delete(sessionId);
    outputSessions.delete(sessionId);
    throughSeqBySession.delete(sessionId);
    remoteFocusSent.delete(sessionId);
  }

  function pruneTerminalViews(validSessionIds: Set<string>): void {
    for (const sessionId of views.value.keys()) {
      if (!validSessionIds.has(sessionId)) disposeTerminalView(sessionId);
    }
  }

  function scheduleSessionResize(sessionId: string, { force = false } = {}): void {
    const view = views.value.get(sessionId);
    if (!view || !view.mount.isConnected) {
      return;
    }

    window.cancelAnimationFrame(view.resizeFrame || 0);
    view.resizeFrame = window.requestAnimationFrame(() => {
      if (!view.mount.isConnected) {
        return;
      }
      if (diagnosticsEnabled) diag.resizeCallbacks++;

      view.fitAddon.fit();
      const { cols, rows } = view.term;
      const size: TerminalSize = { cols, rows };
      // The xterm screen excludes padding and the scrollbar. Sixel uses CSS pixels.
      const screen = view.term.element?.querySelector<HTMLElement>(".xterm-screen");
      if (screen?.clientWidth && screen.clientHeight) {
        size.cell = { width: Math.round(screen.clientWidth / cols), height: Math.round(screen.clientHeight / rows) };
      }
      const nextSizeKey = `${cols}x${rows}:${size.cell?.width}x${size.cell?.height}`;
      if (!force && nextSizeKey === view.lastSizeKey) {
        return;
      }
      // Distinguish a real dimension change from a callback that only fired
      // because of a forced refresh at the same size.
      if (diagnosticsEnabled && nextSizeKey !== view.lastSizeKey) diag.resizeChanges++;

      // FitAddon already repaints when cols/rows change. A forced resize is
      // also used after attach and mobile viewport transitions where fit() can
      // be a no-op, so only that recovery path needs an explicit full redraw.
      if (force) {
        view.term.refresh(0, Math.max(0, view.term.rows - 1));
        if (diagnosticsEnabled) diag.fullRefreshes++;
      }
      view.lastSizeKey = nextSizeKey;
      api.logRenderer?.("debug", "[terminal] resize requested", {
        sessionId,
        cols: view.term.cols,
        rows: view.term.rows,
        force,
        remote: Boolean(api.isRemote),
        windowId: api.startupFlags?.windowId,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
      });
      api.resizeTerminal(sessionId, size);
    });
  }

  // Force xterm to re-measure its character cell size. On a terminal's first
  // open() the webfont ("JetBrainsMono NFM", declared font-display: swap in
  // base.css) may not have loaded yet, so xterm's CharSizeService measured the
  // *fallback* font's metrics and laid the buffer out on them — glyphs overlap
  // and rows misalign. Neither fit() nor refresh() re-measures the cell; only a
  // change to a font option does (which is exactly why a manual font-size tweak,
  // or a fresh open() on a tab switch, repaints correctly). Nudge fontSize off
  // by one and back to trigger the re-measure with the now-loaded font — both
  // writes land before the next render, so there's no visible size change.
  function forceCharRemeasure(view: TerminalView): void {
    const size = view.term.options.fontSize ?? 13;
    view.term.options.fontSize = size >= 32 ? size - 1 : size + 1;
    view.term.options.fontSize = size;
  }

  function loadTerminalFont(view: TerminalView): Promise<unknown> {
    const fontSize = Number(view.term.options.fontSize) || 13;
    const fontFamily = String(view.term.options.fontFamily || '"JetBrainsMono NFM"');
    try {
      return document.fonts?.load ? document.fonts.load(`${fontSize}px ${fontFamily}`) : Promise.resolve();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function scheduleDeferredTerminalFits(sessionId: string): void {
    const view = views.value.get(sessionId);
    if (!view) return;
    const generation = ++view.deferredFitGeneration;
    const isCurrentFit = () =>
      views.value.get(sessionId) === view && view.deferredFitGeneration === generation && view.mount.isConnected;

    window.setTimeout(() => {
      if (isCurrentFit()) scheduleSessionResize(sessionId, { force: true });
    }, 120);

    // Wait for the real terminal font to load, then re-measure + refit so the
    // buffer is laid out on the correct glyph geometry. We explicitly load the
    // font rather than await document.fonts.ready: `ready` can already be
    // resolved from page boot before open() has even triggered this font's
    // load, in which case the callback would run against the still-unloaded
    // fallback and the garble would persist. `.load()` resolves only once the
    // matching FontFace is actually available.
    const fontLoad = loadTerminalFont(view).catch(() => []);
    void fontLoad.then(() => {
      if (!isCurrentFit()) return;
      forceCharRemeasure(view);
      scheduleSessionResize(sessionId, { force: true });
    });
  }

  function scheduleActiveResize(options?: { force?: boolean }): void {
    const activeSessionId = getActiveSessionId();
    if (!activeSessionId) {
      return;
    }
    scheduleSessionResize(activeSessionId, options);
  }

  function scheduleAllVisibleResize(): void {
    for (const [sessionId, view] of views.value.entries()) {
      if (view.mount.isConnected) {
        scheduleSessionResize(sessionId, { force: true });
      }
    }
  }

  function ensureTerminal(sessionId: string): TerminalView {
    if (views.value.has(sessionId)) {
      return views.value.get(sessionId)!;
    }

    const mount = document.createElement("div");
    mount.className = "terminal-host";
    mount.dataset.sessionId = sessionId;
    mount.style.touchAction = "none";
    const windowsPty = getWindowsPtyOptions(getPayload());
    const term = new Terminal({
      vtExtensions: terminalVtExtensions,
      fontFamily:
        '"JetBrainsMono NFM", "CaskaydiaCove NFM", "MesloLGS NF", "FiraCode NFM", "Cascadia Mono NF", "Cascadia Code PL", "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace',
      fontSize: readFontSize(),
      scrollback: appConfig.session?.scrollback ?? 3000,
      scrollSensitivity: 1.15,
      fastScrollModifier: "shift",
      fastScrollSensitivity: 4,
      cursorBlink: false,
      allowTransparency: false,
      smoothScrollDuration: 0,
      macOptionClickForcesSelection: true,
      // SearchAddon (and its decoration manager) reads/writes APIs xterm.js
      // still marks as "proposed" in v6; the addon throws on findNext until
      // this flag is set. No actual proposed APIs are used in this file
      // directly — the flag is only here for the addon's benefit.
      allowProposedApi: true,
      ...(windowsPty ? { windowsPty } : {}),
      linkHandler: {
        activate: openTerminalLink,
        allowNonHttpProtocols: false,
      },
      theme: resolveTerminalTheme(appConfig),
      minimumContrastRatio: terminalMinimumContrastRatio(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52Clipboard(data);
      if (text === null) return true;
      const writeText = navigator.clipboard?.writeText;
      if (!writeText) return true;
      void writeText.call(navigator.clipboard, text).catch((err: unknown) => {
        api.logRenderer?.("warn", "[terminal-clipboard] OSC 52 write failed", {
          error: (err as Error)?.message || String(err),
        });
      });
      return true;
    });
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon(openTerminalLink);
    // Per-pane search. Each TerminalView owns one SearchAddon — the overlay
    // component (TerminalSearchOverlay.vue) drives findNext/findPrevious and
    // subscribes to onDidChangeResults for the match-count display. Decoration
    // colors pick up the xterm theme automatically; we don't override them.
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.loadAddon(searchAddon);
    // File-path link provider: scans each visible line for path-shaped text
    // (Unix /abs/path, Windows C:\..., relative ./..., compiler refs like
    // foo.ts:42:5) and surfaces them as clickable links. The detector lives
    // in path-detector.ts (see its tests for the full inclusion / exclusion
    // contract). Validation that the path actually resolves to a real file
    // happens in the backend `terminal:open-path` IPC, so a stale match
    // surfaces as a "File not found" toast instead of silently doing nothing.
    // Skipped on remote transports — the backend handler runs on the host
    // and would open files there, which is rarely what a remote user wants.
    if (!api.isRemote && typeof api.openTerminalPath === "function") {
      const openPath = api.openTerminalPath;
      // Shared error toast for both path-link providers below (file-path and
      // file:// URL) — each has a "backend responded but couldn't open it"
      // and a "the IPC call itself rejected" site, so 4 near-identical blocks
      // collapse to this one helper (mirrors reportImagePasteError's shape).
      // The title says where the failure came from — it can be read long after
      // the click — and the reason leads the body, because a long path in
      // front of it got the reason cut off in the notification panel.
      async function reportOpenPathError(path: string, message: string): Promise<void> {
        const [{ useNotificationStore }, { useAppStore }] = await Promise.all([
          import("../stores/notifications.js"),
          import("../stores/app.js"),
        ]);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const profileId = ((useAppStore() as any).activeProfile?.id as string) || "default";
        useNotificationStore().showError("Couldn't open a path from the terminal", `${message} — ${path}`, {
          profileId,
        });
      }
      // Second chance for a path the in-app Files pane refused. That pane is
      // rooted at the workspace, so a path outside it — /tmp, the desktop, a
      // sibling checkout — can never be shown there. `forceSystem` tells the
      // backend to skip the configured opener and use the OS one instead.
      async function openViaSystem(absPath: string): Promise<void> {
        try {
          const result = await openPath({ path: absPath, forceSystem: true });
          if (!result?.ok) await reportOpenPathError(absPath, result?.error || "unknown error");
        } catch (err) {
          await reportOpenPathError(absPath, userFacingMessage(err, "Unknown error"));
        }
      }
      term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const logical = readLogicalLine(term, bufferLineNumber);
          const text = logical ? logical.rows.join("") : "";
          if (!logical || !text) {
            callback(undefined);
            return;
          }
          const matches = detectPaths(text);
          if (matches.length === 0) {
            callback(undefined);
            return;
          }
          const workspaceCwd = resolveWorkspaceCwdForSession(sessionId, getPayload());
          const links = matches.map((m) => ({
            range: {
              start: offsetToBufferPos(logical, m.start),
              // `end` is inclusive, so it addresses the match's last character.
              end: offsetToBufferPos(logical, m.start + m.length - 1),
            },
            text: text.substring(m.start, m.start + m.length),
            activate: () => {
              void openPath({ path: m.path, line: m.line, column: m.column, workspaceCwd })
                .then(async (result) => {
                  if (!result?.ok) {
                    void reportOpenPathError(result?.absPath || m.path, result?.error || "unknown error");
                    return;
                  }
                  // Internal-mode response: backend resolved + validated the
                  // path but didn't open anything. Drive the in-app
                  // FileManager pane from here. Falls back to a toast hint if
                  // the workspace doesn't expose a Files tab yet.
                  if (result.internal === true && result.absPath) {
                    const absPath = result.absPath;
                    const position = m.line
                      ? { line: m.line, column: m.column, ...(m.lineAnchor ? { endLine: m.endLine ?? m.line } : {}) }
                      : undefined;
                    await openInInternalViewer(absPath, () => openViaSystem(absPath), position);
                  }
                })
                .catch((err: unknown) => {
                  void reportOpenPathError(m.path, userFacingMessage(err, "Unknown error"));
                });
            },
          }));
          callback(links);
        },
      });

      // file:// URL link provider. WebLinksAddon (above) only matches
      // http(s); `shell:open-external` in the main process also rejects
      // file:// for security. We get clickability without that risk by
      // routing through the same terminal:open-path IPC the path
      // provider uses — it resolves + stats the path and respects the
      // user's externalPathOpener setting. Triggered when tools (Claude
      // Code, build scripts, …) print `file:///…` URLs into the
      // terminal — without this they'd just sit there as plain text.
      //
      // Trailing punctuation is stripped after the match so a path that
      // ends a sentence ("…ale-report.html.") doesn't carry the period
      // into the file lookup.
      const FILE_URL_RE = /file:\/\/[^\s<>"`'(){}[\]]+/gi;
      const FILE_URL_TRAILING_PUNCT_RE = /[.,;:!?'"]+$/;
      term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const logical = readLogicalLine(term, bufferLineNumber);
          const text = logical ? logical.rows.join("") : "";
          if (!logical || !text.includes("file://")) {
            callback(undefined);
            return;
          }
          const workspaceCwd = resolveWorkspaceCwdForSession(sessionId, getPayload());
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const links: any[] = [];
          FILE_URL_RE.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = FILE_URL_RE.exec(text)) !== null) {
            let raw = match[0];
            const trailing = FILE_URL_TRAILING_PUNCT_RE.exec(raw);
            if (trailing) raw = raw.slice(0, raw.length - trailing[0].length);
            if (raw.length <= "file://".length) continue;
            let resolvedPath = "";
            let position: OpenFilePosition | undefined;
            try {
              const url = new URL(raw);
              if (url.protocol !== "file:") continue;
              position = parseLineFragment(url.hash) ?? undefined;
              // file:///C:/foo → pathname "/C:/foo"; strip the leading slash
              // on Windows-style absolute paths so path.resolve in the
              // backend gets the conventional "C:/foo" form.
              let pathname = decodeURIComponent(url.pathname || "");
              if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
              resolvedPath = pathname;
            } catch {
              continue;
            }
            if (!resolvedPath) continue;
            const matchStart = match.index;
            links.push({
              range: {
                start: offsetToBufferPos(logical, matchStart),
                end: offsetToBufferPos(logical, matchStart + raw.length - 1),
              },
              text: raw,
              activate: () => {
                void openPath({ path: resolvedPath, workspaceCwd, ...(position ? { line: position.line } : {}) })
                  .then(async (result) => {
                    if (!result?.ok) {
                      void reportOpenPathError(result?.absPath || resolvedPath, result?.error || "unknown error");
                      return;
                    }
                    if (result.internal === true && result.absPath) {
                      const absPath = result.absPath;
                      await openInInternalViewer(absPath, () => openViaSystem(absPath), position);
                    }
                  })
                  .catch((err: unknown) => {
                    void reportOpenPathError(resolvedPath, userFacingMessage(err, "Unknown error"));
                  });
              },
            });
          }
          callback(links.length ? links : undefined);
        },
      });
    }
    term.attachCustomKeyEventHandler((event) => {
      // Mac: translate Cmd / Option + arrows and Backspace into the escape
      // sequences readline-style CLIs (zsh, bash, Claude Code, fzf, …)
      // actually understand. xterm.js leaves these unmapped by default, so
      // without this Cmd+Left silently does nothing on macOS.
      if (IS_MAC && event.type === "keydown") {
        if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          switch (event.key) {
            case "ArrowLeft":
              api.writeTerminal(sessionId, "\x1b[H"); // Home
              return false;
            case "ArrowRight":
              api.writeTerminal(sessionId, "\x1b[F"); // End
              return false;
            case "Backspace":
              api.writeTerminal(sessionId, "\x15"); // Ctrl+U — kill to start of line
              return false;
            default:
              break;
          }
        }
        if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          switch (event.key) {
            case "ArrowLeft":
              api.writeTerminal(sessionId, "\x1bb"); // ESC b — previous word
              return false;
            case "ArrowRight":
              api.writeTerminal(sessionId, "\x1bf"); // ESC f — next word
              return false;
            case "Backspace":
              api.writeTerminal(sessionId, "\x17"); // Ctrl+W — kill word backward
              return false;
            default:
              break;
          }
        }
      }
      if (!(event.ctrlKey || event.metaKey)) return true;
      // Ctrl+F (Windows/Linux) or Cmd+F (macOS) — open the per-pane search
      // overlay. We intercept here so the keystroke never reaches the shell
      // (which would otherwise see Ctrl+F as forward-char in readline, etc.).
      // Mac requires Cmd without Ctrl; Win/Linux requires Ctrl without Meta —
      // matches the platform-native shortcut convention.
      if (!event.altKey && !event.shiftKey && event.key.toLowerCase() === "f" && event.type === "keydown") {
        const findMod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (findMod) {
          api.onSearchRequested?.(sessionId);
          return false;
        }
      }
      if (
        !event.altKey &&
        !event.shiftKey &&
        (event.code === "Digit0" || event.code === "Numpad0") &&
        event.type === "keydown"
      ) {
        applyFontSize(13);
        return false;
      }
      if (!event.altKey && /^Digit[1-9]$/.test(event.code)) return false;
      if (event.key.toLowerCase() === "n" || event.key.toLowerCase() === "r") return false;
      if (shortcutTabDirection(event) !== 0) return false;
      // Ctrl+C copies when text is selected, otherwise let xterm send SIGINT
      if (event.type === "keydown" && event.key.toLowerCase() === "c" && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
        return false;
      }
      // Ctrl+V — let browser handle natively (xterm picks up the paste event)
      if (event.key.toLowerCase() === "v") return false;
      return true;
    });
    // Image-aware paste shared between Ctrl/Cmd+V, Shift+Insert, and
    // right-click. When the clipboard holds a screenshot (or a file
    // path pointing at an image), xterm's text-only paste does nothing
    // and the user sees the keystroke vanish. The backend resolves the
    // clipboard to a path (existing file or freshly saved PNG) so a
    // CLI like Claude Code / Codex can read it off disk. Returns true
    // when an image was handled — callers fall back to plain text
    // paste otherwise. Desktop only; remote clients can't see the
    // host's filesystem.
    const pasteImage = api.pasteClipboardImageForTerminal;
    const canPasteImage = !api.isRemote && typeof pasteImage === "function";
    // Read the master switch live each time — the user can toggle it
    // in Settings without restarting, and the renderer's settings
    // payload is updated as soon as `settings:update` round-trips. We
    // default true so an unmigrated state file (pre-feature) doesn't
    // surprise the user by silently dropping image paste.
    function isImagePasteEnabled(): boolean {
      const s = getPayload()?.appState?.settings as Record<string, unknown> | undefined;
      return s?.clipboardImagePasteEnabled !== false;
    }
    async function reportImagePasteError(body: string): Promise<void> {
      try {
        const [{ useNotificationStore }, { useAppStore }] = await Promise.all([
          import("../stores/notifications.js"),
          import("../stores/app.js"),
        ]);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const profileId = ((useAppStore() as any).activeProfile?.id as string) || "default";
        useNotificationStore().showError("Paste image failed", body, { profileId });
      } catch {
        // Notification store init failed — at this point we already
        // logged via api.logRenderer, so swallow to avoid recursing.
      }
    }
    let sshPasteInFlight = false;
    // A slow link would otherwise leave the user staring at an unchanged terminal.
    async function uploadScreenshot(
      target: { workspaceId: string; panelId: string },
      localPath: string,
    ): Promise<string> {
      let settled = false;
      let dismissToast: (() => void) | null = null;
      const timer = window.setTimeout(() => {
        void import("../stores/notifications.js")
          .then(({ useNotificationStore }) => {
            if (settled) return;
            const store = useNotificationStore();
            const id = store.pushEphemeralToast({
              title: "Paste image",
              body: "Uploading screenshot to the SSH host…",
              durationMs: 0,
            });
            dismissToast = () => store.dismissPersistentToast(id);
          })
          .catch(() => {});
      }, 400);
      try {
        return (await api.sshFilePasteImage!({ ...target, localPath })).path;
      } finally {
        settled = true;
        window.clearTimeout(timer);
        (dismissToast as (() => void) | null)?.();
      }
    }
    async function tryImagePasteToTerminal(): Promise<boolean> {
      if (!canPasteImage || !pasteImage) return false;
      if (!isImagePasteEnabled()) return false;
      const sshTarget = api.sshFilePasteImage ? (api.getSshPasteTarget?.(sessionId) ?? null) : null;
      if (!sshTarget) return pasteImageInto(null);
      // A second paste while one is saving or uploading is ignored, not queued.
      if (sshPasteInFlight) return true;
      sshPasteInFlight = true;
      try {
        return await pasteImageInto(sshTarget);
      } finally {
        sshPasteInFlight = false;
      }
    }
    async function pasteImageInto(sshTarget: { workspaceId: string; panelId: string } | null): Promise<boolean> {
      if (!pasteImage) return false;
      let result: Awaited<ReturnType<typeof pasteImage>>;
      try {
        result = await pasteImage();
      } catch (err) {
        const msg = userFacingMessage(err, "Unknown error");
        api.logRenderer?.("error", "[clipboard-paste] IPC threw", { error: msg });
        void reportImagePasteError(`Couldn't paste image into terminal: ${msg}`);
        return false;
      }
      if (!result?.ok) {
        const reason = "reason" in result ? result.reason : undefined;
        // "no-image" is the expected path for right-click on a
        // text-only clipboard — stay silent so the caller can fall
        // back to text paste. Any other reason means the backend
        // actually tried to save and failed (mkdir / write); surface
        // it so the keystroke doesn't vanish without a trace.
        if (reason && reason !== "no-image") {
          api.logRenderer?.("error", "[clipboard-paste] backend reported error", { reason });
          void reportImagePasteError(
            `Couldn't save screenshot to the clipboard-image folder: ${reason}. ` +
              `Check Settings → Terminal → Image paste → Screenshot folder.`,
          );
        }
        return false;
      }
      let typedPath = result.path;
      if (sshTarget) {
        try {
          typedPath = await uploadScreenshot(sshTarget, result.path);
        } catch (err) {
          // System SSH / WSL tabs have no SFTP: the local path is all there is, as before.
          if ((err as { code?: unknown } | null)?.code !== "unsupported-host") {
            const msg = userFacingMessage(err, "Unknown error");
            api.logRenderer?.("error", "[clipboard-paste] SSH upload failed", { error: msg });
            void reportImagePasteError(`Couldn't upload the screenshot to the SSH host: ${msg}`);
            return true;
          }
        }
      }
      // Quote the path so spaces survive; double quotes inside a
      // path are illegal on Windows and rare elsewhere, but escape
      // them defensively.
      const quoted = `"${typedPath.replace(/"/g, '\\"')}"`;
      api.writeTerminal(sessionId, quoted);
      return true;
    }

    // strIDEterm owns right-click as copy/paste. Keep xterm from also reporting
    // the same button press to mouse-aware TUIs before `contextmenu` fires.
    mount.addEventListener(
      "mousedown",
      (event) => {
        if (event.button === 2) event.stopPropagation();
      },
      { capture: true },
    );
    // Right-click: copy selection, paste image if present, else paste text (PuTTY-style)
    mount.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      // A long press that opened the "Select text" panel must not also be
      // read as a right-click — that would paste the clipboard into the
      // shell. The window-level capture listener below normally swallows the
      // event before it ever reaches here; this is the belt to its braces,
      // because at the target phase listener order, not the capture flag,
      // decides who runs first.
      if (isLongPressConsumingSyntheticEvents()) return;
      if (term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
        return;
      }
      void tryImagePasteToTerminal().then((handled) => {
        if (handled) return;
        navigator.clipboard
          .readText()
          .then((text) => {
            if (text) term.paste(text);
          })
          .catch((err: unknown) => {
            api.logRenderer?.("warn", "[terminal-clipboard] right-click paste failed", {
              error: (err as Error)?.message || String(err),
            });
          });
      });
    });
    // Copy-on-select: a constantly repainting TUI (Claude Code's spinner and
    // status line, fzf, vim, …) makes xterm clear the visual selection on its
    // next redraw — usually before the user can press Ctrl+C — so a classic
    // select-then-copy flow silently loses the text. We capture the selection
    // the instant it forms and push it to the clipboard, so the copy survives
    // the repaint that wipes the highlight. The Ctrl+C / right-click handlers
    // above still work for the cases where the selection is stable, and Ctrl+C
    // with no live selection keeps sending SIGINT (correct: the copy already
    // happened here at selection time).
    //
    // The 50 ms trailing debounce coalesces the rapid onSelectionChange burst
    // during a drag into a single write of the final selection, and stays well
    // inside Chromium's ~5 s transient-activation window from the mouse gesture
    // so navigator.clipboard.writeText is also permitted on the remote web
    // client. Empty changes (the repaint's own clear) are ignored so they never
    // overwrite the clipboard or cancel a pending write.
    let copyOnSelectTimer: number | null = null;
    term.onSelectionChange(() => {
      const text = term.getSelection();
      if (!text) return;
      if (copyOnSelectTimer !== null) window.clearTimeout(copyOnSelectTimer);
      copyOnSelectTimer = window.setTimeout(() => {
        copyOnSelectTimer = null;
        navigator.clipboard.writeText(text).catch(() => {});
      }, 50);
    });
    // Keyboard paste (Ctrl/Cmd+V, Shift+Insert): the browser fires a
    // `paste` event on the focused xterm helper textarea. We intercept
    // during capture phase on `mount` so the inner xterm listener
    // never runs when we're handling an image — `stopImmediatePropagation`
    // keeps xterm from inserting the (empty) text payload.
    if (canPasteImage) {
      mount.addEventListener(
        "paste",
        (event) => {
          if (!isImagePasteEnabled()) return;
          const cd = event.clipboardData;
          if (!cd) return;
          let hasImage = false;
          for (let i = 0; i < cd.items.length; i += 1) {
            if (cd.items[i].type.startsWith("image/")) {
              hasImage = true;
              break;
            }
          }
          if (!hasImage) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          void tryImagePasteToTerminal();
        },
        { capture: true },
      );
    }
    // A window whose backend is another machine: the pasted image goes to that machine's attachments and its path there
    // is typed, because a path on this computer means nothing to the terminal.
    if (canUploadToTerminal(api)) {
      mount.addEventListener(
        "paste",
        (event) => {
          if (!isImagePasteEnabled()) return;
          const images = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
          if (!images.length) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          const named = images.map((file) => new File([file], pastedImageName(file), { type: file.type }));
          void uploadFilesToTerminal({
            api: api as unknown as Partial<Transport>,
            sessionId,
            files: named,
            payload: getPayload(),
            write: (text) => api.writeTerminal(sessionId, text),
          }).catch((err: unknown) => void reportImagePasteError(userFacingMessage(err, "Unknown error")));
        },
        { capture: true },
      );
    }
    // Ctrl/Cmd + wheel → zoom in/out; no modifier → let xterm scroll normally.
    //
    // We register a capture-phase listener on the mount in addition to xterm's
    // own `attachCustomWheelEventHandler`. The capture-phase listener fires
    // before any handler attached to inner xterm elements (viewport, screen,
    // canvas), and `stopImmediatePropagation()` keeps them from running at
    // all. Without this, Ctrl+wheel up could still hit xterm's scrollback path
    // and move through history while we were also zooming — the user-visible
    // "sometimes scrolls, sometimes zooms" flicker.
    mount.addEventListener(
      "wheel",
      (e) => {
        const zoomMod = IS_MAC ? e.ctrlKey || e.metaKey : e.ctrlKey;
        if (!zoomMod) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const cur = (term.options.fontSize ?? 13) as number;
        applyFontSize(cur + (e.deltaY < 0 ? 1 : -1));
      },
      { capture: true, passive: false },
    );
    term.attachCustomWheelEventHandler((e) => {
      const zoomMod = IS_MAC ? e.ctrlKey || e.metaKey : e.ctrlKey;
      return !zoomMod;
    });

    // Touch scroll (1 finger) + pinch zoom (2 fingers).
    // touchstart calls preventDefault() to take ownership of all touch
    // behaviour. Desktop touchscreens retain xterm's tap-to-focus behaviour;
    // remote/mobile clients use MobileInputBar and must not focus xterm's
    // hidden textarea (which would raise the software keyboard unexpectedly).
    const touch = {
      mode: "none" as "none" | "scroll" | "pinch" | "keyboard-pan",
      startPan: 0,
      lastY: 0,
      startY: 0,
      startX: 0,
      scrollAccum: 0,
      startDist: 0,
      startFont: 0,
      // Pull-up-to-refresh: when the user keeps swiping toward newer
      // content but viewportY can't go any further (already at bottom of
      // buffer), we accumulate the wasted pixels here. If the total
      // crosses OVERSCROLL_REFRESH_PX before touchend, we treat the
      // gesture as "refresh now" and call onOverscrollRefresh.
      overscrollAccum: 0,
      // --- Long press → "Select text" panel ---------------------------------
      // Deliberately part of THIS arbitration rather than a second recognizer
      // bolted on top: a competing recognizer would race the scroll handler
      // above and fire mid-swipe.
      longPressTimer: null as number | null,
      /** PEAK movement since touchstart, per axis. The final distance is not
       *  enough — a finger that wanders 40 px away and comes back is a drag,
       *  not a press. */
      maxMoveX: 0,
      maxMoveY: 0,
      /** A long press already opened the panel for this gesture: no scroll, no
       *  tap-to-focus, no overscroll refresh until every finger lifts. */
      consumed: false,
      /** A second finger joined. No long press until a NEW gesture starts. */
      blocked: false,
    };
    // Distance threshold for the refresh gesture. ~100 px is large enough
    // that an accidental tail of a normal scroll won't trigger it but small
    // enough to be a comfortable single swipe on a phone.
    const OVERSCROLL_REFRESH_PX = 100;
    /** How long one still finger has to rest before the panel opens. */
    const LONG_PRESS_MS = 500;
    /** Movement budget, in CSS px, before the press counts as a drag. */
    const LONG_PRESS_MOVE_PX = 10;
    /**
     * Window after a consumed long press in which the synthetic `click` /
     * `contextmenu` the browser may still emit for that same gesture is
     * swallowed. Without it the finger that opened the panel lands on
     * whatever button the panel just drew under it.
     */
    const LONG_PRESS_SYNTHETIC_MS = 700;

    function keyboardOverlap(): number {
      if (!document.documentElement.classList.contains("native-keyboard-viewport")) return 0;
      if (mount.closest(".workspace-main")?.querySelector(".mobile-input-bar--landscape.mobile-input-bar--system")) {
        return 0;
      }
      const bottom =
        Number.parseFloat(document.documentElement.style.getPropertyValue("--strideterm-keyboard-bottom")) || 0;
      return Math.min(bottom, Math.max(0, mount.clientHeight - 32));
    }

    function requestNativeViewportMetrics(): void {
      try {
        window.StridetermViewport?.postMessage?.("refresh");
      } catch {
        // A detached WebView bridge must not cancel the touch gesture.
      }
    }

    function keyboardPan(): number {
      const pan = Number.parseFloat(document.documentElement.style.getPropertyValue("--strideterm-keyboard-pan")) || 0;
      return Math.min(pan, keyboardOverlap());
    }

    let syntheticSuppressTimer: number | null = null;
    let suppressSynthetic = false;

    function swallowSyntheticFromLongPress(event: Event): void {
      if (!suppressSynthetic) return;
      // `contextmenu` is scoped to the terminal itself. Everywhere else it is
      // the system selection callout — which is the entire point of the panel
      // the press just opened, and the panel can be under the finger within
      // this window. Only `click` is swallowed globally, because that is the
      // one that presses a button the panel has just drawn there.
      if (event.type === "contextmenu" && !mount.contains(event.target as Node | null)) return;
      clearSyntheticSuppression();
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }

    function clearSyntheticSuppression(): void {
      if (suppressSynthetic) {
        window.removeEventListener("click", swallowSyntheticFromLongPress, { capture: true });
        window.removeEventListener("contextmenu", swallowSyntheticFromLongPress, { capture: true });
      }
      suppressSynthetic = false;
      if (syntheticSuppressTimer !== null) {
        window.clearTimeout(syntheticSuppressTimer);
        syntheticSuppressTimer = null;
      }
    }

    /** Read-only probe for handlers that want to bail out of a synthetic
     *  event without consuming the suppression window (the click may still
     *  be on its way). */
    function isLongPressConsumingSyntheticEvents(): boolean {
      return suppressSynthetic;
    }

    /**
     * Listen on `window` in the capture phase, and only for as long as the
     * window lasts: the panel is teleported to <body>, so the stray click
     * lands on the dialog rather than inside this mount, and a listener that
     * outlived the gesture would be one more global handler per pane.
     */
    function armSyntheticSuppression(): void {
      if (!suppressSynthetic) {
        window.addEventListener("click", swallowSyntheticFromLongPress, { capture: true });
        window.addEventListener("contextmenu", swallowSyntheticFromLongPress, { capture: true });
      }
      suppressSynthetic = true;
      if (syntheticSuppressTimer !== null) window.clearTimeout(syntheticSuppressTimer);
      syntheticSuppressTimer = window.setTimeout(clearSyntheticSuppression, LONG_PRESS_SYNTHETIC_MS);
    }

    function cancelLongPress(): void {
      if (touch.longPressTimer === null) return;
      window.clearTimeout(touch.longPressTimer);
      touch.longPressTimer = null;
    }

    function armLongPress(): void {
      cancelLongPress();
      if (!onTextSelectionRequested) return;
      touch.longPressTimer = window.setTimeout(() => {
        touch.longPressTimer = null;
        if (touch.blocked || touch.consumed) return;
        // A dialog is already up — including, after a first long press, this
        // one. Opening a second panel over it (or replacing whichever dialog
        // the user is in the middle of) is never what the gesture meant.
        if (getOverlay()) return;
        touch.consumed = true;
        // The gesture belongs to the panel now: stop scrolling with it and
        // drop any overscroll travel so lifting the finger can't also fire
        // the pull-to-refresh.
        touch.mode = "none";
        touch.overscrollAccum = 0;
        armSyntheticSuppression();
        onTextSelectionRequested(sessionId);
      }, LONG_PRESS_MS);
    }

    function releaseTouchGesture(): void {
      cancelLongPress();
      clearSyntheticSuppression();
      touch.mode = "none";
      touch.consumed = false;
      touch.blocked = false;
      touch.overscrollAccum = 0;
    }

    function getTouchDist(e: TouchEvent): number {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    }

    // xterm focuses its hidden textarea on every mousedown, which on a phone
    // raises the keyboard over a terminal the user only tapped. A disabled
    // textarea cannot take the focus.
    function withoutTextareaFocus(run: () => void): void {
      const textarea = term.textarea;
      if (!touchClient || !textarea || document.activeElement === textarea) {
        run();
        return;
      }
      const wasDisabled = textarea.disabled;
      textarea.disabled = true;
      try {
        run();
      } finally {
        textarea.disabled = wasDisabled;
      }
    }

    // touchstart's preventDefault() also stops the browser from turning a tap
    // into mouse events, so nothing a desktop mouse clicks — a link, or a
    // full-screen TUI's own control such as Claude Code's "1 new message" —
    // answered a finger. Without mouse tracking a click is xterm's own
    // business (links), so only a tap that lands on a link clicks: a stray tap
    // neither starts a selection nor reaches the app. An app that tracks the
    // mouse gets the pointer's arrival and the click, encoded by xterm in the
    // protocol the app asked for, as ONE write — the backend delivers them the
    // way a person's pointer would, which a gap between two messages sent from
    // here could not guarantee across the network (see clickSession).
    function clickAtTap(clientX: number, clientY: number): void {
      const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
      if (!screen) return;
      const init: MouseEventInit = { clientX, clientY, button: 0, bubbles: true, cancelable: true };
      const press = () =>
        withoutTextareaFocus(() => {
          screen.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
          screen.dispatchEvent(new MouseEvent("mouseup", init));
        });
      const mouseMode = term.modes?.mouseTrackingMode;
      if (!mouseMode || mouseMode === "none") {
        screen.dispatchEvent(new MouseEvent("mousemove", init));
        if (screen.classList.contains("xterm-cursor-pointer")) press();
        return;
      }
      const arrival = captureReports(() => screen.dispatchEvent(new MouseEvent("mousemove", init)));
      const click = captureReports(press);
      if (!click) return;
      if (api.clickTerminal) api.clickTerminal(sessionId, click, arrival);
      else api.writeTerminal(sessionId, arrival + click);
    }

    /** What xterm reports to the app while `run` runs — kept back instead of sent. */
    function captureReports(run: () => void): string {
      const reports: string[] = [];
      capturedReports = reports;
      try {
        run();
      } finally {
        capturedReports = null;
      }
      return reports.join("");
    }

    mount.addEventListener(
      "touchstart",
      (e) => {
        e.preventDefault();
        if (e.touches.length === 1) {
          // A fresh gesture (finger count went 0 → 1) — this is the only
          // place a long press can be re-armed after a second finger.
          touch.consumed = false;
          touch.blocked = false;
          touch.maxMoveX = 0;
          touch.maxMoveY = 0;
          requestNativeViewportMetrics();
          touch.mode = keyboardOverlap() > 0 ? "keyboard-pan" : "scroll";
          touch.startPan = keyboardPan();
          touch.lastY = e.touches[0].clientY;
          touch.startY = e.touches[0].clientY;
          touch.startX = e.touches[0].clientX;
          touch.scrollAccum = 0;
          touch.overscrollAccum = 0;
          armLongPress();
        } else if (e.touches.length === 2) {
          touch.blocked = true;
          cancelLongPress();
          const dist = getTouchDist(e);
          if (dist < 40) {
            touch.mode = "scroll";
            touch.lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
            touch.startY = touch.lastY;
            touch.startX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
            touch.scrollAccum = 0;
            touch.overscrollAccum = 0;
          } else {
            touch.mode = "pinch";
            touch.startDist = dist;
            touch.startFont = (term.options.fontSize ?? 13) as number;
          }
        } else {
          touch.blocked = true;
          cancelLongPress();
          touch.mode = "none";
        }
      },
      { passive: false },
    );

    mount.addEventListener(
      "touchmove",
      (e) => {
        e.preventDefault();
        if (touch.longPressTimer !== null && e.touches.length >= 1) {
          touch.maxMoveX = Math.max(touch.maxMoveX, Math.abs(e.touches[0].clientX - touch.startX));
          touch.maxMoveY = Math.max(touch.maxMoveY, Math.abs(e.touches[0].clientY - touch.startY));
          if (touch.maxMoveX > LONG_PRESS_MOVE_PX || touch.maxMoveY > LONG_PRESS_MOVE_PX) cancelLongPress();
        }
        if (touch.consumed) return;
        if (e.touches.length === 1) {
          const currentY = e.touches[0].clientY;
          const overlap = keyboardOverlap();
          if (touch.mode === "keyboard-pan" && overlap <= 0) {
            // IME geometry can change during a drag. Rebase at the transition
            // so the remaining finger travel scrolls normally without replaying
            // the pan distance as a sudden scroll jump.
            cancelLongPress();
            touch.mode = "scroll";
            touch.lastY = currentY;
            touch.startY = currentY;
            touch.scrollAccum = 0;
            touch.overscrollAccum = 0;
            document.documentElement.style.setProperty("--strideterm-keyboard-pan", "0px");
          } else if (touch.mode === "scroll" && overlap > 0) {
            // Fresh native metrics can report an IME opening during a scroll
            // gesture. Rebase there too, so pre-keyboard movement never becomes
            // terminal input or an artificial pan jump.
            cancelLongPress();
            touch.mode = "keyboard-pan";
            touch.startPan = keyboardPan();
            touch.lastY = currentY;
            touch.startY = currentY;
            touch.scrollAccum = 0;
            touch.overscrollAccum = 0;
          }
        }
        if (touch.mode === "keyboard-pan" && e.touches.length >= 1) {
          const currentY = e.touches[0].clientY;
          const overlap = keyboardOverlap();
          const pan = touch.startPan - (currentY - touch.startY);
          document.documentElement.style.setProperty(
            "--strideterm-keyboard-pan",
            `${Math.max(0, Math.min(overlap, pan))}px`,
          );
        } else if (touch.mode === "scroll" && e.touches.length >= 1) {
          const currentY = e.touches[0].clientY;
          const dy = touch.lastY - currentY;
          touch.lastY = currentY;
          touch.scrollAccum += dy;
          const fontSize = (term.options.fontSize ?? 13) as number;
          const lineHeight = Math.max(8, fontSize * ((term.options.lineHeight as number) || 1));
          const lines = Math.floor(Math.abs(touch.scrollAccum) / lineHeight);
          if (lines > 0) {
            const dir = touch.scrollAccum > 0 ? 1 : -1;
            touch.scrollAccum -= dir * lines * lineHeight;
            if (term.buffer.active.type === "alternate") {
              // A full-screen TUI that tracks the mouse (Claude Code, Codex)
              // scrolls its own transcript on the wheel; the alternate buffer
              // has no scrollback for xterm to move through, and arrow keys
              // only walk the TUI's prompt history. Hand it what a desktop
              // mouse wheel sends: a wheel through xterm's own listener, which
              // encodes it in the protocol the app asked for, at the finger.
              const mouseMode = term.modes?.mouseTrackingMode;
              const wheelTarget = mouseMode && mouseMode !== "none" ? term.element : undefined;
              const seq = dir > 0 ? "\x1b[B" : "\x1b[A";
              for (let i = 0; i < lines; i++) {
                if (wheelTarget) {
                  wheelTarget.dispatchEvent(
                    new WheelEvent("wheel", {
                      deltaY: dir,
                      deltaMode: WheelEvent.DOM_DELTA_LINE,
                      clientX: e.touches[0].clientX,
                      clientY: currentY,
                      bubbles: true,
                      cancelable: true,
                    }),
                  );
                } else {
                  api.writeTerminal(sessionId, seq);
                }
              }
            } else {
              const oldViewportY = term.buffer.active.viewportY;
              term.scrollLines(dir * lines);
              const newViewportY = term.buffer.active.viewportY;
              // Pull-up-to-refresh detection. When the user keeps swiping
              // toward newer content (dir > 0 = swipe up in our inverted
              // touch model) but xterm refused to advance — i.e. we're
              // already pegged at buffer.baseY — count the unspent travel.
              // Reset on any successful scroll or any swipe in the opposite
              // direction, so a normal scroll back-and-forth never triggers
              // refresh by accident.
              if (dir > 0 && oldViewportY === newViewportY && newViewportY === term.buffer.active.baseY) {
                touch.overscrollAccum += lines * lineHeight;
              } else {
                touch.overscrollAccum = 0;
              }
            }
          }
        } else if (touch.mode === "pinch" && e.touches.length >= 2) {
          const dist = getTouchDist(e);
          if (dist < 40 || touch.startDist < 40) return;
          applyFontSize(Math.round(touch.startFont * (dist / touch.startDist)));
        }
      },
      { passive: false },
    );

    mount.addEventListener(
      "touchend",
      (e) => {
        cancelLongPress();
        // The panel already owns this gesture: the lift must not focus the
        // terminal, must not refresh, and must not reach whatever button the
        // panel drew under the finger. `consumed` stays set until the next
        // touchstart so a second finger lifting can't undo any of that.
        if (touch.consumed) {
          touch.mode = "none";
          touch.overscrollAccum = 0;
          armSyntheticSuppression();
          return;
        }
        // Pull-up-to-refresh: if the user travelled past the bottom of the
        // scroll buffer by more than the threshold during this gesture,
        // fire the refresh callback instead of (and before) any other
        // touchend interpretation.
        if (
          touch.overscrollAccum >= OVERSCROLL_REFRESH_PX &&
          term.buffer.active.type === "normal" &&
          term.buffer.active.viewportY === term.buffer.active.baseY &&
          onOverscrollRefresh
        ) {
          touch.overscrollAccum = 0;
          touch.mode = "none";
          term.refresh(0, term.rows - 1);
          onOverscrollRefresh();
          return;
        }
        if ((touch.mode === "scroll" || touch.mode === "keyboard-pan") && e.changedTouches.length === 1) {
          const lift = e.changedTouches[0];
          const dx = Math.abs(lift.clientX - touch.startX);
          const dy = Math.abs(lift.clientY - touch.startY);
          if (dx < 10 && dy < 10) {
            // Desktop touchscreen tap: focus the terminal for direct typing —
            // first, so the click lands in an already focused terminal.
            if (!touchClient && touch.mode === "scroll") term.focus();
            clickAtTap(lift.clientX, lift.clientY);
          }
        }
        touch.mode = "none";
      },
      { passive: true },
    );
    mount.addEventListener(
      "touchcancel",
      () => {
        cancelLongPress();
        touch.mode = "none";
      },
      { passive: true },
    );

    term.onData((data) => {
      if (capturedReports) {
        capturedReports.push(data);
        return;
      }
      // xterm derives focus reports from its hidden textarea, which a remote
      // client never focuses — so a phone that merely connected would tell the
      // app focus was lost. Report what this client actually shows instead.
      if (api.isRemote && (data === FOCUS_IN_REPORT || data === FOCUS_OUT_REPORT)) {
        reportRemoteFocus(sessionId, true);
        return;
      }
      if (isTerminalReply(data)) {
        if (parsingReplay.has(term)) return;
        const seq = parsingFrames.get(term)?.first?.seq;
        if (seq !== undefined) {
          api.writeTerminal(sessionId, data, seq);
          return;
        }
      } else {
        onUserInput?.(sessionId, data);
      }
      api.writeTerminal(sessionId, data);
    });
    // Diagnostics render hook, registered exactly once with the view (not on
    // every panel open, which would leak duplicate listeners and double-count).
    // Gated: a no-op boolean check per render while the panel is closed.
    const diagRenderDisposer = term.onRender((e: { start: number; end: number }) => {
      if (!diagnosticsEnabled) return;
      diag.renderEvents++;
      diag.renderedRows += e.end - e.start + 1;
      sessionCounter(sessionId).renderEvents++;
    });
    views.value.set(sessionId, {
      lastCommand: trackLastCommandOutput(term),
      mount,
      term,
      fitAddon,
      searchAddon,
      lastSizeKey: null,
      resizeFrame: null,
      resizeObserver: null,
      opened: false,
      webglAttached: false,
      webglAddon: null,
      webglAttachPending: false,
      webglContextLosses: 0,
      webglRetryTimer: null,
      deferredFitGeneration: 0,
      webglIdleDisposeTimer: null,
      diagRenderDisposer,
      releaseTouchGesture,
    });

    return views.value.get(sessionId)!;
  }

  function disconnectHiddenPaneObservers(visibleSessionIds: Set<string>): void {
    for (const [sessionId, view] of views.value.entries()) {
      if (visibleSessionIds.has(sessionId)) {
        continue;
      }
      view.resizeObserver?.disconnect();
      view.resizeObserver = null;
    }
  }

  function tryAttachWebglAddon(view: TerminalView, reason: "open" | "reattach" | "context-loss-retry"): void {
    if (view.webglAttached || view.webglAttachPending) return;
    const log = api.logRenderer ?? (() => {});
    if (api.startupFlags?.disableWebgl) {
      if (reason === "open") log("info", "[webgl] skipped: disabled by --no-webgl / STRIDETERM_DISABLE_WEBGL");
      return;
    }
    const sessionId = view.mount.dataset.sessionId || "";
    /**
     * Keep the bounded re-arm schedule alive when a *recovery* attempt fails,
     * whether it threw or bailed out quietly. Dropping it here is what makes a
     * single lost context terminal after all — the exact degradation A2
     * exists to prevent. The failure counts against the same budget, so this
     * still converges. Returns null (and schedules nothing) for a view that
     * never lost a context: a first-ever failure is a capability verdict, not
     * a hiccup, and retrying it would poll forever on a machine without WebGL2.
     */
    const rearmAfterFailedRecovery = (): number | null => {
      if (view.webglContextLosses === 0) return null;
      view.webglContextLosses += 1;
      return scheduleWebglRearm(view, sessionId, view.webglContextLosses);
    };
    const loadWebgl = (): void => {
      view.webglAttachPending = false;
      if (views.value.get(sessionId) !== view) return;
      if (!view.mount.isConnected) return;
      let webglAddon: WebglAddon | null = null;
      try {
        const proposed = view.fitAddon.proposeDimensions();
        if (!proposed || proposed.cols <= 0 || proposed.rows <= 0) {
          // A pane that is momentarily 0×0 (mid-transition) must not silently
          // end the recovery — this exit throws nothing, so the catch below
          // would never see it.
          const retryInMs = rearmAfterFailedRecovery();
          if (retryInMs !== null) {
            log("warn", "[webgl] retry hit a zero-sized pane; re-arming", {
              sessionId,
              attempt: view.webglContextLosses,
              retryInMs,
            });
          }
          return;
        }
        view.fitAddon.fit();
        if (view.webglAttached) return;
        const addon = new WebglAddon();
        webglAddon = addon;
        let attachedAt = 0;
        addon.onContextLoss(() => {
          if (view.webglAddon !== addon) return;
          // A context that ran healthily for a long stretch means the earlier
          // losses were isolated incidents, not a systemic failure. Without
          // this reset a long-lived session accumulates its way past the
          // budget and stays on the DOM renderer for the rest of the day.
          if (attachedAt && Date.now() - attachedAt >= WEBGL_HEALTHY_UPTIME_MS) {
            view.webglContextLosses = 0;
          }
          view.webglContextLosses += 1;
          if (diagnosticsEnabled) {
            diag.webglContextLosses++;
            // The live view just dropped from WebGL to the DOM renderer.
            diag.webglFallbacks++;
          }
          disposeWebglAddon(view, addon);
          const attempt = view.webglContextLosses;
          const retryInMs = scheduleWebglRearm(view, sessionId, attempt);
          if (retryInMs !== null) {
            log("warn", "[webgl] context lost; using DOM renderer and scheduling a retry", {
              sessionId,
              attempt,
              retryInMs,
            });
            return;
          }
          log("warn", "[webgl] context lost; using DOM renderer until the pane is reattached", {
            sessionId,
            losses: attempt,
          });
        });
        view.term.loadAddon(addon);
        attachedAt = Date.now();
        view.webglAttached = true;
        view.webglAddon = addon;
        log("info", `[webgl] renderer enabled (${reason})`);
      } catch (err) {
        if (webglAddon) disposeWebglAddon(view, webglAddon);
        if (diagnosticsEnabled) diag.webglAttachFailures++;
        const retryInMs = rearmAfterFailedRecovery();
        log("warn", "[webgl] unavailable; using DOM renderer", {
          error: (err as Error)?.message || String(err),
          ...(retryInMs !== null ? { attempt: view.webglContextLosses, retryInMs } : {}),
        });
      }
    };

    view.webglAttachPending = true;
    void loadTerminalFont(view)
      .catch((err: unknown) => {
        log("warn", "[webgl] terminal font load failed; trying renderer with current metrics", {
          error: (err as Error)?.message || String(err),
        });
      })
      .then(loadWebgl);
  }

  function attachTerminalPane(sessionId: string, paneBody: Element): TerminalView {
    const view = ensureTerminal(sessionId);
    for (const [otherSessionId, otherView] of views.value.entries()) {
      if (otherSessionId === sessionId || otherView.mount.parentElement !== paneBody) {
        continue;
      }
      detachTerminalPane(otherSessionId, paneBody);
    }
    // The pane is coming back inside the grace period — keep the context we
    // already have instead of letting the pending timer tear it down.
    cancelWebglIdleDispose(view);
    paneBody.append(view.mount);
    if (!view.opened) {
      view.term.open(view.mount);
      view.kitty = attachKittyImages(view.term);
      // Install before replay, once per terminal. The Sixel decoder uses WebAssembly.
      try {
        // attachKittyImages owns PNG transfers. Only Sixel goes through ImageAddon.
        view.term.loadAddon(
          new ImageAddon({
            kittySupport: false,
            sixelSupport: true,
            iipSupport: false,
            storageLimit: 32,
            pixelLimit: 8388608,
          }),
        );
      } catch (error) {
        api.logRenderer?.("warn", "Sixel initialization failed", { error: String(error) });
      }
      view.opened = true;
      // Size the parser before replaying buffered TUI output. The first
      // animation-frame fit can be delayed while xterm is already parsing a
      // full-screen app's cursor-addressed startup screen at its default
      // 80x24 dimensions, leaving stale rows after the later resize.
      view.fitAddon.fit();
      const queued = buffers.value.get(sessionId);
      const replay = pendingReplays.get(sessionId);
      if (queued || replay) {
        pendingReplays.delete(sessionId);
        if (replay) writeReplay(view, (queued || "").slice(0, replay.length), replay);
        const live = (queued || "").slice(replay?.length ?? 0);
        const frames = bufferedFrames.get(sessionId);
        bufferedFrames.delete(sessionId);
        if (frames && live) {
          let offset = 0;
          for (let frame = frames.first; frame; frame = frame.next) {
            const { length, seq } = frame;
            writeLive(view, live.slice(offset, offset + length), seq);
            offset += length;
          }
        } else if (live) writeOutput(view, live);
        buffers.value.delete(sessionId);
        sessionsWithRendererData.add(sessionId);
      } else if (!api.isRemote && api.getTerminalReplay && !sessionsWithRendererData.has(sessionId)) {
        // Electron only: pull replay over IPC to repaint a re-created view. On
        // the remote transport the server pushes terminal:replay on subscribe
        // (see handleTerminalReplay), so we must not also race an HTTP fetch.
        const expectedView = view;
        void api
          .getTerminalReplay(sessionId)
          .then((replay) => {
            if (sessionsWithRendererData.has(sessionId)) return;
            if (views.value.get(sessionId) !== expectedView || !expectedView.opened) return;
            const data = replay?.data || "";
            if (!data) return;
            writeReplay(expectedView, data, { length: data.length });
            sessionsWithRendererData.add(sessionId);
            outputSessions.add(sessionId);
          })
          .catch((err: unknown) => {
            api.logRenderer?.("warn", "[terminal] replay load failed", {
              sessionId,
              error: (err as Error)?.message || String(err),
            });
          });
      }
      scheduleDeferredTerminalFits(sessionId);
      // Switch to the GPU renderer for smooth scrolling under heavy TUI traffic
      // (e.g. Claude Code), including the mobile WebView. Attachment is a
      // capability probe in practice: an unavailable implementation throws and
      // stays on DOM, while a lost context is disposed and retried under the
      // bounded policy above. We explicitly load the configured font before
      // loading the addon — WebglAddon caches glyph dimensions at load time, so
      // attaching it before the font is ready or while the canvas is 0×0
      // produces a permanently broken renderer (giant glyphs, blank screen)
      // with no automatic fallback.
      tryAttachWebglAddon(view, "open");
    } else {
      // Re-attach after a workspace switch. The pane was removed from the
      // DOM (PaneStage v-for drops inactive articles) and is now back —
      // re-fit the terminal to the (possibly new) size, retry the WebGL
      // addon if the GL context was lost while we were away. The forced fit
      // scheduled below owns the first redraw after attach.
      scheduleDeferredTerminalFits(sessionId);
      tryAttachWebglAddon(view, "reattach");
    }
    view.resizeObserver?.disconnect();
    view.resizeObserver = new ResizeObserver(() => {
      scheduleSessionResize(sessionId);
    });
    view.resizeObserver.observe(paneBody);
    scheduleSessionResize(sessionId, { force: true });
    return view;
  }

  function detachTerminalPane(sessionId: string, paneBody?: Element | null): void {
    const view = views.value.get(sessionId);
    if (!view) {
      return;
    }
    if (paneBody && view.mount.parentElement !== paneBody) {
      return;
    }
    window.cancelAnimationFrame(view.resizeFrame || 0);
    view.resizeFrame = null;
    view.deferredFitGeneration++;
    cancelWebglRetry(view);
    // A parked pane keeps no pending long-press timer and no window-level
    // capture listener. The mount's own touch listeners come back with it on
    // re-attach; these two are re-armed by the next gesture.
    view.releaseTouchGesture?.();
    view.resizeObserver?.disconnect();
    view.resizeObserver = null;
    view.mount.remove();
    scheduleWebglIdleDispose(view);
  }

  function getTerminalTranscript(sessionId: string, { lineCount = 500 } = {}): string {
    const view = views.value.get(sessionId);
    const buffer = view?.term?.buffer?.active;
    if (!buffer) {
      return "";
    }

    const lines: string[] = [];
    const start = Math.max(0, buffer.length - lineCount);
    for (let index = start; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (!line) {
        continue;
      }

      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }

    return lines.join("\n").trimEnd();
  }

  function clearTerminalViewport(sessionId: string): void {
    const view = views.value.get(sessionId);
    view?.kitty?.reset();
    view?.lastCommand?.reset();
    view?.term?.clear();
    haveBySession.delete(sessionId);
  }

  // Text currently visible in the terminal viewport — i.e. exactly what's on
  // screen right now, trailing blank lines trimmed. Used by the remote/mobile
  // "copy screen" control: selecting text by hand is painful on touch, and the
  // visible screen is almost always the agent's latest answer. Reads xterm's
  // live buffer client-side (the remote web client runs its own xterm), so it
  // works on both transports.
  function getVisibleTerminalText(sessionId: string): string {
    const view = views.value.get(sessionId);
    const term = view?.term;
    const buffer = term?.buffer?.active;
    if (!term || !buffer) {
      return "";
    }
    const top = buffer.viewportY;
    const lines: string[] = [];
    for (let row = 0; row < term.rows; row += 1) {
      const line = buffer.getLine(top + row);
      lines.push(line ? line.translateToString(true) : "");
    }
    return lines.join("\n").replace(/\s+$/, "");
  }

  /**
   * Immutable text snapshot of one terminal, for the "Select text" panel.
   *
   * Taken synchronously off the buffer as it stands right now: writes xterm
   * has queued but not yet parsed are simply not in it, which is the point —
   * the alternative is pausing the stream or round-tripping the backend for a
   * flush, and the user asked to select what they can see. Returns null when
   * the session has no live view (no view, no buffer, nothing to select).
   */
  function getTerminalTextSnapshot(
    sessionId: string,
    options?: TerminalTextSnapshotOptions,
  ): TerminalTextSnapshot | null {
    const term = views.value.get(sessionId)?.term;
    if (!term?.buffer?.active) return null;
    return buildTerminalTextSnapshot(term, options);
  }

  function isBracketedPasteEnabled(sessionId: string): boolean | undefined {
    return views.value.get(sessionId)?.term.modes.bracketedPasteMode;
  }

  function exportTerminalTranscript(sessionId: string, { title = "Terminal", lineCount = 500 } = {}): boolean {
    const transcript = getTerminalTranscript(sessionId, { lineCount });
    if (!transcript) {
      return false;
    }

    const timestamp = new Date().toISOString().replaceAll(":", "-");
    const filename = `${safeFilenamePart(title, "terminal")}-${timestamp}.log`;
    downloadTextFile(
      filename,
      `# ${title}\n# Exported ${new Date().toISOString()}\n# Last ${lineCount} lines\n\n${transcript}\n`,
    );
    return true;
  }

  // Krok 4: cap the per-session renderer queue for views that aren't open yet.
  // Backend replay is already capped at session.replayMaxChars; this buffer was
  // not, so a session a client never opens (e.g. 4 of 5 running agents) grew
  // without bound — a slow memory leak. Trim from the left to the same limit, so
  // an eventual attach flushes only the most recent scrollback (exactly like the
  // capped backend replay). Open/active terminals are untouched.
  const bufferMaxChars = Math.max(0, appConfig.session?.replayMaxChars ?? 0);
  function appendToSessionBuffer(sessionId: string, chunk: string, seq?: number): void {
    const next = `${buffers.value.get(sessionId) || ""}${chunk}`;
    const trim = bufferMaxChars ? Math.max(0, next.length - bufferMaxChars) : 0;
    const pending = pendingReplays.get(sessionId);
    if (trim) haveBySession.delete(sessionId);
    let trimLive = Math.max(0, trim - (pending?.length ?? 0));
    if (pending && trim) pending.length = Math.max(0, pending.length - trim);
    if (chunk) {
      const frames = bufferedFrames.get(sessionId) ?? new LiveFrames();
      frames.push(chunk.length, seq);
      while (trimLive && frames.first) {
        const first = frames.first;
        const removed = Math.min(first.length, trimLive);
        first.length -= removed;
        trimLive -= removed;
        if (!first.length) frames.advance();
      }
      bufferedFrames.set(sessionId, frames);
    }
    buffers.value.set(sessionId, next.slice(trim));
  }

  // xterm parses asynchronously. Its write callback is the boundary between
  // replay and live output, even when live frames have already been queued.
  function writeReplay(view: TerminalView, data: string, replay: Replay): void {
    parsingReplay.set(view.term, replay);
    writeOutput(view, data, () => {
      if (parsingReplay.get(view.term) !== replay) return;
      parsingReplay.delete(view.term);
      replay.onParsed?.();
    });
  }

  // Replays and live PTY frames share one streaming decoder per view.
  function writeOutput(view: TerminalView, data: string, onParsed?: () => void): void {
    const encoded = view.kitty?.encode(data) ?? data;
    if (onParsed) view.term.write(encoded, onParsed);
    else view.term.write(encoded);
  }

  function writeLive(view: TerminalView, data: string, seq?: number): void {
    let queue = parsingFrames.get(view.term);
    if (!queue) {
      queue = new LiveFrames();
      parsingFrames.set(view.term, queue);
    }
    queue.push(data.length, seq);
    writeOutput(view, data, queue.advance);
  }

  function handleTerminalData({ sessionId, data, seq }: { sessionId: string; data: string; seq?: number }): void {
    // Defensive duplicate guard: a live frame at or below the last replay's
    // throughSeq is already contained in the replay we wrote, so drop it.
    const through = throughSeqBySession.get(sessionId);
    if (typeof seq === "number" && typeof through === "number" && seq <= through) {
      return;
    }
    const claim = haveBySession.get(sessionId);
    if (claim) {
      if (seq === claim.seq + 1) claim.seq = seq;
      else haveBySession.delete(sessionId);
    }
    sessionsWithRendererData.add(sessionId);
    if (data) outputSessions.add(sessionId);
    // Count received data (chunks + approx bytes via string length) regardless
    // of whether the view is open yet, so "high PTY volume" is measured even
    // while buffered. Gated: zero cost when the Performance panel is closed.
    if (diagnosticsEnabled) {
      diag.dataChunks++;
      diag.dataBytes += data.length;
      const c = sessionCounter(sessionId);
      c.dataChunks++;
      c.dataBytes += data.length;
    }
    const view = views.value.get(sessionId);
    if (!view || !view.opened) {
      appendToSessionBuffer(sessionId, data, seq);
      return;
    }
    writeLive(view, data, seq);
  }

  function handleTerminalReplay({
    sessionId,
    data,
    throughSeq,
    epoch,
    delta,
    fromSeq,
    onParsed,
  }: {
    sessionId: string;
    data?: string;
    throughSeq?: number;
    epoch?: string;
    delta?: boolean;
    fromSeq?: number;
    onParsed?: () => void;
  }): boolean {
    // Server-pushed on (re)subscribe. This is the ordered reset point for a
    // remote session: record throughSeq, then reset + rewrite so the replay is
    // the authoritative starting screen and later live frames append cleanly.
    // A delta instead continues what the view holds, and only fits exactly there. `false` asks the
    // caller to get a full replay.
    const view = views.value.get(sessionId);
    const claim = haveBySession.get(sessionId);
    haveBySession.delete(sessionId);
    const payload = data || "";
    if (delta && (!view?.opened || !claim || claim.epoch !== epoch || claim.seq !== fromSeq)) return false;
    if (typeof throughSeq === "number") {
      throughSeqBySession.set(sessionId, throughSeq);
      if (epoch) haveBySession.set(sessionId, { epoch, seq: throughSeq });
    }
    if (delta) {
      if (payload) outputSessions.add(sessionId);
      // Also when empty: the callback still runs, behind every write already queued.
      writeReplay(view!, payload, { length: payload.length, onParsed });
      sessionsWithRendererData.add(sessionId);
      return true;
    }
    if (payload) outputSessions.add(sessionId);
    else outputSessions.delete(sessionId);
    bufferedFrames.delete(sessionId);
    const replay = { length: payload.length, onParsed };
    if (view?.opened) {
      view.kitty?.reset();
      view.lastCommand?.reset();
      view.term.reset();
      writeReplay(view, payload, replay);
      sessionsWithRendererData.add(sessionId);
    } else {
      // Pane not opened yet — stage the replay as the pending buffer so attach
      // writes it onto the fresh terminal (replacing any queued live data).
      if (payload) {
        buffers.value.set(sessionId, payload);
      } else {
        buffers.value.delete(sessionId);
      }
      pendingReplays.set(sessionId, replay);
      sessionsWithRendererData.delete(sessionId);
    }
    return true;
  }

  /** What this renderer may claim for `sessionId`: nothing unless an open view holds it all. */
  function terminalHave(sessionId: string): TerminalReplayClaim | null {
    const claim = haveBySession.get(sessionId);
    return claim && views.value.get(sessionId)?.opened ? { ...claim } : null;
  }

  function handleTerminalExit({
    sessionId,
    exitCode,
    intentional,
  }: {
    sessionId: string;
    exitCode: number;
    intentional?: boolean;
  }): void {
    const view = views.value.get(sessionId);
    view?.lastCommand?.reset();
    // The lines written here are not the server's: its history holds its own exit notice.
    haveBySession.delete(sessionId);
    // A full-screen program that ends without undoing its modes (killed, crashed, restarted) leaves mouse reporting
    // on: every mouse move then reaches the next shell as text and corrupts the command typed into it. Only the
    // terminal's own modes are reset; the screen and scrollback stay.
    if (view?.opened) {
      // Clear any incomplete upload before another process reuses the pane.
      view.kitty?.reset();
      view.term.write(PROGRAM_MODES_OFF);
    }
    if (intentional) {
      return;
    }
    outputSessions.add(sessionId);
    const line = `\r\n[process exited with code ${exitCode}]\r\n`;
    if (view?.opened) {
      view.term.writeln(line);
    } else {
      appendToSessionBuffer(sessionId, PROGRAM_MODES_OFF + line);
    }
  }

  function getSearchAddon(sessionId: string): SearchAddon | null {
    return views.value.get(sessionId)?.searchAddon ?? null;
  }

  return {
    attachTerminalPane,
    clearTerminalViewport,
    detachTerminalPane,
    disposeTerminalView,
    disconnectHiddenPaneObservers,
    ensureTerminal,
    exportTerminalTranscript,
    focusActiveTerminal,
    syncRemoteFocus,
    getSearchAddon,
    getVisibleTerminalText,
    getTerminalTextSnapshot,
    isBracketedPasteEnabled,
    handleTerminalData,
    terminalHave,
    handleTerminalReplay,
    handleTerminalExit,
    getDiagnosticsSnapshot,
    setDiagnosticsEnabled,
    pruneTerminalViews,
    scheduleActiveResize,
    scheduleAllVisibleResize,
    syncFontSize,
    syncTheme() {
      const theme = resolveTerminalTheme(appConfig);
      const minimumContrastRatio = terminalMinimumContrastRatio();
      for (const view of views.value.values()) {
        view.term.options.theme = theme;
        view.term.options.minimumContrastRatio = minimumContrastRatio;
      }
    },
  };
}
