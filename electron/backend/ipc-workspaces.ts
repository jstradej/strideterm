import { type ipcMain, BrowserWindow, Notification, app } from "electron";
import { join } from "node:path";
import { type Runtime } from "./ipc-support.js";
import {
  saveInstallationNoteSchema,
  saveSidebarNoteSchema,
  sidebarNotesScopeSchema,
  undoInstallationNoteSchema,
  undoSidebarNoteSchema,
  deleteSidebarNoteSchema,
  setSidebarNoteColorSchema,
} from "../shared/sidebar-notes.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  workspaceSchema,
  workspaceUIStateSchema,
  projectSchema,
  profileSchema,
  workspaceReorderSchema,
  attentionSyncSchema,
  notificationShowSchema,
  workspaceIdSchema,
  gitHubReviewCleanupSchema,
  workspaceDeleteOptionsSchema,
  workspaceGridEnableSchema,
  workspaceGridSetLayoutSchema,
  workspaceGridSetCellSchema,
  workspaceGridSwapCellsSchema,
} from "./ipc-schemas.js";
import { shouldShowSystemNotification } from "./notifications/system-notification-dedupe.js";

export interface WorkspaceIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
  reportWindowInbox: ((windowId: string, inbox: { profileId: string; count: number }) => void) | undefined;
}

export function registerWorkspaceIpc(ctx: WorkspaceIpcCtx): void {
  const { runtime, handle, getWindowIdByWebContentsId, reportWindowInbox } = ctx;

  handle("workspace:activate", async (event, workspaceId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "workspace:activate" }, () =>
      windowId ? runtime.activateWorkspaceInWindow(workspaceId, windowId) : runtime.activateWorkspace(workspaceId),
    );
  });
  handle("project:activate", async (event, projectId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:activate" }, () =>
      windowId ? runtime.activateWorkspaceInWindow(projectId, windowId) : runtime.activateProject(projectId),
    );
  });
  function sidebarNotesWindowId(webContentsId: number): string {
    const windowId = getWindowIdByWebContentsId?.(webContentsId);
    if (!windowId) throw new Error("Notes require an owning window.");
    return windowId;
  }
  handle("sidebar-notes:list", (event, scope) =>
    runtime.listSidebarNotes(
      validateIpc(sidebarNotesScopeSchema, scope, "sidebar-notes:list"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:save", (event, note) =>
    runtime.saveSidebarNote(
      validateIpc(saveSidebarNoteSchema, note, "sidebar-notes:save"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:installation:get", () => runtime.getInstallationNote());
  handle("sidebar-notes:installation:save", (_event, note) =>
    runtime.saveInstallationNote(validateIpc(saveInstallationNoteSchema, note, "sidebar-notes:installation:save")),
  );
  handle("sidebar-notes:installation:undo", (_event, note) =>
    runtime.undoInstallationNote(validateIpc(undoInstallationNoteSchema, note, "sidebar-notes:installation:undo")),
  );
  handle("sidebar-notes:undo", (event, note) =>
    runtime.undoSidebarNote(
      validateIpc(undoSidebarNoteSchema, note, "sidebar-notes:undo"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:delete", (event, note) =>
    runtime.deleteSidebarNote(
      validateIpc(deleteSidebarNoteSchema, note, "sidebar-notes:delete"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:set-color", (event, note) =>
    runtime.setSidebarNoteColor(
      validateIpc(setSidebarNoteColorSchema, note, "sidebar-notes:set-color"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("workspace:save", async (event, workspace) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace:save" }, () =>
      runtime.saveWorkspace(validateIpc(workspaceSchema, workspace, "workspace:save"), windowId),
    );
  });
  handle("project:save", async (event, project) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:save" }, () =>
      runtime.saveProject(validateIpc(projectSchema, project, "project:save"), windowId),
    );
  });
  handle("workspace:github-review-cleanup", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    const { workspaceId, confirmation } = validateIpc(
      gitHubReviewCleanupSchema,
      payload,
      "workspace:github-review-cleanup",
    );
    return withOperationPromise({ workspaceId, opId: "workspace:github-review-cleanup" }, () =>
      runtime.cleanupGitHubReviewWorktree(workspaceId, confirmation, windowId),
    );
  });
  handle("workspace:delete", async (event, workspaceId, options) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const validId = validateIpc(workspaceIdSchema, workspaceId, "workspace:delete.workspaceId");
    const validOpts = validateIpc(workspaceDeleteOptionsSchema, options ?? {}, "workspace:delete.options");
    return withOperationPromise({ workspaceId: validId, opId: "workspace:delete" }, () =>
      runtime.deleteWorkspace(validId, validOpts, windowId),
    );
  });
  handle("project:delete", async (event, projectId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:delete" }, () => runtime.deleteProject(projectId, {}, windowId));
  });
  handle("workspace:reorder", async (event, workspaceIds) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace:reorder" }, () =>
      runtime.reorderWorkspaces(validateIpc(workspaceReorderSchema, workspaceIds, "workspace:reorder"), windowId),
    );
  });
  handle("project:reorder", async (event, projectIds) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:reorder" }, () =>
      runtime.reorderProjects(validateIpc(workspaceReorderSchema, projectIds, "project:reorder"), windowId),
    );
  });

  handle("session:activate", async (event, sessionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "session:activate" }, () =>
      windowId ? runtime.activateSessionInWindow(sessionId, windowId) : runtime.activateSession(sessionId),
    );
  });
  handle("workspace:set-ui-state", async (event, workspaceId, uiState) =>
    withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "workspace:set-ui-state" }, async () => {
      const parsed = validateIpc(workspaceUIStateSchema, { workspaceId, uiState }, "workspace:set-ui-state");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      return runtime.setWorkspaceUIState(parsed.workspaceId, parsed.uiState, windowId);
    }),
  );
  handle("workspace-grid:enable", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:enable" }, () => {
      const parsed = validateIpc(workspaceGridEnableSchema, payload, "workspace-grid:enable");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).enableWorkspaceGrid(parsed.layout, parsed.workspaceIds, windowId);
    }),
  );
  handle("workspace-grid:disable", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace-grid:disable" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (runtime as any).disableWorkspaceGrid(windowId),
    );
  });
  handle("workspace-grid:set-layout", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:set-layout" }, () => {
      const parsed = validateIpc(workspaceGridSetLayoutSchema, payload, "workspace-grid:set-layout");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).setGridLayout(parsed.layout, windowId);
    }),
  );
  handle("workspace-grid:set-cell", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:set-cell" }, () => {
      const parsed = validateIpc(workspaceGridSetCellSchema, payload, "workspace-grid:set-cell");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).setGridCell(parsed.cellIndex, parsed.workspaceId, windowId);
    }),
  );
  handle("workspace-grid:swap-cells", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:swap-cells" }, () => {
      const parsed = validateIpc(workspaceGridSwapCellsSchema, payload, "workspace-grid:swap-cells");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).swapGridCells(parsed.a, parsed.b, windowId);
    }),
  );
  handle("attention:sync", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:sync" }, () => {
      const { inbox, ...visibility } = validateIpc(attentionSyncSchema, payload || {}, "attention:sync");
      if (inbox && windowId) reportWindowInbox?.(windowId, inbox);
      return runtime.syncAttentionContext({ ...visibility, windowId: windowId || null });
    });
  });
  handle("attention:clear-all", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:clear-all" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (runtime as any).clearAllAttention(windowId || null),
    );
  });
  handle("attention:clear-session", async (event, sessionId, options) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:clear-session" }, () =>
      runtime.clearAlertForSession(String(sessionId || ""), {
        dismissed: options?.dismissed === true,
        expectedAlertId: typeof options?.expectedAlertId === "string" ? options.expectedAlertId : undefined,
        windowId: windowId || null,
      }),
    );
  });
  handle("notifications:metrics", async () =>
    withOperationPromise({ opId: "notifications:metrics" }, () => runtime.getNotificationMetrics()),
  );
  handle("profile:save", async (_event, profile) =>
    withOperationPromise({ opId: "profile:save" }, () =>
      runtime.saveProfile(validateIpc(profileSchema, profile, "profile:save")),
    ),
  );
  handle("profile:delete", async (_event, profileId, options) =>
    withOperationPromise({ opId: "profile:delete" }, () =>
      runtime.deleteProfile(profileId, options && typeof options === "object" ? options : {}),
    ),
  );
  handle("profile:activate", async (event, profileId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "profile:activate" }, () =>
      runtime.activateProfileInWindow(profileId, windowId),
    );
  });

  handle("notification:show-system", async (event, payload) =>
    withOperationPromise({ opId: "notification:show-system" }, async () => {
      if (!Notification.isSupported()) return;
      const validated = validateIpc(notificationShowSchema, payload || {}, "notification:show-system");
      // App-level dedupe: multiple unfocused windows of the same profile fire
      // this for the same alert — only the first popup within the window wins.
      // In-app toasts stay per-window; only the OS popup is deduped.
      if (!shouldShowSystemNotification(validated.dedupeKey || "")) return;
      const urgent = validated.urgency === "urgent" || validated.requireInteraction === true;
      // Route click/flash back to the WINDOW THAT FIRED the notification.
      // Using BrowserWindow.getAllWindows()[0] (the previous behavior) sent
      // the user to whatever window happened to be first in the registry,
      // which in multi-window setups silently jumped them out of the
      // profile they were working in.
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const notif = new Notification({
        title: validated.title || "strIDEterm",
        body: validated.body || "",
        icon: join(app.getAppPath(), "assets", "icon.png"),
        // Windows/macOS honor `urgency`; Linux uses `urgency: "critical"`
        urgency: urgent ? "critical" : "normal",
        // On platforms that support it (macOS, some Linux), keeps the
        // notification visible until the user acts on it.
        timeoutType: urgent ? "never" : "default",
      });
      notif.on("click", () => {
        const win = senderWindow && !senderWindow.isDestroyed() ? senderWindow : BrowserWindow.getAllWindows()[0];
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
          if (senderWindow && win === senderWindow && validated.sessionId && !win.webContents.isDestroyed()) {
            win.webContents.send("notification:open-session", validated.sessionId, validated.dedupeKey);
          }
        }
      });
      notif.show();
      // Extra attention for urgent: flash taskbar until the window gets focus.
      if (urgent) {
        const win = senderWindow && !senderWindow.isDestroyed() ? senderWindow : BrowserWindow.getAllWindows()[0];
        if (win && !win.isFocused() && typeof win.flashFrame === "function") {
          win.flashFrame(true);
        }
      }
    }),
  );
}
