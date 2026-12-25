import { app, BrowserWindow, dialog, nativeTheme } from "electron";
import path from "node:path";
import type { JiraIssuePopoutTarget } from "./backend/ipc.js";
import { APP_CONFIG } from "../config/app-config.js";
import type { FilePopoutPayload } from "./shared/ipc-bridge.js";
import { notePopoutKey, type NotePopoutTarget } from "./shared/sidebar-notes.js";
import type { getLogger } from "./backend/logger.js";
import { mainState } from "./main-state.js";

// --- Diff popout windows ---
// Lightweight secondary windows that just render MonacoDiffPanel for a single
// payload. Keyed by webContents.id so a reload (DevTools, accidental refresh)
// can re-fetch its init payload without us having to round-trip the parent.
export interface DiffPopoutPayload {
  title?: string;
  filePath?: string;
  oldLabel?: string;
  newLabel?: string;
  language?: string;
  leftLabel?: string;
  rightLabel?: string;
  leftContent?: string;
  rightContent?: string;
  leftMissing?: boolean;
  rightMissing?: boolean;
  [key: string]: unknown;
}

// --- Jira issue popout windows ---
// A popout is NOT in windowRegistry: it is not a restorable app window (no slot, no restore, never the primary
// window, not counted by the last-window close flow). It borrows its opener's windowId only so that Jira IPC
// resolves the same viewer profile and write journal as the window it was opened from; it closes with that window.
interface JiraIssuePopout {
  win: BrowserWindow;
  target: JiraIssuePopoutTarget;
  webContentsId: number;
}

// --- Note popout windows ---
// Like the Jira popouts: not in windowRegistry, one per note, borrowing the opener's windowId so the notes IPC resolves
// the same profile, and closed with that window. Local windows only: a window attached to another desktop never opens one.
interface NotePopout {
  win: BrowserWindow;
  target: NotePopoutTarget;
  openerWindowId: string;
}

// --- Usage history window ---
// One for the whole app, borrowing the opener's windowId and closed with it. Local windows only.
export interface UsageHistoryWindow {
  win: BrowserWindow;
  openerWindowId: string;
}

export interface MainPopoutWindowsCtx {
  log: ReturnType<typeof getLogger>;
  webContentsToWindowId: Map<number, string>;
  webglDisabled: boolean;
  isDev: boolean;
  rendererUrl: string;
  isRendererOrigin: (target: string) => boolean;
}

export function createMainPopoutWindows(ctx: MainPopoutWindowsCtx) {
  const { log, webContentsToWindowId, webglDisabled, isDev, rendererUrl, isRendererOrigin } = ctx;

  const diffPopoutPayloads = new Map<number, DiffPopoutPayload>();
  const diffPopoutWindows = new Set<BrowserWindow>();

  const filePopoutPayloads = new Map<number, FilePopoutPayload>();
  const jiraIssuePopoutsByKey = new Map<string, JiraIssuePopout>();
  const jiraIssuePopoutsByWebContentsId = new Map<number, JiraIssuePopout>();
  const notePopoutsByKey = new Map<string, NotePopout>();
  const notePopoutsByWebContentsId = new Map<number, NotePopout>();

  /**
   * Lightweight secondary window that renders just the Monaco diff for a
   * single payload. It loads its own `popout.html` entry (Vue + Monaco only),
   * not the full app, so it opens without the splash screen. Useful for
   * parking a diff on a second monitor while you keep navigating in the main
   * window.
   */
  function createPopoutWindow<T>(opts: {
    kind: "diff" | "file";
    title: string;
    payload: T;
    payloads: Map<number, T>;
  }): BrowserWindow {
    const { kind, payload, payloads } = opts;
    const windowIconPath =
      process.platform === "win32"
        ? path.join(app.getAppPath(), "assets", "icon.ico")
        : path.join(app.getAppPath(), "assets", "icon.png");
    const win = new BrowserWindow({
      width: 1280,
      height: 900,
      minWidth: 640,
      minHeight: 360,
      title: opts.title,
      icon: windowIconPath,
      // nativeTheme.themeSource follows the app theme setting; the page itself applies it
      // from prefers-color-scheme (popout-theme.js).
      backgroundColor: nativeTheme.shouldUseDarkColors ? APP_CONFIG.electron.backgroundColor : "#f6f7f9",
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(app.getAppPath(), "dist-electron", "electron", "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
        additionalArguments: [...(webglDisabled ? ["--strideterm-disable-webgl"] : []), `--strideterm-popout=${kind}`],
      },
    });

    const webContentsId = win.webContents.id;
    payloads.set(webContentsId, payload);
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => {
      payloads.delete(webContentsId);
    });

    // Navigation safety: same guard as the main window — the popout must
    // stay on the renderer origin.
    win.webContents.on("will-navigate", (event, url) => {
      if (!isRendererOrigin(url)) {
        log.warn("blocked popout navigation away from renderer origin", { url: url.slice(0, 200) });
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
        void import("electron").then(({ shell }) => shell.openExternal(parsed.toString()));
      }
      return { action: "deny" };
    });

    const distPopoutPath = path.join(app.getAppPath(), "dist", "popout.html");
    const hash = kind === "file" ? "file" : "";
    const popoutDevUrl = new URL("popout.html", rendererUrl).href + (hash ? `#${hash}` : "");
    if (isDev) {
      // Same fallback as createWindow: if the Vite dev URL refuses to load
      // (process not running yet, port conflict, …) the popout window would
      // sit on a blank page forever. Catch did-fail-load and recover with
      // the prod dist build.
      let fellBackToDist = false;
      win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame || fellBackToDist || validatedUrl !== popoutDevUrl) return;
        fellBackToDist = true;
        log.warn("popout: dev renderer failed, falling back to dist", { kind, errorCode, errorDescription });
        win.loadFile(distPopoutPath, hash ? { hash } : undefined);
      });
      win.loadURL(popoutDevUrl);
    } else {
      win.loadFile(distPopoutPath, hash ? { hash } : undefined);
    }
    log.info("popout window created", { kind, webContentsId, title: opts.title });
    return win;
  }

  function createDiffPopoutWindow(payload: DiffPopoutPayload): BrowserWindow {
    const win = createPopoutWindow({
      kind: "diff",
      title: payload.title || "Diff",
      payload,
      payloads: diffPopoutPayloads,
    });
    diffPopoutWindows.add(win);
    win.on("closed", () => diffPopoutWindows.delete(win));
    return win;
  }

  function createFilePopoutWindow(payload: FilePopoutPayload): BrowserWindow {
    const win = createPopoutWindow({ kind: "file", title: payload.name, payload, payloads: filePopoutPayloads });
    // The renderer's beforeunload sets returnValue while the buffer is dirty; Electron then
    // emits will-prevent-unload instead of showing anything. preventDefault() lets the close go on.
    win.webContents.on("will-prevent-unload", (event) => {
      const choice = dialog.showMessageBoxSync(win, {
        type: "warning",
        buttons: ["Discard", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        title: "Unsaved changes",
        message: `Discard unsaved changes to ${payload.name}?`,
      });
      if (choice === 0) event.preventDefault();
    });
    return win;
  }

  function jiraIssuePopoutKey(target: JiraIssuePopoutTarget): string {
    return [target.profileId, target.ref.connectionId, target.ref.issueId].join("|");
  }

  function closeJiraIssuePopoutsOf(openerWindowId: string): void {
    for (const popout of [...jiraIssuePopoutsByKey.values()]) {
      if (popout.target.openerWindowId !== openerWindowId || popout.win.isDestroyed()) continue;
      popout.win.close();
    }
  }

  function broadcastToJiraIssuePopouts(channel: string, payload: unknown): void {
    for (const { win } of jiraIssuePopoutsByKey.values()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(channel, payload);
      } catch (error: unknown) {
        const err = error as { code?: string; message?: string };
        if (err?.code === "EPIPE" || err?.message?.includes("EPIPE")) continue;
        throw error;
      }
    }
  }

  /** One window per issue: asking again for an open one brings it forward. */
  function openJiraIssuePopoutWindow(target: JiraIssuePopoutTarget): { focused: boolean } {
    const key = jiraIssuePopoutKey(target);
    const existing = jiraIssuePopoutsByKey.get(key);
    if (existing && !existing.win.isDestroyed()) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return { focused: true };
    }
    const windowIconPath =
      process.platform === "win32"
        ? path.join(app.getAppPath(), "assets", "icon.ico")
        : path.join(app.getAppPath(), "assets", "icon.png");
    const win = new BrowserWindow({
      width: 1100,
      height: 860,
      minWidth: 520,
      minHeight: 400,
      title: target.summary ? `${target.ref.issueKey} · ${target.summary}` : target.ref.issueKey,
      icon: windowIconPath,
      backgroundColor: nativeTheme.shouldUseDarkColors ? APP_CONFIG.electron.backgroundColor : "#f6f7f9",
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(app.getAppPath(), "dist-electron", "electron", "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
        additionalArguments: [
          ...(webglDisabled ? ["--strideterm-disable-webgl"] : []),
          "--strideterm-popout=jira-issue",
          `--strideterm-window-id=${target.openerWindowId}`,
        ],
      },
    });
    const webContentsId = win.webContents.id;
    const popout: JiraIssuePopout = { win, target, webContentsId };
    jiraIssuePopoutsByKey.set(key, popout);
    jiraIssuePopoutsByWebContentsId.set(webContentsId, popout);
    webContentsToWindowId.set(webContentsId, target.openerWindowId);
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => {
      if (jiraIssuePopoutsByKey.get(key) === popout) jiraIssuePopoutsByKey.delete(key);
      jiraIssuePopoutsByWebContentsId.delete(webContentsId);
      webContentsToWindowId.delete(webContentsId);
    });
    win.webContents.on("will-navigate", (event, url) => {
      if (!isRendererOrigin(url)) {
        log.warn("blocked jira-popout navigation away from renderer origin", { url: url.slice(0, 200) });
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
        void import("electron").then(({ shell }) => shell.openExternal(parsed.toString()));
      } else {
        log.warn("blocked openExternal for non-http(s) protocol", { protocol: parsed.protocol });
      }
      return { action: "deny" };
    });

    const distJiraPopoutPath = path.join(app.getAppPath(), "dist", "jira-popout.html");
    const jiraPopoutDevUrl = new URL("jira-popout.html", rendererUrl).href;
    if (isDev) {
      let fellBackToDist = false;
      win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame || fellBackToDist || validatedUrl !== jiraPopoutDevUrl) return;
        fellBackToDist = true;
        log.warn("jira-popout: dev renderer failed, falling back to dist", { errorCode, errorDescription });
        win.loadFile(distJiraPopoutPath);
      });
      win.loadURL(jiraPopoutDevUrl);
    } else {
      win.loadFile(distJiraPopoutPath);
    }
    log.info("jira-popout window created", {
      webContentsId,
      openerWindowId: target.openerWindowId,
      profileId: target.profileId,
      issueKey: target.ref.issueKey,
    });
    return { focused: false };
  }

  function closeNotePopoutsOf(openerWindowId: string): void {
    for (const popout of [...notePopoutsByKey.values()]) {
      if (popout.openerWindowId !== openerWindowId || popout.win.isDestroyed()) continue;
      popout.win.close();
    }
  }

  function broadcastToNotePopouts(channel: string, payload: unknown): void {
    for (const { win } of notePopoutsByKey.values()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(channel, payload);
      } catch (error: unknown) {
        const err = error as { code?: string; message?: string };
        if (err?.code === "EPIPE" || err?.message?.includes("EPIPE")) continue;
        throw error;
      }
    }
  }

  /** One window per note: asking again for an open one brings it forward. */
  function openNotePopoutWindow(target: NotePopoutTarget, openerWindowId: string): { focused: boolean } {
    const key = notePopoutKey(target);
    const existing = notePopoutsByKey.get(key);
    if (existing && !existing.win.isDestroyed()) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return { focused: true };
    }
    const windowIconPath =
      process.platform === "win32"
        ? path.join(app.getAppPath(), "assets", "icon.ico")
        : path.join(app.getAppPath(), "assets", "icon.png");
    const win = new BrowserWindow({
      width: 560,
      height: 520,
      minWidth: 320,
      minHeight: 240,
      title: "Note",
      icon: windowIconPath,
      backgroundColor: nativeTheme.shouldUseDarkColors ? APP_CONFIG.electron.backgroundColor : "#f6f7f9",
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(app.getAppPath(), "dist-electron", "electron", "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
        additionalArguments: [
          ...(webglDisabled ? ["--strideterm-disable-webgl"] : []),
          "--strideterm-popout=note",
          `--strideterm-window-id=${openerWindowId}`,
        ],
      },
    });
    const webContentsId = win.webContents.id;
    const popout: NotePopout = { win, target, openerWindowId };
    notePopoutsByKey.set(key, popout);
    notePopoutsByWebContentsId.set(webContentsId, popout);
    webContentsToWindowId.set(webContentsId, openerWindowId);
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => {
      if (notePopoutsByKey.get(key) === popout) notePopoutsByKey.delete(key);
      notePopoutsByWebContentsId.delete(webContentsId);
      webContentsToWindowId.delete(webContentsId);
    });
    win.webContents.on("will-navigate", (event, url) => {
      if (!isRendererOrigin(url)) {
        log.warn("blocked note-popout navigation away from renderer origin", { url: url.slice(0, 200) });
        event.preventDefault();
      }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const distNotePopoutPath = path.join(app.getAppPath(), "dist", "note-popout.html");
    const notePopoutDevUrl = new URL("note-popout.html", rendererUrl).href;
    if (isDev) {
      let fellBackToDist = false;
      win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame || fellBackToDist || validatedUrl !== notePopoutDevUrl) return;
        fellBackToDist = true;
        log.warn("note-popout: dev renderer failed, falling back to dist", { errorCode, errorDescription });
        win.loadFile(distNotePopoutPath);
      });
      win.loadURL(notePopoutDevUrl);
    } else {
      win.loadFile(distNotePopoutPath);
    }
    log.info("note-popout window created", { webContentsId, openerWindowId, kind: target.kind });
    return { focused: false };
  }

  function closeUsageHistoryWindowOf(openerWindowId: string): void {
    if (
      mainState.usageHistoryWindow?.openerWindowId !== openerWindowId ||
      mainState.usageHistoryWindow.win.isDestroyed()
    )
      return;
    mainState.usageHistoryWindow.win.close();
  }

  /** One window for the whole app: asking again brings it forward. */
  function openUsageHistoryWindow(openerWindowId: string): { focused: boolean } {
    const existing = mainState.usageHistoryWindow;
    if (existing && !existing.win.isDestroyed()) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return { focused: true };
    }
    const windowIconPath =
      process.platform === "win32"
        ? path.join(app.getAppPath(), "assets", "icon.ico")
        : path.join(app.getAppPath(), "assets", "icon.png");
    const win = new BrowserWindow({
      width: 1100,
      height: 720,
      minWidth: 640,
      minHeight: 420,
      title: "Usage history",
      icon: windowIconPath,
      backgroundColor: nativeTheme.shouldUseDarkColors ? APP_CONFIG.electron.backgroundColor : "#f6f7f9",
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(app.getAppPath(), "dist-electron", "electron", "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
        additionalArguments: [
          ...(webglDisabled ? ["--strideterm-disable-webgl"] : []),
          "--strideterm-popout=usage-history",
          `--strideterm-window-id=${openerWindowId}`,
        ],
      },
    });
    const webContentsId = win.webContents.id;
    const entry: UsageHistoryWindow = { win, openerWindowId };
    mainState.usageHistoryWindow = entry;
    webContentsToWindowId.set(webContentsId, openerWindowId);
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => {
      if (mainState.usageHistoryWindow === entry) mainState.usageHistoryWindow = null;
      webContentsToWindowId.delete(webContentsId);
    });
    win.webContents.on("will-navigate", (event, url) => {
      if (!isRendererOrigin(url)) {
        log.warn("blocked usage-history navigation away from renderer origin", { url: url.slice(0, 200) });
        event.preventDefault();
      }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const distUsageHistoryPath = path.join(app.getAppPath(), "dist", "usage-history.html");
    const usageHistoryDevUrl = new URL("usage-history.html", rendererUrl).href;
    if (isDev) {
      let fellBackToDist = false;
      win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame || fellBackToDist || validatedUrl !== usageHistoryDevUrl) return;
        fellBackToDist = true;
        log.warn("usage-history: dev renderer failed, falling back to dist", { errorCode, errorDescription });
        win.loadFile(distUsageHistoryPath);
      });
      win.loadURL(usageHistoryDevUrl);
    } else {
      win.loadFile(distUsageHistoryPath);
    }
    log.info("usage-history window created", { webContentsId, openerWindowId });
    return { focused: false };
  }

  return {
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
  };
}
