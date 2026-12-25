import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { nextTick } from "vue";
import { flushPromises } from "@vue/test-utils";
import { useAppStore } from "./app.js";
import { useNotificationStore } from "./notifications.js";
import { jiraWorkspaceViewSaveSchema } from "../../electron/backend/ipc-schemas.js";
import {
  makeElectronTransport,
  makeBasePayload,
  type AnyApi,
  makeRemoteTransport,
  makeRemotePanelPayload,
} from "../../test/helpers/app-harness.js";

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
