import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { nextTick } from "vue";
import { flushPromises } from "@vue/test-utils";
import { useAppStore, resolveViewerProfileId } from "./app.js";
import { useNotificationStore } from "./notifications.js";
import { useRemoteDetailsStore } from "./remote-details.js";
import { jiraWorkspaceViewSaveSchema } from "../../electron/backend/ipc-schemas.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

/**
 * Minimal remote transport mock. `isRemote = true` causes the store to read
 * profile / workspace identity from `payload.remoteClient` instead of
 * `payload.appState.windowSlots`.
 */
function makeRemoteTransport(initialPayload: AnyApi) {
  let stateHandler: ((payload: AnyApi) => void) | null = null;
  let connHandler: ((c: AnyApi) => void) | null = null;
  return {
    isRemote: true,
    getState: vi.fn(() => Promise.resolve(initialPayload)),
    onStateUpdated: (fn: (payload: AnyApi) => void) => {
      stateHandler = fn;
    },
    onConnectionState: (fn: (c: AnyApi) => void) => {
      connHandler = fn;
    },
    activateWorkspace: vi.fn(() => Promise.resolve(initialPayload)),
    activateProfile: vi.fn(() => Promise.resolve(initialPayload)),
    activateSession: vi.fn(() => Promise.resolve(initialPayload)),
    // expose for tests that need to push a new payload
    _push: (p: AnyApi) => stateHandler?.(p),
    _connectionState: (c: AnyApi) => connHandler?.(c),
  };
}

function makeElectronTransport(initialPayload: AnyApi) {
  let stateHandler: ((payload: AnyApi) => void) | null = null;
  return {
    isRemote: false,
    getState: vi.fn(() => Promise.resolve(initialPayload)),
    onStateUpdated: (fn: (payload: AnyApi) => void) => {
      stateHandler = fn;
    },
    onConnectionState: vi.fn(),
    activateWorkspace: vi.fn(() => Promise.resolve(initialPayload)),
    activateProfile: vi.fn(() => Promise.resolve(initialPayload)),
    activateSession: vi.fn(() => Promise.resolve(initialPayload)),
    // expose so tests can push interim payloads through the store's broadcast handler
    _push: (p: AnyApi) => stateHandler?.(p),
  };
}

function makeBasePayload(overrides: AnyApi = {}): AnyApi {
  return {
    meta: { appVersion: "0.0.0", platform: "test", repositoryUrl: "", versionCheck: {}, recoveryCandidates: [] },
    appState: {
      activeWorkspaceId: "",
      profiles: [
        { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
        { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
      ],
      workspaces: [
        { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        { id: "ws2", name: "Workspace 2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
      ],
      windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
      settings: {},
      tabTemplates: [],
      ssh: {
        hosts: [],
        keys: [],
        certificates: [],
        knownHosts: {},
        settings: { defaultAgentMode: "inherit", importedSshConfig: false },
      },
    },
    workspace: null,
    attention: { sessions: {}, alerts: [] },
    docker: {
      available: false,
      backend: null,
      contexts: [],
      containers: [],
      lazydocker: { available: false, backend: null, error: "" },
      error: "",
      lastUpdatedAt: null,
    },
    git: { workspaces: {}, activeWorkspace: null, connections: [] },
    azureDevops: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    github: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    reviewBridge: { sessions: {}, enabled: false },
    plugins: [],
    environment: {},
    remoteAccess: { enabled: false, host: "", port: 0, tunnel: { active: false, url: null, error: null } },
    taskRunner: {},
    ...overrides,
  };
}

function makeRemotePanelPayload(activePanelId = "panel-one"): AnyApi {
  const workspace = {
    id: "ws-panels",
    name: "Panels",
    profileId: "p1",
    kind: "terminal",
    cwd: "/tmp",
    activePanelId,
    panels: [
      { id: "panel-one", title: "One", command: "" },
      { id: "panel-two", title: "Two", command: "" },
    ],
  };
  return makeBasePayload({
    remoteClient: { id: "sess-panels", profileId: "p1", activeWorkspaceId: workspace.id, activeSessionId: "" },
    appState: {
      activeWorkspaceId: workspace.id,
      profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [workspace.id] }],
      workspaces: [workspace],
      windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: workspace.id, activeSessionId: "" }],
      settings: {},
      tabTemplates: [],
      ssh: {
        hosts: [],
        keys: [],
        certificates: [],
        knownHosts: {},
        settings: { defaultAgentMode: "inherit", importedSshConfig: false },
      },
    },
    workspace: {
      workspace,
      project: workspace,
      sessions: [
        { sessionId: "ws-panels:panel-one", panelId: "panel-one", title: "One", command: "", status: "idle" },
        { sessionId: "ws-panels:panel-two", panelId: "panel-two", title: "Two", command: "", status: "idle" },
      ],
    },
  });
}

function requestRemotePanel(
  panelId: string,
  signal?: AbortSignal,
  onResolve?: (state?: unknown) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    window.dispatchEvent(
      new CustomEvent("strideterm:remote-select-panel", {
        detail: {
          profileId: "p1",
          workspaceId: "ws-panels",
          panelId,
          handled: false,
          signal,
          resolve: (state?: unknown) => {
            onResolve?.(state);
            resolve();
          },
          reject,
        },
      }),
    );
  });
}

describe("useAppStore attachment copies of paired desktops", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("is started on a desktop transport and never on a remote one", () => {
    const desktop = makeElectronTransport(makeBasePayload());
    const desktopFinished = vi.fn();
    Object.assign(desktop, {
      listPeerAttachments: vi.fn(),
      startPeerAttachmentCopy: vi.fn(),
      cancelPeerAttachmentCopy: vi.fn(),
      onPeerAttachmentCopyFinished: desktopFinished,
    });
    useAppStore().init(desktop as AnyApi);
    expect(desktopFinished).toHaveBeenCalledTimes(1);

    setActivePinia(createPinia());
    const remote = makeRemoteTransport(makeBasePayload());
    const remoteFinished = vi.fn();
    Object.assign(remote, { onPeerAttachmentCopyFinished: remoteFinished, onPeerAttachmentCopyProgress: vi.fn() });
    useAppStore().init(remote as AnyApi);
    expect(remoteFinished).not.toHaveBeenCalled();
  });
});

describe("useAppStore mobile connection health bootstrap", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("seeds authorization health at startup and refreshes after a mobile status event", async () => {
    const payload = makeBasePayload();
    const transport = makeElectronTransport(payload);
    const health = {
      running: true,
      connectionState: "connected",
      lastError: null,
      deviceCount: 1,
      pendingInvitation: null,
      pairAuthorization: "denied",
    };
    const handlers: { status?: (status: AnyApi) => void } = {};
    const refreshHealth = vi.fn(async () => ({ health, quota: null }));
    Object.assign(transport, {
      onMobileStatus: (handler: (status: AnyApi) => void) => {
        handlers.status = handler;
      },
      refreshMobileConnectionHealth: refreshHealth,
    });
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.mobileConnectionHealth).toEqual(health);
    expect(refreshHealth).toHaveBeenCalledTimes(1);

    handlers.status?.({ running: true, pairAuthorization: "denied" });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.mobileConnectionHealth).toEqual(health);
    expect(refreshHealth).toHaveBeenCalledTimes(2);
  });
});

describe("useAppStore — remote mode identity", () => {
  beforeEach(() => {
    // Each test gets a fresh Pinia so store state doesn't leak.
    setActivePinia(createPinia());
    // Provide a minimal window.strideterm stub (store reads windowId from it).

    (window as AnyApi).strideterm = { startupFlags: { windowId: "" } };
  });

  it("myActiveProfileId reads remoteClient.profileId in remote mode", async () => {
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    // Wait for getState() promise to resolve and update payload
    await Promise.resolve();
    await Promise.resolve();

    expect(store.myActiveProfileId).toBe("p2");
  });

  it("selects the requested panel when the current remote workspace already shows another panel", async () => {
    const payload = makeRemotePanelPayload();
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await requestRemotePanel("panel-two");

    expect(store.activeViewId).toBe("ws-panels:panel-two");
    expect(transport.activateSession).toHaveBeenCalledWith("ws-panels:panel-two");
  });

  it("selects a terminal hosted in a Files commander by opening its Files tab", async () => {
    const payload = makeRemotePanelPayload();
    payload.workspace.workspace.panels.push(
      { id: "panel-files", title: "Files", command: "__files__", startup: "none" },
      { id: "panel-term", title: "Shell", command: "", hostedBy: "files:panel-files" },
    );
    payload.workspace.sessions.push({
      sessionId: "ws-panels:panel-term",
      panelId: "panel-term",
      title: "Shell",
      command: "",
      status: "idle",
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await requestRemotePanel("panel-term");

    expect(store.activeViewId).toBe("files:panel-files");
    expect(store.hostedTerminalReveal?.panelId).toBe("panel-term");
  });

  it("rejects a remote panel selection that is not in the active workspace", async () => {
    const transport = makeRemoteTransport(makeRemotePanelPayload());
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    await expect(requestRemotePanel("missing-panel")).rejects.toThrow("Target panel is missing: missing-panel");
    expect(store.activeViewId).not.toBe("ws-panels:missing-panel");
  });

  it("rejects failed panel activation on every attempt, including a repeated target", async () => {
    const transport = makeRemoteTransport(makeRemotePanelPayload());
    transport.activateSession.mockRejectedValue(new Error("Session unavailable"));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await expect(requestRemotePanel("panel-two")).rejects.toThrow("Session unavailable");
    await expect(requestRemotePanel("panel-two")).rejects.toThrow("Session unavailable");
    expect(transport.activateSession).toHaveBeenCalledTimes(2);
  });

  it("does not adopt a late panel activation after a newer panel selection", async () => {
    const transport = makeRemoteTransport(makeRemotePanelPayload());
    let resolvePanelOne!: (payload: AnyApi) => void;
    let resolvePanelTwo!: (payload: AnyApi) => void;
    (transport.activateSession as AnyApi).mockImplementation((sessionId: string) => {
      return new Promise((resolve) => {
        if (sessionId.endsWith("panel-one")) resolvePanelOne = resolve;
        else resolvePanelTwo = resolve;
      });
    });
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    const panelOneController = new AbortController();
    const resolvedStates: unknown[] = [];
    const panelOne = requestRemotePanel("panel-one", panelOneController.signal, (state) =>
      resolvedStates.push(state),
    ).catch((error) => error);
    await nextTick();
    expect(transport.activateSession).toHaveBeenCalledWith("ws-panels:panel-one");

    panelOneController.abort();
    const panelTwo = requestRemotePanel("panel-two", undefined, (state) => resolvedStates.push(state));
    await nextTick();
    expect(transport.activateSession).toHaveBeenCalledWith("ws-panels:panel-two");

    resolvePanelTwo(makeRemotePanelPayload("panel-two"));
    await panelTwo;
    resolvePanelOne(makeRemotePanelPayload("panel-one"));
    await expect(panelOne).resolves.toMatchObject({ message: /superseded/ });

    expect(store.activeViewId).toBe("ws-panels:panel-two");
    expect((store as AnyApi).payload.workspace.workspace.activePanelId).toBe("panel-two");
    expect(resolvedStates).toHaveLength(1);
    expect((resolvedStates[0] as AnyApi).workspace.workspace.activePanelId).toBe("panel-two");
  });

  it("clears an older pending view when a newer panel selection fails before activation", async () => {
    const transport = makeRemoteTransport(makeRemotePanelPayload());
    let rejectActivation!: (error: Error) => void;
    transport.activateSession = vi.fn(() => new Promise((_resolve, reject) => (rejectActivation = reject)));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    const oldActivation = store.activateView("ws-panels:panel-two");
    expect((store as AnyApi).pendingViewActivationId).toBe("ws-panels:panel-two");

    await expect(requestRemotePanel("missing-panel")).rejects.toThrow("Target panel is missing");
    expect((store as AnyApi).pendingViewActivationId).toBe("");

    rejectActivation(new Error("Old activation failed"));
    await oldActivation;
    expect((store as AnyApi).pendingViewActivationId).toBe("");
  });

  it("selects a panel after a cold renderer receives the replayed remote payload", async () => {
    const coldPayload = makeBasePayload();
    const transport = makeRemoteTransport(coldPayload);
    transport.activateSession.mockResolvedValue(makeRemotePanelPayload("panel-two"));
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    transport._push(makeRemotePanelPayload());
    await nextTick();
    await requestRemotePanel("panel-two");

    expect(store.activeViewId).toBe("ws-panels:panel-two");
  });

  it("keeps a cold panel request pending until the scoped workspace details are ready", async () => {
    const transport = makeRemoteTransport(makeBasePayload());
    transport.activateSession.mockResolvedValue(makeRemotePanelPayload("panel-two"));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    let settled = false;
    const selection = requestRemotePanel("panel-two").finally(() => {
      settled = true;
    });
    await nextTick();
    expect(settled).toBe(false);
    expect(transport.activateSession).not.toHaveBeenCalled();

    transport._push(makeRemotePanelPayload());
    await selection;

    expect(transport.activateSession).toHaveBeenCalledWith("ws-panels:panel-two");
    expect(store.activeViewId).toBe("ws-panels:panel-two");
    expect(store.activeSessionId).toBe("ws-panels:panel-two");
  });

  it("keeps remote profile identity reactive when read before init", async () => {
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    expect(store.myActiveProfileId).toBeNull();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.myActiveProfileId).toBe("p2");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws3"]);
  });

  it("myActiveProfileId falls back to the first open desktop profile when remoteClient is absent", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.myActiveProfileId).toBe("p2");
    expect(store.myActiveWorkspaceId).toBe("ws3");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws3"]);
  });

  it("myActiveWorkspaceId ignores stale remote workspace ids from another profile", async () => {
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p2", activeWorkspaceId: "ws1", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.myActiveProfileId).toBe("p2");
    expect(store.myActiveWorkspaceId).toBe("ws3");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws3"]);
  });

  it("myActiveProfileId keeps the remote profile even when it has no desktop window (independent viewer)", async () => {
    // p1 has no desktop window — the remote client is an independent viewer
    // and its binding to p1 stays valid as long as the profile exists.
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.activeProfile.name).toBe("P1");
    expect(store.myActiveProfileId).toBe("p1");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws1"]);
  });

  it("myActiveProfileId falls back when the remote profile id no longer exists", async () => {
    // The bound profile was deleted — fall back to a profile open on the
    // desktop (else the first existing profile).
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p-deleted", activeWorkspaceId: "", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot2", profileId: "p2", activeWorkspaceId: "ws3", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.activeProfile.name).toBe("P2");
    expect(store.myActiveProfileId).toBe("p2");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws3"]);
  });

  it("remote profile context works even when no desktop window is open at all", async () => {
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws3", name: "Workspace 3", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.myActiveProfileId).toBe("p1");
    expect(store.myActiveWorkspaceId).toBe("ws1");
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws1"]);
  });

  it("optimistic workspace activation in remote mode updates remoteClient but not windowSlots", async () => {
    const originalSlots = [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }];
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "WS2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: originalSlots,
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });

    // activateWorkspace will hang until we resolve it — leave it pending so
    // we can inspect the optimistic state before the response arrives.
    let resolveActivate!: (v: AnyApi) => void;
    const activatePromise = new Promise<AnyApi>((res) => {
      resolveActivate = res;
    });
    const transport = makeRemoteTransport(payload);
    transport.activateWorkspace = vi.fn(() => activatePromise);

    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    // Now trigger the workspace switch — this should optimistically update
    const activateTask = store.activateWorkspace("ws2");

    // Give the optimistic update a tick to apply
    await Promise.resolve();

    // The remoteClient activeWorkspaceId should reflect ws2
    const rc = (store as AnyApi).payload?.remoteClient as AnyApi;
    expect(rc?.activeWorkspaceId).toBe("ws2");

    // windowSlots must NOT have been mutated
    const slots = (store as AnyApi).payload?.appState?.windowSlots as AnyApi[];
    expect(slots?.[0]?.activeWorkspaceId).toBe("ws1"); // unchanged

    // Clean up pending promise
    resolveActivate(payload);
    await activateTask;
  });

  it("optimistically selects the virtual Jira tab when activating a saved board child", async () => {
    const payload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "jira-inbox", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "jira-inbox",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [
          { id: "jira-inbox", name: "Jira", profileId: "p1", panels: [], kind: "jira" },
          {
            id: "jira-board-4",
            name: "Platform",
            profileId: "p1",
            panels: [],
            kind: "jira-board",
            jiraBoard: { parentWorkspaceId: "jira-inbox", connectionId: "jira-1", boardId: "4", boardName: "Platform" },
          },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "jira-inbox", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    let resolveActivate!: (value: AnyApi) => void;
    const activatePromise = new Promise<AnyApi>((resolve) => {
      resolveActivate = resolve;
    });
    const transport = makeRemoteTransport(payload);
    transport.activateWorkspace = vi.fn(() => activatePromise);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();

    const activation = store.activateWorkspace("jira-board-4");
    await nextTick();

    expect(store.activeWorkspace.id).toBe("jira-board-4");
    expect(store.activeViewId).toBe("jira:jira-board-4");
    expect(store.activeSessionId).toBeNull();

    resolveActivate(payload);
    await activation;
  });

  it("propagates workspace activation failures so the caller can report them", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "WS2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(payload);
    const failure = new Error("activation rejected");
    transport.activateWorkspace = vi.fn(() => Promise.reject(failure));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    await expect(store.activateWorkspace("ws2")).rejects.toBe(failure);
  });

  it("adopts remote activation HTTP responses scoped by remoteClient without waiting for WS", async () => {
    const initialPayload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "WS2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const responsePayload = {
      ...initialPayload,
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws2", activeSessionId: "" },
      workspace: { workspace: { id: "ws1", name: "WS1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" } },
    };
    const transport = makeRemoteTransport(initialPayload);
    transport.activateWorkspace = vi.fn(() => Promise.resolve(responsePayload));
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await store.activateWorkspace("ws2");

    expect(store.myActiveWorkspaceId).toBe("ws2");
    expect(store.pendingWorkspaceActivationId).toBe("");
    expect(store.activeWorkspace.id).toBe("ws2");
    expect((store as AnyApi).payload.remoteClient.activeWorkspaceId).toBe("ws2");
    expect((store as AnyApi).payload.appState.activeWorkspaceId).toBe("ws1");
  });

  it("adopts remote session activation responses scoped by remoteClient workspace", async () => {
    const ws1 = {
      id: "ws1",
      name: "WS1",
      profileId: "p1",
      panels: [{ id: "sh", title: "Shell", command: "" }],
      kind: "terminal",
      cwd: "/tmp",
    };
    const ws2 = {
      id: "ws2",
      name: "WS2",
      profileId: "p1",
      panels: [{ id: "sh", title: "Shell", command: "" }],
      kind: "terminal",
      cwd: "/tmp",
    };
    const ws1Payload = {
      workspace: ws1,
      project: ws1,
      sessions: [{ sessionId: "ws1:sh", panelId: "sh", title: "Shell", command: "", status: "idle" }],
    };
    const initialPayload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:sh" },
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [ws1, ws2],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:sh" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      workspace: ws1Payload,
    });
    const responsePayload = {
      ...initialPayload,
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws2", activeSessionId: "ws2:sh" },
      // Simulates the remote server response before the renderer scopes it:
      // appState.activeWorkspaceId / payload.workspace still reflect desktop.
      appState: { ...initialPayload.appState, activeWorkspaceId: "ws1" },
      workspace: ws1Payload,
    };
    const transport = makeRemoteTransport(initialPayload);
    transport.activateSession = vi.fn(() => Promise.resolve(responsePayload));
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await store.activateView("ws2:sh");

    expect(store.myActiveWorkspaceId).toBe("ws2");
    expect(store.activeWorkspace.id).toBe("ws2");
    expect((store as AnyApi).payload.remoteClient.activeSessionId).toBe("ws2:sh");
    expect((store as AnyApi).payload.appState.activeWorkspaceId).toBe("ws1");
  });

  it("keeps an in-flight activation when the active view is clicked again", async () => {
    const transport = makeRemoteTransport(makeRemotePanelPayload());
    let resolveActivation!: (payload: AnyApi) => void;
    transport.activateSession = vi.fn(() => new Promise((resolve) => (resolveActivation = resolve)));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    const activation = store.activateView("ws-panels:panel-two");
    expect(store.activeViewId).toBe("ws-panels:panel-two");
    await store.activateView("ws-panels:panel-two");
    resolveActivation(makeRemotePanelPayload("panel-two"));
    await activation;

    expect((store as AnyApi).pendingViewActivationId).toBe("");
    expect((store as AnyApi).payload.workspace.workspace.activePanelId).toBe("panel-two");
  });

  it("activating a terminal hosted by a Files commander opens the host and asks it to show the terminal", async () => {
    const payload = makeRemotePanelPayload();
    const hosted = { id: "files-host", title: "Files", command: "__files__" };
    for (const target of [payload.appState.workspaces[0], payload.workspace.workspace, payload.workspace.project]) {
      target.panels = [target.panels[0], { ...target.panels[1], hostedBy: "files:files-host" }, hosted];
    }
    const transport = makeRemoteTransport(payload);
    transport.activateSession = vi.fn(() => Promise.resolve(payload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await flushPromises();

    expect((store.workspaceTabs as AnyApi[]).map((tab) => tab.id)).not.toContain("ws-panels:panel-two");

    await store.activateView("ws-panels:panel-two");

    expect(store.activeViewId).toBe("files:files-host");
    expect(transport.activateSession).not.toHaveBeenCalled();
    expect(store.hostedTerminalReveal).toMatchObject({ panelId: "panel-two" });
  });

  it("adds a tab on its OWN workspace when saveWorkspace returns a desktop-scoped payload", async () => {
    // Repro of the mobile "+ Tab" bug: the phone is on ws-mine, the desktop is
    // on ws-desktop. saveWorkspace answers with getPayload(), whose `workspace`
    // is ALWAYS the desktop's active workspace — adopting it raw jumped the
    // phone's tab strip to ws-desktop and left the new tab nowhere to be seen.
    const wsMine = {
      id: "ws-mine",
      name: "Mine",
      profileId: "p1",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      activePanelId: "shell",
      kind: "terminal",
      cwd: "/tmp",
    };
    const wsDesktop = {
      id: "ws-desktop",
      name: "Desktop",
      profileId: "p1",
      panels: [{ id: "other", title: "Other", command: "" }],
      activePanelId: "other",
      kind: "terminal",
      cwd: "/tmp",
    };
    const desktopWorkspacePayload = {
      workspace: wsDesktop,
      project: wsDesktop,
      sessions: [{ sessionId: "ws-desktop:other", panelId: "other", title: "Other", command: "", status: "running" }],
    };
    const initialPayload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws-mine", activeSessionId: "ws-mine:shell" },
      appState: {
        activeWorkspaceId: "ws-desktop",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [wsMine, wsDesktop],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-desktop", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      workspace: desktopWorkspacePayload,
    });
    const transport = makeRemoteTransport(initialPayload);
    // The backend persists the workspace it was handed and answers with a
    // payload whose `workspace` is still the DESKTOP's.
    (transport as AnyApi).saveWorkspace = vi.fn((saved: AnyApi) =>
      Promise.resolve({
        ...initialPayload,
        appState: {
          ...initialPayload.appState,
          workspaces: (initialPayload.appState.workspaces as AnyApi[]).map((w: AnyApi) =>
            w.id === saved.id ? saved : w,
          ),
        },
        workspace: desktopWorkspacePayload,
      }),
    );
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await store.quickAddTemplateTab("claude", "Claude Code");

    const saved = ((transport as AnyApi).saveWorkspace as AnyApi).mock.calls[0][0] as AnyApi;
    const newPanel = saved.panels.at(-1);
    // The tab was added to the phone's workspace, not the desktop's.
    expect(saved.id).toBe("ws-mine");
    expect(newPanel.command).toBe("claude");
    // The view stays on the phone's workspace...
    expect(store.activeWorkspace.id).toBe("ws-mine");
    // ...and the new tab is both visible and active.
    expect((store.workspaceTabs as AnyApi[]).map((t: AnyApi) => t.id)).toContain(`ws-mine:${newPanel.id}`);
    expect(store.activeViewId).toBe(`ws-mine:${newPanel.id}`);
  });

  it("keeps remote review tab active when Azure seen returns a desktop-scoped payload", async () => {
    const desktopWs = {
      id: "ws-desktop",
      name: "Desktop WS",
      profileId: "p1",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      activePanelId: "shell",
      kind: "terminal",
      cwd: "/tmp/desktop",
    };
    const reviewWs = {
      id: "ws-review",
      name: "Review WS",
      profileId: "p1",
      panels: [{ id: "agent", title: "Agent", command: "" }],
      activePanelId: "agent",
      kind: "terminal",
      cwd: "/tmp/review",
      activeViewId: "review:ws-review",
      review: {
        provider: "azure-devops",
        prKey: "ado:repo:42",
        parentWorkspaceId: "ws-desktop",
        pullRequest: { title: "Fix flicker" },
      },
    };
    const desktopWorkspacePayload = {
      workspace: desktopWs,
      project: desktopWs,
      sessions: [{ sessionId: "ws-desktop:shell", panelId: "shell", title: "Shell", command: "", status: "idle" }],
    };
    const initialPayload = makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws-review", activeSessionId: "" },
      appState: {
        activeWorkspaceId: "ws-desktop",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [desktopWs, reviewWs],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-desktop", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      workspace: desktopWorkspacePayload,
    });
    const transport = makeRemoteTransport(initialPayload);
    (transport as AnyApi).markAzurePullRequestSeen = vi.fn(() =>
      Promise.resolve({
        ...initialPayload,
        workspace: desktopWorkspacePayload,
      }),
    );
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();

    expect(store.activeWorkspace.id).toBe("ws-review");
    expect(store.activeViewId).toBe("review:ws-review");

    await store.markAzurePrSeen("ado:repo:42");
    await nextTick();

    expect(store.activeWorkspace.id).toBe("ws-review");
    expect(store.activeViewId).toBe("review:ws-review");
    expect(store.activeSessionId).toBeNull();
    expect((store as AnyApi).payload.workspace.workspace.id).toBe("ws-review");
  });
});

// Category D (code-review batch, 2026-07): the Git-tab-activation refreshGit
// call used to swallow a rejection with a bare `.catch(() => {})`, leaving
// stale git data on screen with no trace in the logs.
describe("useAppStore — Git tab activation surfaces a failed refreshGit", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("a rejected refreshGit logs a warning instead of failing silently", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [{ id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" }],
        windowSlots: [],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      // Inspected and not a repo — no Git tab, so the active view stays unset until activated.
      git: { workspaces: { ws1: { available: false } } },
    });
    const transport = makeElectronTransport(payload);
    const logRenderer = vi.fn();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" }, logRenderer };
    (transport as AnyApi).refreshGit = vi.fn(() => Promise.reject(new Error("git backend unavailable")));
    (transport as AnyApi).setWorkspaceUIState = vi.fn(() => Promise.resolve());
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    await store.activateView("git:ws1");
    // refreshGit's rejection isn't awaited by activateView (fire-and-forget) —
    // flush a couple of microtasks so its .catch handler runs.
    await Promise.resolve();
    await Promise.resolve();

    expect((transport as AnyApi).refreshGit).toHaveBeenCalledWith("ws1", { ackOnly: true });
    const warnCalls = logRenderer.mock.calls.filter((c) => c[0] === "warn");
    expect(warnCalls.some((c) => String(c[1]).includes("refreshGit failed"))).toBe(true);
  });

  it("marks the workspace as refreshing until every activation refresh settles", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [{ id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" }],
        windowSlots: [],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      // Inspected and not a repo — no Git tab, so the active view stays unset until activated.
      git: { workspaces: { ws1: { available: false } } },
    });
    const transport = makeElectronTransport(payload);
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" }, logRenderer: vi.fn() };
    const pending: Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }> = [];
    (transport as AnyApi).refreshGit = vi.fn(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    (transport as AnyApi).setWorkspaceUIState = vi.fn(() => Promise.resolve());
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.isGitActivationRefreshing("ws1")).toBe(false);
    // Leave and come back while the first refresh is still running.
    await store.activateView("git:ws1");
    await store.activateView("files:ws1");
    await store.activateView("git:ws1");
    expect(pending).toHaveLength(2);
    expect(store.isGitActivationRefreshing("ws1")).toBe(true);

    pending[0].resolve(null);
    await flushPromises();
    expect(store.isGitActivationRefreshing("ws1")).toBe(true);

    pending[1].reject(new Error("git backend unavailable"));
    await flushPromises();
    expect(store.isGitActivationRefreshing("ws1")).toBe(false);
  });

  it("keeps renderer state on an ack-only Electron activation until the state broadcast arrives", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [{ id: "ws1", name: "Workspace 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" }],
        windowSlots: [],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
      git: { workspaces: { ws1: { available: false, primaryRoot: "/repo", branch: "before" } } },
    });
    const transport = makeElectronTransport(payload);
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" }, logRenderer: vi.fn() };
    (transport as AnyApi).refreshGit = vi.fn(() => Promise.resolve(undefined));
    (transport as AnyApi).setWorkspaceUIState = vi.fn(() => Promise.resolve());
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    await store.activateView("git:ws1");
    await flushPromises();

    expect((transport as AnyApi).refreshGit).toHaveBeenCalledWith("ws1", { ackOnly: true, rootPath: "/repo" });
    expect(store.activeWorkspace?.id).toBe("ws1");
    expect(store.activeViewId).toBe("git:ws1");
    expect(store.isGitActivationRefreshing("ws1")).toBe(false);
    expect((store as AnyApi).payload.git.workspaces.ws1.branch).toBe("before");

    transport._push({
      ...payload,
      git: { workspaces: { ws1: { available: true, primaryRoot: "/repo", branch: "after" } } },
    });
    await flushPromises();
    expect((store as AnyApi).payload.git.workspaces.ws1.branch).toBe("after");
  });
});

describe("useAppStore — Jira saved native view tabs", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" }, logRenderer: vi.fn() };
  });

  function jiraPayload(): AnyApi {
    const jiraViews = {
      workspaceId: "jira-ws",
      profileId: "p1",
      views: [
        { viewId: "issues", kind: "issues", title: "Issues" },
        { viewId: "board-opaque", kind: "board", title: "Platform" },
      ],
      activeViewId: "issues",
      syncByViewId: {},
    };
    return makeBasePayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "jira-ws", activeSessionId: "" },
      workspace: {
        workspace: { id: "jira-ws", kind: "jira", profileId: "p1", panels: [] },
        sessions: [],
      },
      jiraWorkspaceViews: { "jira-ws": jiraViews },
      appState: {
        activeWorkspaceId: "jira-ws",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [{ id: "jira-ws", name: "Jira", profileId: "p1", panels: [], kind: "jira" }],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "jira-ws", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
  }

  it("keeps the latest Jira board chooser request until its matching sequence is cleared", () => {
    const store = useAppStore();
    store.requestJiraBoardChooser("jira-ws");
    const first = store.jiraBoardChooserRequest;
    store.requestJiraBoardChooser("jira-ws");
    const second = store.jiraBoardChooserRequest;

    expect(first?.sequence).toBe(1);
    expect(second).toEqual({ workspaceId: "jira-ws", sequence: 2 });
    store.clearJiraBoardChooserRequest(1);
    expect(store.jiraBoardChooserRequest).toEqual(second);
    store.clearJiraBoardChooserRequest(2);
    expect(store.jiraBoardChooserRequest).toBeNull();
  });

  it("restores the saved Jira view on initial payload before the Issues tab becomes a local choice", async () => {
    const payload = jiraPayload();
    payload.jiraWorkspaceViews["jira-ws"].activeViewId = "board-opaque";
    const transport = makeRemoteTransport(payload);
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    expect(store.activeViewId).toBe("jira:jira-ws:view:board-opaque");

    transport._push({
      ...payload,
      jiraWorkspaceViews: {
        "jira-ws": { ...payload.jiraWorkspaceViews["jira-ws"], activeViewId: "issues" },
      },
    });
    await flushPromises();
    expect(store.activeViewId).toBe("jira:jira-ws:view:board-opaque");
  });

  it("persists saved view activation through the Jira view API", async () => {
    const payload = jiraPayload();
    const transport = makeRemoteTransport(payload);
    const state = { ...payload.jiraWorkspaceViews["jira-ws"], activeViewId: "board-opaque" };
    (transport as AnyApi).setJiraWorkspaceActiveView = vi.fn(() => Promise.resolve(state));
    (transport as AnyApi).setWorkspaceUIState = vi.fn(() => Promise.resolve());
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    await store.activateView("jira:jira-ws:view:board-opaque");
    await flushPromises();

    expect((transport as AnyApi).setJiraWorkspaceActiveView).toHaveBeenCalledWith({
      workspaceId: "jira-ws",
      viewId: "board-opaque",
    });
    expect((transport as AnyApi).setWorkspaceUIState).not.toHaveBeenCalled();
    expect((store as AnyApi).payload.jiraWorkspaceViews["jira-ws"].activeViewId).toBe("board-opaque");
  });

  it("activates Jira Issues for board selection without creating a workspace panel", async () => {
    const payload = jiraPayload();
    payload.jiraWorkspaceViews["jira-ws"].activeViewId = "board-opaque";
    const transport = makeRemoteTransport(payload);
    (transport as AnyApi).setJiraWorkspaceActiveView = vi.fn(() =>
      Promise.resolve({ ...payload.jiraWorkspaceViews["jira-ws"], activeViewId: "issues" }),
    );
    (transport as AnyApi).saveWorkspace = vi.fn(() => Promise.resolve(payload));
    (transport as AnyApi).activateSession = vi.fn(() => Promise.resolve(payload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    await store.activateView("jira:jira-ws");
    await flushPromises();

    expect(store.activeViewId).toBe("jira:jira-ws");
    expect((transport as AnyApi).setJiraWorkspaceActiveView).toHaveBeenCalledWith({
      workspaceId: "jira-ws",
      viewId: "issues",
    });
    expect((transport as AnyApi).saveWorkspace).not.toHaveBeenCalled();
    expect((transport as AnyApi).activateSession).not.toHaveBeenCalled();
    expect(store.activeWorkspace.panels).toEqual([]);
  });

  it("removes a saved view through its API without closing a terminal", async () => {
    const payload = jiraPayload();
    const transport = makeRemoteTransport(payload);
    const state = {
      ...payload.jiraWorkspaceViews["jira-ws"],
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
      activeViewId: "issues",
    };
    (transport as AnyApi).removeJiraWorkspaceView = vi.fn(() => Promise.resolve(state));
    (transport as AnyApi).closeTerminal = vi.fn(() => Promise.resolve(payload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    store.closeTab("jira:jira-ws:view:board-opaque");
    await flushPromises();

    expect((transport as AnyApi).removeJiraWorkspaceView).toHaveBeenCalledWith({
      workspaceId: "jira-ws",
      viewId: "board-opaque",
    });
    expect((transport as AnyApi).closeTerminal).not.toHaveBeenCalled();
    expect((store as AnyApi).payload.jiraWorkspaceViews["jira-ws"].views).toHaveLength(1);
  });

  it("offers Undo after closing a saved view and re-saves the removed snapshot", async () => {
    const payload = jiraPayload();
    payload.jiraWorkspaceViews["jira-ws"].views[1] = {
      viewId: "board-opaque",
      kind: "board",
      connectionId: "c1",
      boardId: 7,
      boardName: "Platform",
      title: "Platform",
      mode: "issues",
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: 1,
      updatedAt: 2,
    };
    const transport = makeRemoteTransport(payload);
    const original = payload.jiraWorkspaceViews["jira-ws"];
    const removed = { ...original, views: [original.views[0]], activeViewId: "issues" };
    (transport as AnyApi).removeJiraWorkspaceView = vi.fn(() => Promise.resolve(removed));
    (transport as AnyApi).saveJiraWorkspaceView = vi.fn(() => Promise.resolve(original));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();

    store.closeTab("jira:jira-ws:view:board-opaque");
    await flushPromises();

    const toast = useNotificationStore().persistentToasts.find((item) => item.undo);
    expect(toast?.title).toContain("Platform");
    await toast!.undo!.run();

    const saved = (transport as AnyApi).saveJiraWorkspaceView.mock.calls[0][0];
    expect(saved.workspaceId).toBe("jira-ws");
    expect(saved.view).toMatchObject({ viewId: "board-opaque", kind: "board", boardId: 7, connectionId: "c1" });
    expect(saved.view).not.toHaveProperty("createdAt");
    expect(jiraWorkspaceViewSaveSchema.safeParse(saved).success).toBe(true);
    expect((store as AnyApi).payload.jiraWorkspaceViews["jira-ws"].views).toHaveLength(2);
  });
});

// `/api/git/refresh` is an ACK_MUTATION_ROUTE: a remote v2 client gets
// `{ ok, changedResources, revision }` back, not a core. Opening the Git tab on
// the phone adopted that ack as the whole state — no appState, so every
// workspace vanished and the welcome screen replaced the open workspace.
describe("useAppStore — a remote mutation ack is never adopted as state", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" } };
  });

  const ack = { ok: true, changedResources: ["git:ws-panels"], revision: 7 };

  it("activating the Git tab keeps the workspace list", async () => {
    const payload = makeRemotePanelPayload();
    const transport = makeRemoteTransport(payload);
    const invalidateResources = vi.spyOn(useRemoteDetailsStore(), "invalidateResources");
    (transport as AnyApi).refreshGit = vi.fn(() => Promise.resolve(ack));
    (transport as AnyApi).setWorkspaceUIState = vi.fn(() => Promise.resolve());
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.filteredWorkspaces).toHaveLength(1);

    await store.activateView("git:ws-panels");
    await Promise.resolve();
    await Promise.resolve();

    expect((transport as AnyApi).refreshGit).toHaveBeenCalledWith("ws-panels", { ackOnly: true });
    expect(invalidateResources).not.toHaveBeenCalled();
    expect((store as AnyApi).payload.appState.workspaces).toHaveLength(1);
    expect(store.filteredWorkspaces).toHaveLength(1);
    expect(store.activeWorkspace?.id).toBe("ws-panels");
  });

  it("adoptPayload ignores an ack and keeps the current state", async () => {
    const payload = makeRemotePanelPayload();
    const transport = makeRemoteTransport(payload);
    const invalidateResources = vi.spyOn(useRemoteDetailsStore(), "invalidateResources");
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    const before = (store as AnyApi).payload;

    store.adoptPayload(ack as AnyApi);

    expect((store as AnyApi).payload).toBe(before);
    expect(store.filteredWorkspaces).toHaveLength(1);
    expect(invalidateResources).toHaveBeenCalledWith(["git:ws-panels"]);
  });
});

describe("handleBroadcastPayload — optimistic-delete suppression", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    vi.spyOn(window, "confirm").mockImplementation(() => true);
  });

  // deleteWorkspace gates on an in-app ConfirmDialog overlay (see confirmInApp
  // in app-workspace-actions). The store exposes overlay state on
  // store.overlay / store.overlayProps; flushing the confirm here lets the
  // optimistic strip proceed in tests.
  async function answerConfirm(store: AnyApi, accept = true): Promise<void> {
    await Promise.resolve();
    expect(store.overlay).toBe("ConfirmDialog");
    const props = store.overlayProps as AnyApi;
    if (accept) props.onConfirm();
    else props.onCancel();
    await Promise.resolve();
  }

  function buildInitialPayload(): AnyApi {
    return makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [
          { id: "ws1", name: "WS 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "WS 2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
  }

  it("interim broadcast that still has the workspace keeps the optimistic flag (no UI flicker)", async () => {
    // Regression: the broadcast handler used to compute `stillPresent` from
    // the ALREADY-STRIPPED payload, so the first interim broadcast — the one
    // where the backend hadn't finished the delete yet — would clear the
    // optimistic flag prematurely. The NEXT interim broadcast (still carrying
    // ws-A) would then no longer strip and the deleted workspace would
    // flicker back into the sidebar. With the longer backend pending window
    // introduced by the same-cwd guard, that flicker became visible for
    // multiple frames.
    const initial = buildInitialPayload();
    const transport = makeElectronTransport(initial);
    // Hang the delete IPC indefinitely so the backend "stays" mid-delete and
    // the suppression flag has to do its job.
    (transport as AnyApi).deleteWorkspace = vi.fn(() => new Promise(() => {}));

    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    // Fire optimistic delete — UI hides ws2 immediately, IPC is still in flight.
    void store.deleteWorkspace("ws2");
    await answerConfirm(store, true);
    await Promise.resolve();
    expect(((store as AnyApi).payload.appState.workspaces as AnyApi[]).find((w) => w.id === "ws2")).toBeUndefined();

    // First interim broadcast: backend still reports ws2 (delete not yet committed).
    transport._push(initial);
    await Promise.resolve();
    expect(((store as AnyApi).payload.appState.workspaces as AnyApi[]).find((w) => w.id === "ws2")).toBeUndefined();

    // SECOND interim broadcast: same — still strips. This is the assertion
    // that catches the original bug. Pre-fix, the first broadcast cleared
    // the flag and this second broadcast would let ws2 re-surface.
    transport._push(initial);
    await Promise.resolve();
    expect(((store as AnyApi).payload.appState.workspaces as AnyApi[]).find((w) => w.id === "ws2")).toBeUndefined();
  });

  it("broadcast without the workspace clears the optimistic flag (subsequent payloads are not stripped)", async () => {
    // Symmetric to the test above: once the BACKEND broadcast no longer
    // carries the workspace, the deletion has landed and the flag must
    // release — otherwise a freshly-created workspace with the same id (or
    // a re-arrived one after a profile switch) would be invisibly hidden.
    const initial = buildInitialPayload();
    const transport = makeElectronTransport(initial);
    (transport as AnyApi).deleteWorkspace = vi.fn(() => new Promise(() => {}));

    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    void store.deleteWorkspace("ws2");
    await answerConfirm(store, true);
    await Promise.resolve();

    // Backend confirms the delete by broadcasting a payload without ws2.
    const backendDone = makeBasePayload({
      appState: {
        ...(initial as AnyApi).appState,
        workspaces: ((initial as AnyApi).appState.workspaces as AnyApi[]).filter((w) => w.id !== "ws2"),
      },
    });
    transport._push(backendDone);
    await Promise.resolve();
    expect(((store as AnyApi).payload.appState.workspaces as AnyApi[]).find((w) => w.id === "ws2")).toBeUndefined();

    // Now a fresh workspace with id "ws2" gets created (or re-emerges from a
    // profile switch). The flag must have been cleared so it shows up.
    const reborn = makeBasePayload({
      appState: {
        ...(initial as AnyApi).appState,
        workspaces: [
          { id: "ws1", name: "WS 1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "Reborn WS 2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
      },
    });
    transport._push(reborn);
    await Promise.resolve();
    const rebornEntry = ((store as AnyApi).payload.appState.workspaces as AnyApi[]).find((w) => w.id === "ws2");
    expect(rebornEntry).toBeDefined();
    expect(rebornEntry?.name).toBe("Reborn WS 2");
  });
});

describe("useAppStore — activateProfile adopts restored session from payload", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("sets activeSessionId from slot when backend returns restored session", async () => {
    const initial = makeBasePayload();
    const restoredPayload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws2",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: ["ws1"] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: ["ws2"] },
        ],
        workspaces: [
          {
            id: "ws1",
            name: "W1",
            profileId: "p1",
            panels: [{ id: "sh", title: "S", command: "" }],
            kind: "terminal",
            cwd: "/tmp",
          },
          {
            id: "ws2",
            name: "W2",
            profileId: "p2",
            panels: [{ id: "sh", title: "S", command: "" }],
            kind: "terminal",
            cwd: "/tmp",
          },
        ],
        windowSlots: [{ id: "slot1", profileId: "p2", activeWorkspaceId: "ws2", activeSessionId: "ws2:sh" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(initial);
    (transport as AnyApi).activateProfile = vi.fn(() => Promise.resolve(restoredPayload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    await (store as AnyApi).activateProfile("p2");

    expect((store as AnyApi).activeSessionId).toBe("ws2:sh");
  });

  it("clears activeSessionId when backend slot has no restored session", async () => {
    const initial = makeBasePayload();
    const restoredPayload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws2",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: ["ws1"] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: ["ws2"] },
        ],
        workspaces: [
          { id: "ws1", name: "W1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "W2", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p2", activeWorkspaceId: "ws2", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(initial);
    (transport as AnyApi).activateProfile = vi.fn(() => Promise.resolve(restoredPayload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    // Set a non-null activeSessionId before activating
    (store as AnyApi).activeSessionId = "ws1:sh";
    await (store as AnyApi).activateProfile("p2");

    expect((store as AnyApi).activeSessionId).toBeNull();
  });
});

describe("useAppStore — cross-profile notification jump confirmation logic", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  /**
   * Extract the cross-profile jump logic for unit testing without mounting
   * the full NotificationCenter Vue component. This mirrors the jump() function's
   * profile-check path.
   */
  async function simulateCrossProfileJump(
    store: AnyApi,
    targetWorkspaceId: string,
    shouldConfirm: boolean,
  ): Promise<{ confirmed: boolean; activateProfileCalled: boolean; activateWorkspaceCalled: boolean }> {
    const workspaces = (store.payload?.appState?.workspaces || []) as AnyApi[];
    const targetWs = workspaces.find((w: AnyApi) => w.id === targetWorkspaceId);
    const targetProfileId = targetWs ? targetWs.profileId || "default" : null;
    const currentProfileId = store.myActiveProfileId || "default";

    let activateProfileCalled = false;

    if (targetProfileId && targetProfileId !== currentProfileId) {
      const confirmed = await store.confirmInApp({
        title: "Switch profile?",
        message: `Switch to activate this session?`,
        confirmLabel: "Switch",
        cancelLabel: "Cancel",
      });
      if (!confirmed) return { confirmed: false, activateProfileCalled: false, activateWorkspaceCalled: false };
      activateProfileCalled = true;
      await store.activateProfile(targetProfileId);
    }
    await store.activateWorkspace(targetWorkspaceId);
    return { confirmed: shouldConfirm, activateProfileCalled, activateWorkspaceCalled: true };
  }

  it("same-profile jump does not call activateProfile", async () => {
    const payload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: ["ws1", "ws2"] }],
        workspaces: [
          { id: "ws1", name: "W1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "W2", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(payload);
    (transport as AnyApi).activateWorkspace = vi.fn(() => Promise.resolve(payload));
    (transport as AnyApi).activateProfile = vi.fn(() => Promise.resolve(payload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    // Set confirmInApp to always confirm (shouldn't be called for same-profile)
    let confirmCalled = false;
    (store as AnyApi).confirmInApp = vi.fn(() => {
      confirmCalled = true;
      return Promise.resolve(true);
    });

    const result = await simulateCrossProfileJump(store, "ws2", true);
    expect(confirmCalled).toBe(false);
    expect(result.activateProfileCalled).toBe(false);
    expect(result.activateWorkspaceCalled).toBe(true);
  });

  it("cross-profile jump calls confirmInApp and activateProfile on confirm", async () => {
    // Initial payload has ws1 (p1) and ws2 (p2) in separate profiles.
    const crossProfilePayload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: ["ws1"] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: ["ws2"] },
        ],
        workspaces: [
          { id: "ws1", name: "W1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "W2", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(crossProfilePayload);
    (transport as AnyApi).activateWorkspace = vi.fn(() => Promise.resolve(crossProfilePayload));
    (transport as AnyApi).activateProfile = vi.fn(() => Promise.resolve(crossProfilePayload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    let confirmCalled = false;
    (store as AnyApi).confirmInApp = vi.fn(() => {
      confirmCalled = true;
      return Promise.resolve(true);
    });

    const result = await simulateCrossProfileJump(store, "ws2", true);
    expect(confirmCalled).toBe(true);
    expect(result.activateProfileCalled).toBe(true);
    expect(result.activateWorkspaceCalled).toBe(true);
  });

  it("cross-profile jump does not switch on cancel", async () => {
    // Same cross-profile setup: p1 is active, ws2 is in p2.
    const crossProfilePayload = makeBasePayload({
      appState: {
        activeWorkspaceId: "ws1",
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: ["ws1"] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: ["ws2"] },
        ],
        workspaces: [
          { id: "ws1", name: "W1", profileId: "p1", panels: [], kind: "terminal", cwd: "/tmp" },
          { id: "ws2", name: "W2", profileId: "p2", panels: [], kind: "terminal", cwd: "/tmp" },
        ],
        windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" }],
        settings: {},
        tabTemplates: [],
        ssh: {
          hosts: [],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: { defaultAgentMode: "inherit", importedSshConfig: false },
        },
      },
    });
    const transport = makeElectronTransport(crossProfilePayload);
    (transport as AnyApi).activateProfile = vi.fn(() => Promise.resolve(crossProfilePayload));
    (transport as AnyApi).activateWorkspace = vi.fn(() => Promise.resolve(crossProfilePayload));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    // Reject the confirmation
    (store as AnyApi).confirmInApp = vi.fn(() => Promise.resolve(false));

    const result = await simulateCrossProfileJump(store, "ws2", false);
    expect(result.confirmed).toBe(false);
    expect(result.activateProfileCalled).toBe(false);
    expect(result.activateWorkspaceCalled).toBe(false);
  });
});

describe("handleBroadcastPayload — remote revision gate (bootstrap→WS handoff)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // No Electron global — the remote transport drives isRemoteTransport.
    (window as AnyApi).strideterm = undefined;
  });

  function remotePayload(coreRevision: number, appVersion: string): AnyApi {
    return makeBasePayload({
      meta: { appVersion, platform: "test", repositoryUrl: "", versionCheck: {}, recoveryCandidates: [] },
      coreRevision,
      remoteClient: { id: "c1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
    });
  }

  it("hides stale GitHub inbox rows and PR details before the remote cache refreshes", async () => {
    const account = { id: "gh", connectionScopeRevision: 1 };
    const entry = { prKey: "gh:acme/web:42", connectionId: account.id, title: "PR" };
    const github = {
      connections: [account],
      pullRequests: { [entry.prKey]: entry },
    };
    const initial = { ...remotePayload(1, "v1"), github };
    const transport = {
      ...makeRemoteTransport(initial),
      fetchResourceDetail: vi.fn(async (resource: string) => ({
        resource,
        revision: "initial",
        data:
          resource === "github-inbox"
            ? { connections: [account], inbox: { myPullRequests: [entry] } }
            : { ...entry, connectionScopeRevision: 1 },
      })),
    };
    const store = useAppStore();
    store.init(transport as AnyApi);
    await flushPromises();
    const cache = useRemoteDetailsStore();
    const key = `github-pr:${entry.prKey}`;
    await cache.fetchDetail(key);
    await cache.fetchDetail("github-inbox");
    expect(store.providerPrDetail("github", entry.prKey)).toMatchObject(entry);
    expect(store.providerState("github").inbox.myPullRequests).toEqual([entry]);

    transport._push({
      ...initial,
      coreRevision: 2,
      github: { ...github, connections: [{ ...account, connectionScopeRevision: 2 }] },
    });
    await nextTick();
    expect(store.providerState("github").connections[0].connectionScopeRevision).toBe(2);
    expect(store.providerState("github").inbox.myPullRequests).toEqual([]);
    expect(store.providerPrDetail("github", entry.prKey)).toBeNull();
  });

  it("applies only strictly-newer coreRevisions; drops stale/out-of-order snapshots", async () => {
    const initial = remotePayload(5, "v5");
    const transport = makeRemoteTransport(initial);
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    // Bootstrap applied revision 5.
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v5");

    // A stale broadcast (rev 4, e.g. one that raced the bootstrap) is dropped.
    transport._push(remotePayload(4, "v4"));
    await Promise.resolve();
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v5");

    // A broadcast at the same revision is also dropped (idempotent).
    transport._push(remotePayload(5, "v5-dupe"));
    await Promise.resolve();
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v5");

    // A strictly-newer broadcast (rev 6) is applied.
    transport._push(remotePayload(6, "v6"));
    await Promise.resolve();
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v6");
  });

  it("resets the baseline on disconnect so a restarted server's low revision is accepted", async () => {
    const initial = remotePayload(9, "v9");
    const transport = makeRemoteTransport(initial);
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v9");

    // Connection drops (server about to restart) → the gate baseline resets.
    transport._connectionState({ connected: false, reconnecting: true });

    // The server restarted: its coreRevision counter is back near 0. Without the
    // reset this rev-1 snapshot would be dropped as "older" and wedge the client.
    transport._push(remotePayload(1, "v-after-restart"));
    await Promise.resolve();
    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v-after-restart");
  });

  it("reports a missed Git operation outcome from the post-reconnect snapshot", async () => {
    const initial = remotePayload(9, "v9");
    const transport = makeRemoteTransport(initial);
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    expect(useNotificationStore().sessions).toHaveLength(0);

    // The pull finishes while the renderer is disconnected, so there is no live
    // operation:finished event. The reconnect snapshot carries lastResults.
    transport._connectionState({ connected: false, reconnecting: true });
    transport._connectionState({ connected: true, reconnected: true });
    const resumed = remotePayload(1, "v1-after-restart");
    resumed.operations = {
      lastResults: [
        {
          operationId: "op-pull-missed-event",
          kind: "git.pull",
          profileId: "p1",
          workspaceId: "ws1",
          rootPath: "/repo",
          finishedAt: new Date().toISOString(),
          error: { code: "git_error", message: "Pull failed while disconnected." },
        },
      ],
    };
    transport._push(resumed);
    await nextTick();

    expect(((store as AnyApi).payload.meta as AnyApi).appVersion).toBe("v1-after-restart");
    expect(useNotificationStore().sessions.flatMap((session: AnyApi) => session.events)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Git Pull failed", body: "Pull failed while disconnected.", kind: "error" }),
      ]),
    );
  });
});

// Pins the consolidated fallback order (code review 2026-07 §5.4): app.ts's
// resolveRemoteProfileId + myActiveProfileId pairing was picked as the
// authoritative implementation over 3 divergent copies previously living in
// app-dialog-actions.ts (x2) and app-api-actions.ts. All 4 call sites now
// delegate here — this is the ONE place that fallback order is decided.
describe("resolveViewerProfileId — pinned fallback order", () => {
  function payload(overrides: AnyApi = {}): AnyApi {
    return {
      appState: {
        profiles: [{ id: "profile-a" }, { id: "profile-b" }],
        windowSlots: [{ id: "win-a", profileId: "profile-a" }],
      },
      ...overrides,
    };
  }

  describe("desktop (isRemote: false)", () => {
    it("returns this window's slot profileId when the slot exists", () => {
      const p = payload();
      expect(resolveViewerProfileId(p, { isRemote: false, windowId: "win-a" })).toBe("profile-a");
    });

    it("returns null (no profiles[0]/'default' fallback) when this window has no matching slot", () => {
      // Every open window always has its own slot in real usage; this is the
      // hyper-edge-case tail of the fallback chain. app.ts's version stops
      // here rather than guessing profiles[0] like the old dialog-actions
      // copy did — callers that need a non-null value apply their own
      // `|| "default"` at the point of use (see currentProfileId()).
      const p = payload();
      expect(resolveViewerProfileId(p, { isRemote: false, windowId: "win-missing" })).toBeNull();
    });

    it("returns null when no windowId is available at all", () => {
      const p = payload();
      expect(resolveViewerProfileId(p, { isRemote: false, windowId: "" })).toBeNull();
    });

    it("returns null when the matching slot has no profileId", () => {
      const p = payload({
        appState: {
          profiles: [{ id: "profile-a" }],
          windowSlots: [{ id: "win-a" }],
        },
      });
      expect(resolveViewerProfileId(p, { isRemote: false, windowId: "win-a" })).toBeNull();
    });
  });

  describe("remote (isRemote: true)", () => {
    it("returns remoteClient.profileId when it names a real profile", () => {
      const p = payload({ remoteClient: { profileId: "profile-b" } });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBe("profile-b");
    });

    it("falls back past a stale remoteClient.profileId (deleted profile) to a slot with a valid profile", () => {
      const p = payload({
        appState: {
          profiles: [{ id: "profile-a" }, { id: "profile-b" }],
          windowSlots: [{ id: "win-a", profileId: "profile-a" }],
        },
        remoteClient: { profileId: "profile-deleted" },
      });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBe("profile-a");
    });

    it("skips a slot whose profileId no longer names a real profile, preferring one that does", () => {
      const p = payload({
        appState: {
          profiles: [{ id: "profile-b" }],
          windowSlots: [
            { id: "win-a", profileId: "profile-deleted" },
            { id: "win-b", profileId: "profile-b" },
          ],
        },
      });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBe("profile-b");
    });

    it("falls back to the first (id-bearing) profile when no slot names a valid profile", () => {
      const p = payload({
        appState: {
          profiles: [{ id: "profile-a" }, { id: "profile-b" }],
          windowSlots: [{ id: "win-a", profileId: "profile-deleted" }],
        },
      });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBe("profile-a");
    });

    it("filters out malformed profile entries (no id) before taking the profiles[0] fallback", () => {
      // This is the concrete difference vs. the 3 non-authoritative copies:
      // they used the raw (unfiltered) profiles array for their own
      // `profiles[0]?.id` fallback, so a malformed leading entry would have
      // resolved to undefined instead of skipping to the next real profile.
      const p = payload({
        appState: {
          profiles: [{ name: "malformed, no id" }, { id: "profile-b" }],
          windowSlots: [],
        },
      });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBe("profile-b");
    });

    it("returns null when there is truly no profile information available", () => {
      const p = payload({ appState: { profiles: [], windowSlots: [] } });
      expect(resolveViewerProfileId(p, { isRemote: true, windowId: "" })).toBeNull();
    });
  });
});

// The sidebar's "Recently worked" list sorts workspaces by `lastWorkedAt`,
// which the backend stamps on confirmed user work. `filteredWorkspaces`
// memoizes its result behind a per-workspace fingerprint — if that fingerprint
// omits `lastWorkedAt`, a freshly worked-in workspace keeps the pre-stamp
// object and the list stays frozen for the rest of the session.
describe("useAppStore — filteredWorkspaces reflects a lastWorkedAt stamp", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("a broadcast that only changes lastWorkedAt invalidates the memo", async () => {
    const initial = makeBasePayload();
    const transport = makeElectronTransport(initial);
    const store = useAppStore();

    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();

    // Prime the memo.
    expect(store.filteredWorkspaces.map((ws: AnyApi) => ws.id)).toEqual(["ws1", "ws2"]);
    expect((store.filteredWorkspaces[0] as AnyApi).lastWorkedAt).toBeUndefined();

    const stampedAt = "2026-08-27T09:06:53.965Z";
    const next = makeBasePayload();
    next.appState.workspaces[0] = { ...next.appState.workspaces[0], lastWorkedAt: stampedAt };
    (transport as AnyApi)._push(next);
    await nextTick();

    expect((store.filteredWorkspaces[0] as AnyApi).lastWorkedAt).toBe(stampedAt);
  });
});

// V2 plan, Fáze 1 — `attention` is a GLOBAL runtime resource. It used to be
// stored in `_workspacePayloadCache` under the active workspace's id and
// restored on the next optimistic activation, which replayed a stale copy of
// global state: a live alert briefly vanished, and an already-cleared alert
// came back from the dead. `useNotificationCapture` deduplicates on the
// presence edge, so every resurrection was captured as a brand-new event —
// the observed "5×" on a single backend alert.
describe("useAppStore — a global alert is never cached per workspace", () => {
  const ALERT_A = {
    projectId: "ws1",
    panelId: "panel-a",
    sessionId: "ws1:panel-a",
    title: "claude",
    exitCode: null,
    kind: "waiting",
    tier: 1,
    urgency: "normal",
    detail: "",
    at: "2026-08-29T19:17:57.907Z",
  };

  function payloadWith(activeWorkspaceId: string, alerts: AnyApi[]): AnyApi {
    const p = makeBasePayload();
    p.appState.activeWorkspaceId = activeWorkspaceId;
    p.appState.windowSlots = [{ id: "slot1", profileId: "p1", activeWorkspaceId, activeSessionId: "" }];
    p.workspace = { id: activeWorkspaceId, sessions: [] };
    p.attention = {
      sessions: {},
      byWorkspace: alerts.length ? { ws1: { count: alerts.length, latestAt: alerts[0].at, alerts } } : {},
      byProject: alerts.length ? { ws1: { count: alerts.length, latestAt: alerts[0].at, alerts } } : {},
    };
    return p;
  }

  function liveAlerts(store: AnyApi): AnyApi[] {
    return (store.payload?.attention as AnyApi)?.byWorkspace?.ws1?.alerts || [];
  }

  function makeActivationTransport(initialPayload: AnyApi) {
    const transport = makeElectronTransport(initialPayload) as AnyApi;
    transport._nextResponse = initialPayload;
    transport.activateWorkspace = vi.fn(() => Promise.resolve(transport._nextResponse));
    return transport;
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
  });

  it("keeps a live alert visible across repeated workspace switches", async () => {
    // Start with NO alert so the caches recorded below are genuinely stale.
    const transport = makeActivationTransport(payloadWith("ws1", []));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();

    // Visit both workspaces once — each visit records an alert-free cache entry.
    for (const target of ["ws2", "ws1"]) {
      transport._nextResponse = payloadWith(target, []);
      await store.activateWorkspace(target);
      await nextTick();
    }

    // Backend raises alert A once and broadcasts it.
    transport._push(payloadWith("ws1", [ALERT_A]));
    await nextTick();
    expect(liveAlerts(store)).toHaveLength(1);

    // ws1 → ws2 → ws1 → ws2, four optimistic phases over caches recorded
    // BEFORE the alert existed. The alert must never blink out.
    for (const target of ["ws2", "ws1", "ws2", "ws1"]) {
      transport._nextResponse = payloadWith(target, [ALERT_A]);
      const pending = store.activateWorkspace(target);
      // Synchronous optimistic phase — before the server response is adopted.
      expect(liveAlerts(store)).toHaveLength(1);
      await pending;
      await nextTick();
      expect(liveAlerts(store)).toHaveLength(1);
    }
  });

  it("does not resurrect an alert the backend already cleared", async () => {
    const transport = makeActivationTransport(payloadWith("ws1", [ALERT_A]));
    const store = useAppStore();
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();

    // Prime a cache entry for ws2 while the alert is still live.
    transport._nextResponse = payloadWith("ws2", [ALERT_A]);
    await store.activateWorkspace("ws2");
    await nextTick();
    expect(liveAlerts(store)).toHaveLength(1);

    // Backend clears the alert (user revealed the session) and broadcasts.
    transport._push(payloadWith("ws2", []));
    await nextTick();
    expect(liveAlerts(store)).toHaveLength(0);

    // Every subsequent activation — including back to ws1, whose cache entry
    // was recorded while the alert was live — must leave it cleared.
    for (const target of ["ws1", "ws2", "ws1"]) {
      transport._nextResponse = payloadWith(target, []);
      const pending = store.activateWorkspace(target);
      expect(liveAlerts(store)).toHaveLength(0);
      await pending;
      await nextTick();
      expect(liveAlerts(store)).toHaveLength(0);
    }
  });
});

describe("useAppStore provider accessors (registry-based)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" } };
  });

  function gitlabPayload(extra: AnyApi = {}) {
    return makeBasePayload({
      gitlab: {
        connections: [{ id: "gl-1", profileId: "p1" }],
        inbox: { needsMyReview: [{ prKey: "gl-1:7:3" }] },
        pullRequests: { "gl-1:7:3": { prKey: "gl-1:7:3", threads: [] } },
      },
      ...extra,
    });
  }

  it("providerState / providerInbox / providerPrDetail read the right payload key for every provider on desktop", () => {
    const store = useAppStore();
    store.payload = gitlabPayload({
      azureDevops: { connections: [{ id: "az" }], pullRequests: { "az:1": { id: "az-detail" } } },
      github: { connections: [{ id: "gh" }], pullRequests: { "gh:1": { id: "gh-detail" } } },
    });

    expect(store.providerState("gitlab").connections[0].id).toBe("gl-1");
    expect(store.providerInbox("gitlab")).toEqual({
      inbox: { needsMyReview: [{ prKey: "gl-1:7:3" }] },
      connections: [{ id: "gl-1", profileId: "p1" }],
    });
    expect(store.providerPrDetail("gitlab", "gl-1:7:3")).toMatchObject({ prKey: "gl-1:7:3" });
    // Both vocabularies resolve the same provider: workspace kind (`azure`) and registry id (`azure-devops`).
    expect(store.providerState("azure").connections[0].id).toBe("az");
    expect(store.providerState("azure-devops").connections[0].id).toBe("az");
    expect(store.providerPrDetail("azure-devops", "az:1")).toEqual({ id: "az-detail" });
    expect(store.providerPrDetail("github", "gh:1")).toEqual({ id: "gh-detail" });
    expect(store.providerPrDetail("gitlab", "missing")).toBeNull();
  });

  it("an unknown provider is an error, never Azure", () => {
    const store = useAppStore();
    store.payload = gitlabPayload();
    expect(() => store.providerState("bitbucket" as AnyApi)).toThrow("Unknown review provider");
    expect(() => store.providerInbox("" as AnyApi)).toThrow("Unknown review provider");
    expect(() => store.providerPrDetail("bitbucket" as AnyApi, "x")).toThrow("Unknown review provider");
  });

  it("a payload without a gitlab slice (older paired host) reads as empty and throws nothing", () => {
    const store = useAppStore();
    // Peer-style fixture: what a host that predates GitLab sends.
    const peerPayload = makeBasePayload();
    delete peerPayload.gitlab;
    store.payload = peerPayload;

    expect(store.providerState("gitlab")).toEqual({});
    expect(store.providerInbox("gitlab")).toEqual({ inbox: undefined, connections: undefined });
    expect(store.providerPrDetail("gitlab", "gl-1:7:3")).toBeNull();
  });

  it("on a remote client the inbox and PR detail come from the registry's resource keys", async () => {
    const payload = gitlabPayload({
      remoteClient: { id: "sess1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "" },
    });
    const store = useAppStore();
    store.init(makeRemoteTransport(payload) as AnyApi);
    await Promise.resolve();
    await Promise.resolve();
    const details = useRemoteDetailsStore();
    const get = vi.spyOn(details, "get").mockImplementation((resource: string) => {
      if (resource === "gitlab-inbox")
        return { inbox: { needsMyReview: [{ prKey: "r" }] }, connections: [{ id: "c" }] };
      if (resource === "gitlab-pr:gl-1:7:3") return { prKey: "gl-1:7:3", remote: true };
      if (resource === "azure-inbox") return { inbox: { azure: true }, connections: [] };
      return null;
    });

    expect(store.providerState("gitlab").inbox).toEqual({ needsMyReview: [{ prKey: "r" }] });
    expect(store.providerInbox("gitlab").connections).toEqual([{ id: "c" }]);
    expect(store.providerPrDetail("gitlab", "gl-1:7:3")).toMatchObject({ remote: true });
    // `azure` (workspace kind) maps to the `azure-inbox` resource, not `azure-devops-inbox`.
    expect(store.providerState("azure").inbox).toEqual({ azure: true });
    expect(get).toHaveBeenCalledWith("gitlab-inbox");
  });

  it("focus requests accept gitlab and still require the full identity", () => {
    const store = useAppStore();
    const request = {
      provider: "gitlab" as const,
      connectionId: "gl-1",
      prKey: "gl-1:7:3",
      profileId: "p1",
      workspaceId: "ws",
    };
    store.requestInboxPullRequestFocus(request);
    expect(store.inboxPullRequestFocus).toMatchObject(request);

    store.requestReviewCommentFocus({
      ...request,
      target: { kind: "gitlab-discussion-note", discussionId: "d1", noteId: "5" },
    });
    expect(store.reviewCommentFocus).toMatchObject({ provider: "gitlab", target: { noteId: "5" } });

    store.requestInboxPullRequestFocus({ ...request, prKey: "" });
    expect(store.inboxPullRequestFocus?.prKey).toBe("gl-1:7:3");
  });

  it("never resolves a gitlab view id to a terminal panel", () => {
    const store = useAppStore();
    const workspace = { workspace: { id: "w", kind: "gitlab", panels: [{ id: "w" }] }, sessions: [] };
    store.payload = makeBasePayload({ workspace });
    expect(store.getPanelByViewId("gitlab:w")).toBeNull();
    // Control: the same panel id under a non-provider prefix does resolve.
    expect(store.getPanelByViewId("w:w")).not.toBeNull();
  });
});
