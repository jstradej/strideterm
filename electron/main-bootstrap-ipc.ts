import { ipcMain } from "electron";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { registerDeferredSshIpcHandlers } from "./backend/ssh-bootstrap-ipc.js";
import { createDefaultState, normalizeState } from "./backend/default-state.js";
import { APP_CONFIG, resolveRemoteAccessPort } from "../config/app-config.js";
import type { WindowBackend } from "./shared/peers.js";
import { sidebarNotesScopeSchema } from "./shared/sidebar-notes.js";
import { validateIpc } from "./backend/ipc-schemas.js";
import { answerWindowBackendDuringBoot } from "./shared/window-backend-bootstrap.js";
import type { detectAppDistribution } from "./shared/app-distribution.js";
import type { RuntimeState } from "./main-state.js";

interface Panel {
  id?: string;
  title?: string;
  command?: string;
  launch?: unknown;
  startup?: unknown;
}

interface Workspace {
  id: string;
  panels?: Panel[];
  activePanelId?: string;
}

export interface AppState {
  workspaces?: Workspace[];
  activeWorkspaceId?: string;
  activeProjectId?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  settings?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  profiles?: any[];
}

export interface MainBootstrapIpcCtx {
  runtimeState: RuntimeState;
  webContentsToWindowId: Map<number, string>;
  bootPeerWindowIds: Set<string>;
  packageVersion: string;
  appDistribution: ReturnType<typeof detectAppDistribution>;
  userDataPath: string;
  emitToRenderer: (channel: string, payload: unknown) => void;
  handleIpc: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  ipcRegistered: Promise<void>;
}

export function createMainBootstrapIpc(ctx: MainBootstrapIpcCtx) {
  const {
    runtimeState,
    webContentsToWindowId,
    bootPeerWindowIds,
    packageVersion,
    appDistribution,
    userDataPath,
    emitToRenderer,
    handleIpc,
    ipcRegistered,
  } = ctx;

  let disposeDeferredSshIpcHandlers: (() => void) | null = null;

  function isBrowserPanel(panel: Panel = {}): boolean {
    return /^https?:\/\//i.test(String(panel.command || "").trim());
  }

  function createBootstrapWorkspacePayload(appState: AppState): Record<string, unknown> | null {
    const workspace = (appState.workspaces || []).find((entry) => entry.id === appState.activeWorkspaceId) || null;
    if (!workspace) {
      return null;
    }

    return {
      workspace,
      project: workspace,
      sessions: (workspace.panels || [])
        .filter((panel) => !isBrowserPanel(panel))
        .map((panel) => ({
          sessionId: `${workspace.id}:${panel.id}`,
          panelId: panel.id,
          title: panel.title,
          command: panel.command,
          launch: panel.launch,
          startup: panel.startup,
          status: "idle",
        })),
    };
  }

  function updateBootstrapWorkspaceSelection(
    workspaceId: string,
    { sessionId = "" }: { sessionId?: string } = {},
  ): Record<string, unknown> | null {
    if (!runtimeState.bootstrapPayload?.appState) {
      return null;
    }

    const appState = runtimeState.bootstrapPayload.appState as AppState;
    const workspace = (appState.workspaces || []).find((entry) => entry.id === workspaceId) || null;
    if (!workspace) {
      return null;
    }

    appState.activeWorkspaceId = workspaceId;
    appState.activeProjectId = workspaceId;
    runtimeState.desiredWorkspaceId = workspaceId;
    runtimeState.desiredSessionId = sessionId || "";

    if (sessionId) {
      const panelId = String(sessionId).split(":").slice(1).join(":");
      if (panelId && (workspace.panels || []).some((panel) => panel.id === panelId)) {
        workspace.activePanelId = panelId;
      }
    }

    runtimeState.bootstrapPayload = {
      ...runtimeState.bootstrapPayload,
      appState,
      workspace: createBootstrapWorkspacePayload(appState),
    };
    return runtimeState.bootstrapPayload as Record<string, unknown>;
  }

  async function invokeRuntimeMethod(methodName: string, ...args: unknown[]): Promise<unknown> {
    await runtimeState.runtimeReady;
    if (!runtimeState.runtime || typeof runtimeState.runtime[methodName] !== "function") {
      throw new Error(`Runtime method '${methodName}' is not available.`);
    }
    return runtimeState.runtime[methodName](...args);
  }

  function registerBootstrapIpcHandlers(): void {
    handleIpc("state:get", async () => {
      if (runtimeState.runtimeInteractive && runtimeState.runtime) {
        return runtimeState.runtime.getInitialState();
      }
      return loadBootstrapPayload();
    });
    handleIpc("workspace:activate", async (_event, workspaceId: string) => {
      if (runtimeState.runtimeInteractive && runtimeState.runtime) {
        return invokeRuntimeMethod("activateWorkspace", workspaceId);
      }
      await loadBootstrapPayload();
      const payload = updateBootstrapWorkspaceSelection(workspaceId);
      if (payload) {
        emitToRenderer("state:updated", payload);
        return payload;
      }
      return runtimeState.bootstrapPayload;
    });
    handleIpc("project:activate", async (_event, projectId: string) => {
      if (runtimeState.runtimeInteractive && runtimeState.runtime) {
        return invokeRuntimeMethod("activateProject", projectId);
      }
      await loadBootstrapPayload();
      const payload = updateBootstrapWorkspaceSelection(projectId);
      if (payload) {
        emitToRenderer("state:updated", payload);
        return payload;
      }
      return runtimeState.bootstrapPayload;
    });
    handleIpc("session:activate", async (_event, sessionId: string) => {
      if (runtimeState.runtimeInteractive && runtimeState.runtime) {
        return invokeRuntimeMethod("activateSession", sessionId);
      }
      await loadBootstrapPayload();
      const workspaceId = String(sessionId || "").split(":")[0] || "";
      const payload = updateBootstrapWorkspaceSelection(workspaceId, { sessionId });
      if (payload) {
        emitToRenderer("state:updated", payload);
        return payload;
      }
      return runtimeState.bootstrapPayload;
    });
    handleIpc("attention:sync", async (_event, payload) => {
      if (runtimeState.runtimeInteractive && runtimeState.runtime) {
        return invokeRuntimeMethod("syncAttentionContext", payload);
      }
      return runtimeState.bootstrapPayload || (await loadBootstrapPayload());
    });
    // SSH screens can trigger RPCs before createRuntime() finishes during a
    // restored-window startup. Defer ordinary SSH requests until runtimeReady;
    // owner-bound test, transfer, auth, and host-key handlers stay in registerIpc.
    disposeDeferredSshIpcHandlers = registerDeferredSshIpcHandlers(
      { handle: handleIpc, removeHandler: (channel) => ipcMain.removeHandler(channel) },
      invokeRuntimeMethod,
    );
    // The renderer asks which isolated tabs are waiting for a network decision as soon as it mounts, which on a slow
    // start is before createRuntime() has finished. Answer once the runtime is there instead of "No handler registered".
    handleIpc("sandbox:requests", () => invokeRuntimeMethod("sandboxListPending"));
    // The notes panel loads its notes on mount, so the same applies to it.
    handleIpc("sidebar-notes:list", (event, scope) => {
      const windowId = webContentsToWindowId.get(event.sender.id);
      if (!windowId) throw new Error("Notes require an owning window.");
      return invokeRuntimeMethod(
        "listSidebarNotes",
        validateIpc(sidebarNotesScopeSchema, scope, "sidebar-notes:list"),
        windowId,
      );
    });
    handleIpc("sidebar-notes:installation:get", () => invokeRuntimeMethod("getInstallationNote"));
    handleIpc("window:get-backend", (event) =>
      answerWindowBackendDuringBoot({
        isBootPeerWindow: bootPeerWindowIds.has(webContentsToWindowId.get(event.sender.id) ?? ""),
        ipcReady: ipcRegistered,
        getBackend: () =>
          runtimeState.runtime.getWindowBackend(webContentsToWindowId.get(event.sender.id) ?? "") as WindowBackend,
      }),
    );
  }

  function unregisterBootstrapIpcHandlers(): void {
    ipcMain.removeHandler("state:get");
    ipcMain.removeHandler("workspace:activate");
    ipcMain.removeHandler("project:activate");
    ipcMain.removeHandler("session:activate");
    ipcMain.removeHandler("attention:sync");
    ipcMain.removeHandler("sandbox:requests");
    ipcMain.removeHandler("sidebar-notes:list");
    ipcMain.removeHandler("sidebar-notes:installation:get");
    ipcMain.removeHandler("window:get-backend");
    disposeDeferredSshIpcHandlers?.();
    disposeDeferredSshIpcHandlers = null;
  }

  async function loadBootstrapPayload(): Promise<Record<string, unknown>> {
    if (runtimeState.bootstrapPayload) {
      return runtimeState.bootstrapPayload as Promise<Record<string, unknown>>;
    }

    runtimeState.bootstrapPayload = (async () => {
      // MUST use userDataPath — hardcoding ~/.strideterm here was the root cause
      // of dev instances ("dev.ps1" / --data-dir) briefly showing prod workspaces
      // in the renderer before the runtime came up.
      const statePath = path.join(userDataPath, "strideterm-state.json");
      let appState: AppState = createDefaultState() as AppState;

      try {
        const raw = await readFile(statePath, "utf8");
        if (raw.trim()) {
          appState = normalizeState(JSON.parse(raw)) as AppState;
        }
      } catch {
        // Fall back to defaults when the state file is missing or temporarily unreadable.
      }

      const activeWorkspace = createBootstrapWorkspacePayload(appState);
      return {
        meta: {
          appVersion: packageVersion,
          repositoryUrl: APP_CONFIG.app.repositoryUrl,
          distribution: appDistribution,
          microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
          bootstrap: true,
          platform: process.platform,
        },
        appState,
        workspace: activeWorkspace,
        attention: {
          byWorkspace: {},
          byProject: {},
          activeWorkspace: null,
          activeProject: null,
        },
        docker: {
          containers: [],
          projects: [],
        },
        git: {
          workspaces: {},
          activeWorkspace: null,
        },
        // Every review provider gets the same placeholder so the renderer never reads `undefined` before the first state:updated.
        azureDevops: {
          connections: [],
          inbox: {
            needsMyReview: [],
            myPullRequests: [],
            needsAttention: [],
          },
          pullRequests: {},
        },
        github: {
          connections: [],
          inbox: {
            needsMyReview: [],
            myPullRequests: [],
            needsAttention: [],
          },
          pullRequests: {},
        },
        gitlab: {
          connections: [],
          inbox: {
            needsMyReview: [],
            myPullRequests: [],
            needsAttention: [],
          },
          pullRequests: {},
        },
        gitea: {
          connections: [],
          inbox: { needsMyReview: [], myPullRequests: [], needsAttention: [] },
          pullRequests: {},
        },
        reviewBridge: {
          pullRequests: {},
        },
        plugins: [],
        environment: {},
        remoteAccess: {
          enabled: Boolean(appState.settings?.remoteAccess?.enabled),
          host: (appState.settings?.remoteAccess?.host as string | undefined) || "0.0.0.0",
          // The EFFECTIVE port, so Settings shows what is bound rather than what is stored: with
          // STRIDETERM_REMOTE_PORT set they are different numbers, and the one the user needs is this.
          port: resolveRemoteAccessPort(appState.settings?.remoteAccess?.port as number | undefined),
          urls: [],
          tunnel: {
            status: "idle",
            publicUrl: "",
          },
        },
      };
    })();

    return runtimeState.bootstrapPayload as Promise<Record<string, unknown>>;
  }

  return { registerBootstrapIpcHandlers, unregisterBootstrapIpcHandlers };
}
