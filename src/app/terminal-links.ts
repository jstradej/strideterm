import type { Terminal, ITheme } from "@xterm/xterm";
import type { APP_CONFIG } from "../../config/app-config.js";
import type { StatePayload, WorkspaceState } from "../../electron/shared/types/state.js";
import { isLightAppTheme } from "./app-theme.js";
import { LIGHT_TERMINAL_THEME } from "./terminal-light-theme.js";
import { openPathInWorkspaceFilesTab, type OpenFilePosition } from "./open-in-files-tab.js";

/**
 * Recover the cwd of the workspace that owns a given session. Session IDs
 * are formatted `<workspaceId>:<panelId>`, so we split on the first colon
 * and look up the workspace in the current state. Returns the cwd or an
 * empty string when unknown — the backend `terminal:open-path` handler
 * falls back to process.cwd() in that case, which is right for paths the
 * user pastes into a terminal that's not bound to a worktree.
 */
export function resolveWorkspaceCwdForSession(sessionId: string, payload: StatePayload | null | undefined): string {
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

export function readLogicalLine(term: Terminal, bufferLineNumber: number): LogicalLine | null {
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
export function offsetToBufferPos(line: LogicalLine, offset: number): { x: number; y: number } {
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
export async function openInInternalViewer(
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

export type AppConfig = typeof APP_CONFIG;

// ---------------------------------------------------------------------------

/** The palette tints the terminal through --surface-term; the theme's own value is the fallback. */
function paletteTerminalBackground(fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--surface-term").trim() || fallback;
}

export function resolveTerminalTheme(appConfig: AppConfig): ITheme {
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
export type LiveFrame = { length: number; seq?: number; next?: LiveFrame };
export class LiveFrames {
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
