/**
 * Shared set-up for the `app*.test.ts` files: the payload and transport fixtures of the app store tests.
 */
import { vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyApi = any;

/**
 * Minimal remote transport mock. `isRemote = true` causes the store to read
 * profile / workspace identity from `payload.remoteClient` instead of
 * `payload.appState.windowSlots`.
 */
export function makeRemoteTransport(initialPayload: AnyApi) {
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

export function makeElectronTransport(initialPayload: AnyApi) {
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

export function makeBasePayload(overrides: AnyApi = {}): AnyApi {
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

export function makeRemotePanelPayload(activePanelId = "panel-one"): AnyApi {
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
