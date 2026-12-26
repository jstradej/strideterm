import { describe, it, expect, beforeEach, vi } from "vitest";
import { ref, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createDialogActions, makeOpenConnectionDialog, makeOpenQuickFixWizard } from "./app-dialog-actions.js";
import { resolveViewerProfileId } from "./app.js";
import { useNotificationStore } from "./notifications.js";
import type { GitHubIssue } from "../../electron/shared/github-issue.js";
import type { GitLabIssue } from "../../electron/shared/gitlab-issues.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

function makeCtx(payloadValue: AnyApi) {
  const ctx = {
    overlay: ref<string | null>(null),
    overlayProps: ref<Record<string, unknown>>({}),
    contextMenu: ref(null),
    layoutPickerAnchor: ref(null),
    layoutPickerMode: ref("grid"),
    payload: shallowRef(payloadValue),
    activeViewId: ref<string | null>(null),
    activeSessionId: ref<string | null>(null),
    splitGroup: ref(null),
    suppressBroadcast: ref(false),
    hiddenViewIds: ref(new Set<string>()),
    getApi: () => ({}),
    adoptPayload: (next: AnyApi) => {
      ctx.payload.value = next;
    },
    withSuppressedBroadcast: async (fn: () => Promise<void>) => fn(),
    getPanelByViewId: () => null,
    createWorktree: async () => undefined,
    quickAddTemplateTab: async () => undefined,
    resolveViewerProfileId,
  } as AnyApi;
  return ctx;
}

describe("createDialogActions.openGitHubIssueDevelopment", () => {
  it("uses the issue's own account on a remote host that advertises issue development", () => {
    const account = { id: "gh", enabled: true, profileId: "profile-a", hostUrl: "https://github.com" };
    const otherAccount = { ...account, id: "gh-other" };
    const issue: GitHubIssue = {
      provider: "github",
      connectionId: account.id,
      repository: "acme/widgets",
      id: "100",
      number: 44,
      url: "https://github.com/acme/widgets/issues/44",
      title: "Handle expired sessions",
      state: "open",
      updatedAt: "",
    };
    const payload = {
      meta: {},
      github: { connections: [otherAccount, account] },
      appState: { tabTemplates: [{ title: "Codex", command: "codex" }] },
    };
    const ctx = makeCtx(payload);
    ctx.resolveViewerProfileId = () => "profile-a";
    ctx.getApi = () => ({ isRemote: true, startIssueDevelopment: vi.fn(), developmentBatch: vi.fn() });
    const actions = createDialogActions(ctx);
    actions.openGitHubIssueDevelopment(issue);
    expect(ctx.overlay.value).toBeNull();

    ctx.payload.value = { ...payload, meta: { capabilities: { issueDevelopment: true } } };
    actions.openGitHubIssueDevelopment(issue, [
      { ...issue, id: "101", number: 45, url: "https://github.com/acme/widgets/issues/45" },
      { ...issue, id: "102", number: 46, repository: "acme/foreign", url: "https://github.com/acme/foreign/issues/46" },
    ]);
    expect(ctx.overlay.value).toBe("QuickFixWizardDialog");
    expect(ctx.overlayProps.value).toMatchObject({
      issueDevelopment: true,
      connections: [account],
      agentTemplates: payload.appState.tabTemplates,
      githubBatchIssues: [{ ref: { issueId: "100" } }, { ref: { issueId: "101" } }],
    });
  });

  it("reopens a linked GitHub issue workspace only while the link and account remain in scope", async () => {
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-a" } };
    const account = { id: "gh", enabled: true, profileId: "profile-a", hostUrl: "https://ghe.example" };
    const issue: GitHubIssue = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/renamed",
      id: "100",
      number: 44,
      url: "https://ghe.example/acme/renamed/issues/44",
      title: "Handle expired sessions",
      state: "open",
      updatedAt: "",
    };
    const pullRequest = {
      prKey: "gh:acme/renamed:42",
      repository: "acme/renamed",
      number: 42,
      pullRequestNodeId: "PR_42",
      title: "Handle expired sessions",
      body: "",
      webUrl: "https://ghe.example/acme/renamed/pull/42",
      state: "open" as const,
      draft: false,
      sourceBranch: "fix/session",
      targetBranch: "main",
    };
    const linked = {
      id: "ws-a",
      name: "Existing checkout",
      kind: "workspace",
      profileId: "profile-a",
      gitRoots: ["/a"],
      quickfix: {
        githubPullRequestSource: {
          connectionId: "gh",
          origin: account.hostUrl,
          repository: "acme/original",
          nodeId: pullRequest.pullRequestNodeId,
          number: pullRequest.number,
        },
      },
      githubWorkItems: [
        {
          ref: {
            origin: account.hostUrl,
            connectionId: "gh",
            issueId: "100",
            repository: "acme/original",
            number: 44,
          },
          summary: issue.title,
          status: "open",
        },
      ],
    };
    const payload = {
      github: { connections: [account] },
      appState: {
        activeProfileId: "profile-b",
        windowSlots: [{ id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" }],
        settings: { integrations: { github: { connections: [account] } } },
        workspaces: [linked, { ...linked, id: "ws-b", profileId: "profile-b" }],
      },
    };
    const ctx = makeCtx(payload);
    ctx.activateWorkspace = vi.fn().mockResolvedValue(undefined);
    const actions = createDialogActions(ctx);
    actions.openGitHubIssueDevelopment(issue);
    const { getLinkedWorkspaces, openLinkedWorkspace } = ctx.overlayProps.value;
    expect(getLinkedWorkspaces().map(({ id }: { id: string }) => id)).toEqual(["ws-a"]);
    await expect(openLinkedWorkspace("ws-b")).rejects.toThrow("no longer linked");

    ctx.payload.value = { ...payload, github: { connections: [{ ...account, hostUrl: "https://other.example" }] } };
    expect(getLinkedWorkspaces()).toEqual([]);
    await expect(openLinkedWorkspace("ws-a")).rejects.toThrow("no longer linked");
    expect(ctx.activateWorkspace).not.toHaveBeenCalled();

    ctx.payload.value = payload;
    await openLinkedWorkspace("ws-a");
    expect(ctx.activateWorkspace).toHaveBeenCalledExactlyOnceWith("ws-a");
    expect(ctx.overlay.value).toBeNull();

    actions.openGitHubPullRequestDevelopment(account.id, { ...pullRequest, pullRequestNodeId: "PR_different" });
    expect(ctx.overlayProps.value.getLinkedWorkspaces()).toEqual([]);
    actions.openGitHubPullRequestDevelopment(account.id, pullRequest);
    const prOptions = ctx.overlayProps.value;
    expect(prOptions.getLinkedWorkspaces().map(({ id }: { id: string }) => id)).toEqual(["ws-a"]);
    await expect(prOptions.openLinkedWorkspace("ws-b")).rejects.toThrow("no longer linked");
    ctx.payload.value = { ...payload, github: { connections: [{ ...account, accessDenied: true }] } };
    expect(prOptions.getLinkedWorkspaces()).toEqual([]);
    await expect(prOptions.openLinkedWorkspace("ws-a")).rejects.toThrow("no longer linked");
    ctx.payload.value = payload;
    await prOptions.openLinkedWorkspace("ws-a");
    expect(ctx.activateWorkspace).toHaveBeenCalledTimes(2);
    expect(ctx.overlay.value).toBeNull();
  });
});

describe("createDialogActions.openGitLabIssueDevelopment", () => {
  it("pins the issue connection and revalidates the persisted project/iid link before activation", async () => {
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-a" } };
    const connection = {
      id: "gl-1",
      enabled: true,
      profileId: "profile-a",
      hostUrl: "https://gitlab.example/prefix",
      currentUserId: "27",
    };
    const issue: GitLabIssue = {
      provider: "gitlab",
      connectionId: connection.id,
      projectId: 42,
      project: "acme/payments",
      id: 7001,
      iid: 7,
      title: "Retry failed payments",
      description: "",
      state: "opened",
      webUrl: "https://gitlab.example/prefix/acme/payments/-/issues/7",
      createdAt: "2026-03-17T10:00:00Z",
      updatedAt: "2026-03-17T10:05:00Z",
      assignees: [],
      labels: [],
      confidential: false,
      permissions: {
        edit: true,
        comment: true,
        internalNote: true,
        assign: true,
        label: true,
        close: true,
        reopen: true,
      },
    };
    const linked = {
      id: "ws-a",
      name: "Issue workspace",
      profileId: "profile-a",
      quickfix: null,
      gitlabIssueSource: {
        connectionId: connection.id,
        projectId: issue.projectId,
        projectPath: issue.project,
        iid: issue.iid,
        origin: "https://gitlab.example/prefix",
        accountFingerprint: "a".repeat(64),
        accountIdentity: "id:27",
        webUrl: issue.webUrl,
        title: issue.title,
      },
    };
    const payload = {
      gitlab: { connections: [connection] },
      appState: {
        windowSlots: [{ id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" }],
        workspaces: [linked, { ...linked, id: "ws-other", profileId: "profile-b" }],
      },
    };
    const ctx = makeCtx(payload);
    ctx.activateWorkspace = vi.fn().mockResolvedValue(undefined);
    const actions = createDialogActions(ctx);
    actions.openGitLabIssueDevelopment(issue);

    expect(ctx.overlay.value).toBe("QuickFixWizardDialog");
    expect(ctx.overlayProps.value.provider).toBe("gitlab");
    expect(ctx.overlayProps.value.connections).toEqual([connection]);
    expect(ctx.overlayProps.value.gitLabIssue).toMatchObject({ connectionId: connection.id, projectId: 42, iid: 7 });
    const getLinkedWorkspaces = ctx.overlayProps.value.getLinkedWorkspaces as () => Array<{ id: string }>;
    const openLinkedWorkspace = ctx.overlayProps.value.openLinkedWorkspace as (id: string) => Promise<void>;
    expect(getLinkedWorkspaces().map(({ id }) => id)).toEqual(["ws-a"]);
    await expect(openLinkedWorkspace("ws-other")).rejects.toThrow("no longer linked");

    ctx.payload.value = { ...payload, gitlab: { connections: [{ ...connection, hostUrl: "https://other.example" }] } };
    expect(getLinkedWorkspaces()).toEqual([]);
    await expect(openLinkedWorkspace("ws-a")).rejects.toThrow("no longer linked");
    expect(ctx.activateWorkspace).not.toHaveBeenCalled();

    ctx.payload.value = { ...payload, gitlab: { connections: [{ ...connection, currentUserId: "28" }] } };
    expect(getLinkedWorkspaces()).toEqual([]);
    await expect(openLinkedWorkspace("ws-a")).rejects.toThrow("no longer linked");

    ctx.payload.value = payload;
    await openLinkedWorkspace("ws-a");
    expect(ctx.activateWorkspace).toHaveBeenCalledExactlyOnceWith("ws-a");
    expect(ctx.overlay.value).toBeNull();
  });
});

describe("createDialogActions.openProfilesDialog", () => {
  beforeEach(() => {
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-a" } };
  });

  it("marks this window's slot profile active instead of the global last-active profile", () => {
    const ctx = makeCtx({
      appState: {
        activeProfileId: "profile-b",
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [],
        windowSlots: [
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" },
          { id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" },
        ],
      },
    });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();

    expect(ctx.overlay.value).toBe("ProfilesDialog");
    expect(ctx.overlayProps.value.activeProfileId).toBe("profile-a");
  });

  it("uses the first open desktop profile as active in remote mode when remoteClient is absent", () => {
    const ctx = makeCtx({
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [],
        windowSlots: [{ id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();

    expect(ctx.overlay.value).toBe("ProfilesDialog");
    expect(ctx.overlayProps.value.activeProfileId).toBe("profile-b");
    // EVERY profile is selectable from remote — the viewer may open a
    // profile with no desktop window.
    expect(ctx.overlayProps.value.profiles).toEqual([
      { id: "profile-a", name: "A", color: "#fff" },
      { id: "profile-b", name: "B", color: "#fff" },
    ]);
  });

  it("uses the first open desktop profile as active in remote mode when remoteClient profile is deleted", () => {
    const ctx = makeCtx({
      remoteClient: { id: "session-a", profileId: "deleted-profile", activeWorkspaceId: "", activeSessionId: "" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [],
        windowSlots: [{ id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();

    expect(ctx.overlay.value).toBe("ProfilesDialog");
    expect(ctx.overlayProps.value.activeProfileId).toBe("profile-b");
    expect(ctx.overlayProps.value.profiles).toEqual([
      { id: "profile-a", name: "A", color: "#fff" },
      { id: "profile-b", name: "B", color: "#fff" },
    ]);
  });

  it("keeps the remote profile as active even when it has no desktop window (independent viewer)", () => {
    const ctx = makeCtx({
      remoteClient: { id: "session-a", profileId: "profile-a", activeWorkspaceId: "", activeSessionId: "" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [],
        // profile-a has NO desktop window — the remote binding still wins.
        windowSlots: [{ id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();

    expect(ctx.overlayProps.value.activeProfileId).toBe("profile-a");
  });

  it("optimistically scopes remote profile activation to the browser client", async () => {
    let resolveActivate: (value: unknown) => void = () => undefined;
    const activateProfile = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveActivate = resolve;
        }),
    );
    const ctx = makeCtx({
      remoteClient: { id: "session-a", profileId: "profile-a", activeWorkspaceId: "ws-a", activeSessionId: "ws-a:p1" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [
          { id: "ws-a", profileId: "profile-a", panels: [] },
          { id: "ws-b", profileId: "profile-b", panels: [] },
        ],
        windowSlots: [
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" },
          { id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" },
        ],
      },
    });
    ctx.getApi = () => ({ isRemote: true, activateProfile });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();
    const activation = (ctx.overlayProps.value.onActivate as (profileId: string) => Promise<void>)("profile-b");

    expect(ctx.payload.value.remoteClient).toMatchObject({
      profileId: "profile-b",
      activeWorkspaceId: "ws-b",
      activeSessionId: "",
    });

    const serverPayload = {
      ...ctx.payload.value,
      remoteClient: { id: "session-a", profileId: "profile-b", activeWorkspaceId: "ws-b", activeSessionId: "" },
    };
    resolveActivate(serverPayload);
    await activation;

    expect(activateProfile).toHaveBeenCalledWith("profile-b");
    expect(ctx.overlay.value).toBeNull();
  });

  it("desktop profile activation adopts restored session from this window slot", async () => {
    const serverPayload = {
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [
          { id: "ws-a", profileId: "profile-a", panels: [] },
          { id: "ws-b", profileId: "profile-b", panels: [{ id: "shell", command: "" }] },
        ],
        windowSlots: [
          { id: "win-a", profileId: "profile-b", activeWorkspaceId: "ws-b", activeSessionId: "ws-b:shell" },
        ],
      },
    };
    const activateProfile = vi.fn(() => Promise.resolve(serverPayload));
    const ctx = makeCtx({
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        workspaces: [
          { id: "ws-a", profileId: "profile-a", panels: [] },
          { id: "ws-b", profileId: "profile-b", panels: [{ id: "shell", command: "" }] },
        ],
        windowSlots: [{ id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a", activeSessionId: "" }],
      },
    });
    ctx.getApi = () => ({ isRemote: false, activateProfile });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();
    await (ctx.overlayProps.value.onActivate as (profileId: string) => Promise<void>)("profile-b");

    expect(ctx.activeSessionId.value).toBe("ws-b:shell");
    expect(ctx.activeViewId.value).toBe("ws-b:shell");
    expect(ctx.overlay.value).toBeNull();
  });

  it("opens the connect dialog on top of the profiles dialog and goes back to it", () => {
    const ctx = makeCtx({ appState: { profiles: [{ id: "profile-a", name: "A" }], workspaces: [], windowSlots: [] } });
    ctx.getApi = () => ({ isRemote: false });
    const actions = createDialogActions(ctx);

    actions.openProfilesDialog();
    (ctx.overlayProps.value.onConnect as () => void)();

    expect(ctx.overlay.value).toBe("PeerConnectDialog");
    expect(actions.dialogLayers.value.map((layer) => layer.name)).toEqual(["ProfilesDialog", "PeerConnectDialog"]);

    (ctx.overlayProps.value.onCancel as () => void)();

    expect(ctx.overlay.value).toBe("ProfilesDialog");
  });

  it("as a layer over Settings, goes back to Settings after cancel and after activating a profile", async () => {
    const activateProfile = vi.fn(() => Promise.resolve({ appState: { workspaces: [], windowSlots: [] } }));
    const ctx = makeCtx({ appState: { profiles: [{ id: "profile-a", name: "A" }], workspaces: [], windowSlots: [] } });
    ctx.getApi = () => ({ isRemote: false, activateProfile });
    const actions = createDialogActions(ctx);
    const names = () => actions.dialogLayers.value.map((layer) => layer.name);

    actions.openSettingsDialog();
    actions.openProfilesDialog({ subDialog: true });
    expect(names()).toEqual(["SettingsDialog", "ProfilesDialog"]);
    (ctx.overlayProps.value.onCancel as () => void)();
    expect(names()).toEqual(["SettingsDialog"]);

    actions.openProfilesDialog({ subDialog: true });
    await (ctx.overlayProps.value.onActivate as (profileId: string) => Promise<void>)("profile-a");
    expect(names()).toEqual(["SettingsDialog"]);
  });
});

it.each([
  ["github", "openGitHubConnectionDialog", "saveGitHubConnection"],
  ["gitea", "openGiteaConnectionDialog", "saveGiteaConnection"],
] as const)("returns to Credentials on cancel and save of a %s connection", async (provider, open, save) => {
  const ctx = makeCtx({
    appState: { settings: { integrations: { [provider]: { connections: [{ id: "conn-1" }] } } } },
  });
  ctx.getApi = () => ({ [save]: vi.fn(async () => ctx.payload.value) });
  const actions = createDialogActions(ctx);
  actions.openSettingsDialog({ initialTab: "credentials" });
  const settings = actions.dialogLayers.value[0];
  actions[open]("conn-1");
  expect(actions.dialogLayers.value.map((layer) => layer.name)).toEqual(["SettingsDialog", "ConnectionDialog"]);
  ctx.overlayProps.value.onCancel();
  expect(actions.dialogLayers.value).toEqual([settings]);
  actions[open]("conn-1");
  await ctx.overlayProps.value.onSave({ id: "conn-1" });
  expect(actions.dialogLayers.value).toEqual([settings]);
});

describe("createDialogActions.openRemoteAccessDialog", () => {
  const names = (actions: ReturnType<typeof createDialogActions>) => actions.dialogLayers.value.map((l) => l.name);

  it("opens on its own and closes everything", () => {
    const ctx = makeCtx({ appState: {} });
    const actions = createDialogActions(ctx);
    actions.openRemoteAccessDialog({ mode: "lan", focusSessions: true });
    expect(names(actions)).toEqual(["RemoteAccessDialog"]);
    expect(ctx.overlayProps.value).toMatchObject({ initialMode: "lan", focusSessions: true });
    (ctx.overlayProps.value.onClose as () => void)();
    expect(ctx.overlay.value).toBeNull();
  });

  it("stacks over Settings and goes back to it instead of closing it", () => {
    const ctx = makeCtx({ appState: {} });
    const actions = createDialogActions(ctx);
    actions.openSettingsDialog();
    actions.openRemoteAccessDialog({ mode: "mobile", mobileView: "account" });
    expect(names(actions)).toEqual(["SettingsDialog", "RemoteAccessDialog"]);
    expect(ctx.overlayProps.value).toMatchObject({ initialMode: "mobile", initialMobileView: "account" });
    (ctx.overlayProps.value.onClose as () => void)();
    expect(names(actions)).toEqual(["SettingsDialog"]);
    expect(ctx.overlay.value).toBe("SettingsDialog");
  });

  it("does not stack a second Remote Access over itself", () => {
    const ctx = makeCtx({ appState: {} });
    const actions = createDialogActions(ctx);
    actions.openSettingsDialog();
    actions.openRemoteAccessDialog({ mode: "lan" });
    actions.openRemoteAccessDialog({ mode: "mobile", mobileView: "phones" });
    expect(names(actions)).toEqual(["SettingsDialog", "RemoteAccessDialog"]);
  });
  it("a Settings autosave adopts its payload without changing a layer opened while it was saving", async () => {
    let finish!: (payload: AnyApi) => void;
    const ctx = makeCtx({ appState: {} });
    ctx.getApi = () => ({ updateSettings: () => new Promise((resolve) => (finish = resolve)) });
    const actions = createDialogActions(ctx);
    actions.openSettingsDialog();
    const saving = actions.persistSettings({ theme: "dark" });
    actions.openRemoteAccessDialog({ mode: "lan" });
    finish({ appState: { settings: { theme: "dark" } } });
    await saving;
    const [settings, layer] = actions.dialogLayers.value;
    expect(ctx.payload.value.appState.settings.theme).toBe("dark");
    expect(settings!.name).toBe("SettingsDialog");
    expect(layer!.props).not.toHaveProperty("saveCompleted");
    expect(ctx.overlayProps.value).not.toHaveProperty("saveCompleted");
  });

  it("is what the retired Mobile and Remote access Settings tabs open", () => {
    const mobile = makeCtx({ appState: {} });
    const mobileActions = createDialogActions(mobile);
    mobileActions.openSettingsDialog({ initialTab: "mobile", initialMobileView: "phones" });
    expect(names(mobileActions)).toEqual(["RemoteAccessDialog"]);
    expect(mobile.overlayProps.value).toMatchObject({ initialMode: "mobile", initialMobileView: "phones" });

    const remote = makeCtx({ appState: {} });
    const remoteActions = createDialogActions(remote);
    remoteActions.openSettingsDialog({ initialTab: "remote" });
    expect(names(remoteActions)).toEqual(["RemoteAccessDialog"]);
    expect(remote.overlayProps.value).toMatchObject({ focusSessions: true });
  });
});

describe("createDialogActions.openNewTabDialog SSH-tools forwarding", () => {
  it("forwards the tab-scoped opt-in to local panel creation", async () => {
    const ctx = makeCtx({ appState: { workspaces: [] } });
    const quickAddTemplateTab = vi.fn(async () => undefined);
    ctx.quickAddTemplateTab = quickAddTemplateTab;
    const actions = createDialogActions(ctx);

    actions.openNewTabDialog();
    const props = ctx.overlayProps.value as AnyApi;
    await props.onSubmit({ title: "Claude", command: "claude", sshMcpEnabled: true });

    expect(quickAddTemplateTab).toHaveBeenCalledWith("claude", "Claude", "", {
      kind: undefined,
      sshHostId: undefined,
      sshInline: undefined,
      sshMcpEnabled: true,
    });
  });
});

describe("createDialogActions isolation wiring for tabs", () => {
  it("tells the new-tab dialog whether the active workspace is isolated and forwards the isolated-shell choice", async () => {
    const ctx = makeCtx({
      appState: { workspaces: [] },
      workspace: { workspace: { id: "w", kind: "terminal", cwd: "/x", sandboxEnabled: true } },
    });
    const quickAddTemplateTab = vi.fn(async () => undefined);
    ctx.quickAddTemplateTab = quickAddTemplateTab;
    const actions = createDialogActions(ctx);

    actions.openNewTabDialog();
    const props = ctx.overlayProps.value as AnyApi;
    expect(props).toMatchObject({ workspaceIsolation: "isolated", workspaceCwd: "/x" });
    await props.onSubmit({ title: "Shell", command: "", sandboxShell: true });
    expect(quickAddTemplateTab).toHaveBeenCalledWith("", "Shell", "", expect.objectContaining({ sandboxShell: true }));
  });

  it.each([
    [{ kind: "terminal" }, "plain"],
    [{ kind: "task", sandboxEnabled: true }, "n/a"],
    [{ kind: "docker" }, "n/a"],
  ])("labels %j as %s", (workspace, expected) => {
    const ctx = makeCtx({ appState: { workspaces: [] }, workspace: { workspace } });
    createDialogActions(ctx).openNewTabDialog();
    expect((ctx.overlayProps.value as AnyApi).workspaceIsolation).toBe(expected);
  });

  it("saves the isolated-shell choice on the tab and drops it when switched off", async () => {
    const saveWorkspace = vi.fn(async (workspace: AnyApi) => ({ appState: { workspaces: [workspace] } }));
    const workspace = {
      id: "w",
      kind: "terminal",
      cwd: "/x",
      sandboxEnabled: true,
      panels: [{ id: "p", title: "Shell", command: "", sandboxShell: true }],
    };
    const ctx = makeCtx({ appState: { workspaces: [workspace] } });
    ctx.getApi = () => ({ saveWorkspace });
    ctx.getPanelByViewId = () => ({ workspace, panel: workspace.panels[0] });
    const actions = createDialogActions(ctx);

    actions.editTabWithDialog("w:p");
    const props = ctx.overlayProps.value as AnyApi;
    expect(props).toMatchObject({ workspaceIsolation: "isolated", sandboxShell: true });
    await props.onSubmit({ title: "Shell", command: "", sandboxShell: false });
    expect(saveWorkspace.mock.calls[0][0].panels[0]).not.toHaveProperty("sandboxShell");
  });
});

describe("createDialogActions profile-aware saves", () => {
  beforeEach(() => {
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-b" } };
  });

  it("saves Azure connections under this desktop window's profile", async () => {
    const saveAzureConnection = vi.fn((draft: AnyApi) => Promise.resolve({ payload: { ok: true, draft } }));
    const ctx = makeCtx({
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        settings: { integrations: { azureDevops: { connections: [] } } },
        windowSlots: [
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" },
          { id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" },
        ],
      },
    });
    ctx.getApi = () => ({ isRemote: false, saveAzureConnection });
    const actions = createDialogActions(ctx);

    actions.openAzureConnectionDialog();
    await (ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "az-1" });

    expect(saveAzureConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "az-1", profileId: "profile-b" }));
  });

  it("saves GitHub connections under the remote client's profile", async () => {
    const saveGitHubConnection = vi.fn((draft: AnyApi) => Promise.resolve({ payload: { ok: true, draft } }));
    const ctx = makeCtx({
      remoteClient: { id: "remote-a", profileId: "profile-b", activeWorkspaceId: "ws-b", activeSessionId: "" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        settings: { integrations: { github: { connections: [] } } },
        windowSlots: [{ id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true, saveGitHubConnection });
    const actions = createDialogActions(ctx);

    actions.openGitHubConnectionDialog();
    await (ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "gh-1" });

    expect(saveGitHubConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "gh-1", profileId: "profile-b" }));
  });

  it("remote saves use the remote viewer's profile even when it has no desktop window", async () => {
    // profile-b is the remote client's binding; no desktop window shows it.
    // The connection must still land in profile-b — the remote client is an
    // independent viewer.
    const saveGitHubConnection = vi.fn((draft: AnyApi) => Promise.resolve({ payload: { ok: true, draft } }));
    const ctx = makeCtx({
      remoteClient: { id: "remote-a", profileId: "profile-b", activeWorkspaceId: "ws-b", activeSessionId: "" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        settings: { integrations: { github: { connections: [] } } },
        windowSlots: [{ id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true, saveGitHubConnection });
    const actions = createDialogActions(ctx);

    actions.openGitHubConnectionDialog();
    await (ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "gh-1" });

    expect(saveGitHubConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "gh-1", profileId: "profile-b" }));
  });

  it("falls back to the first open desktop profile for remote saves when the remote profile was deleted", async () => {
    const saveGitHubConnection = vi.fn((draft: AnyApi) => Promise.resolve({ payload: { ok: true, draft } }));
    const ctx = makeCtx({
      remoteClient: { id: "remote-a", profileId: "profile-deleted", activeWorkspaceId: "", activeSessionId: "" },
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        settings: { integrations: { github: { connections: [] } } },
        windowSlots: [{ id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" }],
      },
    });
    ctx.getApi = () => ({ isRemote: true, saveGitHubConnection });
    const actions = createDialogActions(ctx);

    actions.openGitHubConnectionDialog();
    await (ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "gh-1" });

    expect(saveGitHubConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "gh-1", profileId: "profile-a" }));
  });

  it("auto-detects task parent within this desktop window's profile", async () => {
    const createTaskWorkspace = vi.fn((config: AnyApi) => Promise.resolve({ payload: { ok: true, config } }));
    const ctx = makeCtx({
      appState: {
        profiles: [
          { id: "profile-a", name: "A", color: "#fff" },
          { id: "profile-b", name: "B", color: "#fff" },
        ],
        settings: {},
        workspaces: [
          { id: "ws-a", name: "Repo A", profileId: "profile-a", cwd: "C:\\repo", kind: "terminal", panels: [] },
          { id: "ws-b", name: "Repo B", profileId: "profile-b", cwd: "C:\\repo", kind: "terminal", panels: [] },
        ],
        windowSlots: [
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "ws-a" },
          { id: "win-b", profileId: "profile-b", activeWorkspaceId: "ws-b" },
        ],
      },
      workspace: {
        workspace: { id: "ws-b", name: "Repo B", profileId: "profile-b", cwd: "C:\\repo", kind: "terminal" },
      },
    });
    ctx.getApi = () => ({ isRemote: false, createTaskWorkspace });
    const actions = createDialogActions(ctx);

    actions.openTaskWorkspaceDialog();
    await (ctx.overlayProps.value.onSubmit as (draft: AnyApi) => Promise<void>)({
      cwd: "C:\\repo",
      name: "Task",
      icon: "T",
      color: "#fff",
      notes: "",
      task: { description: "Do work", maxRounds: 10 },
      panels: [],
    });

    expect(createTaskWorkspace).toHaveBeenCalledWith(expect.objectContaining({ parentWorkspaceId: "ws-b" }));
  });

  it("seeds cwd from the kebab-clicked workspace, not the active one", async () => {
    const createTaskWorkspace = vi.fn((config: AnyApi) => Promise.resolve({ payload: { ok: true, config } }));
    const ctx = makeCtx({
      appState: {
        profiles: [{ id: "profile-a", name: "A", color: "#fff" }],
        settings: {},
        workspaces: [
          { id: "ws-active", name: "Azure", profileId: "profile-a", cwd: "C:\\active", kind: "azure", panels: [] },
          { id: "ws-clicked", name: "orders", profileId: "profile-a", cwd: "C:\\orders", kind: "terminal", panels: [] },
        ],
        // This describe block's beforeEach sets the current window to "win-b" —
        // its slot must be present for currentProfileId() to resolve it (sibling
        // tests in this block all include it; this one was missing it).
        windowSlots: [{ id: "win-b", profileId: "profile-a", activeWorkspaceId: "ws-active" }],
      },
      // Active workspace context points at the Azure workspace.
      workspace: {
        workspace: { id: "ws-active", name: "Azure", profileId: "profile-a", cwd: "C:\\active", kind: "azure" },
      },
    });
    ctx.getApi = () => ({ isRemote: false, createTaskWorkspace });
    const actions = createDialogActions(ctx);

    // Kebab menu on the (non-active) orders workspace passes its id.
    actions.openTaskWorkspaceDialog("ws-clicked");

    // The draft cwd must come from the clicked workspace, not the active one.
    expect((ctx.overlayProps.value.workspace as AnyApi).cwd).toBe("C:\\orders");
    expect((ctx.overlayProps.value.workspace as AnyApi).jiraMcpEnabled).toBe(false);

    await (ctx.overlayProps.value.onSubmit as (draft: AnyApi) => Promise<void>)({
      cwd: "C:\\orders",
      name: "Task",
      icon: "T",
      color: "#fff",
      notes: "",
      task: { description: "Do work", maxRounds: 10 },
      panels: [],
      jiraMcpEnabled: true,
      githubMcpEnabled: true,
    });

    expect(createTaskWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ parentWorkspaceId: "ws-clicked", jiraMcpEnabled: true, githubMcpEnabled: true }),
    );
  });

  // Category D (code-review batch, 2026-07): recheckClaude/checkProviders
  // background refreshes used to swallow a rejection with a bare `.catch(()
  // => {})` — the dialog silently kept showing stale provider availability.
  // They now log via rlog; this confirms the rejection no longer escapes as
  // an unhandled promise rejection and the warning is logged.
  it("openTaskWorkspaceDialog: a rejected recheckClaude logs a warning instead of throwing", async () => {
    // checkProviders() is no longer called from here — WorkspaceDialog.vue's
    // own onMounted is the single call site now (the redundant polling
    // channel through providerAvailabilityRef was dead weight; see review
    // 2026-07 §5.4).
    const logRenderer = vi.fn();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-b" }, logRenderer };
    const ctx = makeCtx({
      appState: {
        profiles: [{ id: "profile-a", name: "A", color: "#fff" }],
        settings: {},
        workspaces: [],
        windowSlots: [{ id: "win-b", profileId: "profile-a", activeWorkspaceId: "ws-a" }],
      },
    });
    ctx.getApi = () => ({
      isRemote: false,
      recheckClaude: () => Promise.reject(new Error("claude cli not found")),
    });
    const actions = createDialogActions(ctx);

    actions.openTaskWorkspaceDialog();
    // Let the background recheckClaude() promise settle.
    await Promise.resolve();
    await Promise.resolve();

    const warnCalls = logRenderer.mock.calls.filter((c) => c[0] === "warn");
    expect(warnCalls.some((c) => c[1].includes("recheckClaude"))).toBe(true);
  });
});

describe("createDialogActions.openCompanionAgentDialog", () => {
  it("opens CompanionAgentDialog with the exact sourceSessionId", () => {
    const ctx = makeCtx({ appState: { workspaces: [] } });
    const actions = createDialogActions(ctx);

    actions.openCompanionAgentDialog("ws-source:panel-source");

    expect(ctx.overlay.value).toBe("CompanionAgentDialog");
    expect(ctx.overlayProps.value.sourceSessionId).toBe("ws-source:panel-source");
  });

  it("on submit: creates the companion task, then starts it, merging both payloads and closing the dialog", async () => {
    const createCompanionTask = vi.fn(() =>
      Promise.resolve({ workspaceId: "ws-companion", payload: { appState: { workspaces: [{ id: "ws-companion" }] } } }),
    );
    const startTask = vi.fn(() =>
      Promise.resolve({ payload: { appState: { workspaces: [{ id: "ws-companion-started" }] } } }),
    );
    const ctx = makeCtx({ appState: { workspaces: [] } });
    ctx.getApi = () => ({ createCompanionTask, startTask });
    const actions = createDialogActions(ctx);

    actions.openCompanionAgentDialog("ws-source:panel-source");
    const submitPayload = {
      sourceSessionId: "ws-source:panel-source",
      companionRole: "reviewer",
      companionProvider: { providerId: "codex", model: "gpt-5.6-sol", skipPermissions: false },
      focus: "",
      maxRounds: 10,
    };
    await (ctx.overlayProps.value.onSubmit as (p: AnyApi) => Promise<void>)(submitPayload);

    expect(createCompanionTask).toHaveBeenCalledWith(submitPayload);
    expect(startTask).toHaveBeenCalledWith({ workspaceId: "ws-companion" });
    expect(ctx.overlay.value).toBeNull(); // dialog closed
    expect((ctx.payload.value as AnyApi).appState.workspaces[0].id).toBe("ws-companion-started");
  });

  it("on a backend rejection, re-throws so the dialog's inline error banner renders it and never calls startTask", async () => {
    const createCompanionTask = vi.fn(() => Promise.reject(new Error("Another companion loop is already attached")));
    const startTask = vi.fn();
    const ctx = makeCtx({ appState: { workspaces: [] } });
    ctx.getApi = () => ({ createCompanionTask, startTask });
    const actions = createDialogActions(ctx);

    actions.openCompanionAgentDialog("ws-source:panel-source");
    await expect(
      (ctx.overlayProps.value.onSubmit as (p: AnyApi) => Promise<void>)({ sourceSessionId: "ws-source:panel-source" }),
    ).rejects.toThrow("Another companion loop is already attached");

    expect(startTask).not.toHaveBeenCalled();
    // Dialog stays open — openCompanionAgentDialog never calls closeDialog on failure.
    expect(ctx.overlay.value).toBe("CompanionAgentDialog");
  });
});

// Regression: doStartTask caught a failed start and only console.error'd it.
// Its callers (dashboard Start, sidebar play) wrap the call in try/catch with
// a toast, but the rejection never reached them — Start just did nothing.
describe("createDialogActions.startTaskWithHookCheck surfaces a failed start", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("shows (and so logs) the start failure instead of swallowing it", async () => {
    const ctx = makeCtx({
      appState: { settings: { notifications: { agentHook: true } }, workspaces: [{ id: "task-1" }] },
    });
    ctx.getApi = () => ({
      getClaudeHookStatus: async () => ({ status: "configured" }),
      startTask: async () => {
        throw new Error("Error invoking remote method 'task:start': Error: Another task agent is currently running");
      },
    });
    const actions = createDialogActions(ctx);

    await actions.startTaskWithHookCheck("task-1");

    const event = useNotificationStore().sessions[0]?.events[0];
    expect(event?.title).toBe("Task start failed");
    expect(event?.body).toBe("Another task agent is currently running");
  });

  it("reports a failed hook setup and still starts the task", async () => {
    const ctx = makeCtx({
      appState: { settings: { notifications: { agentHook: true } }, workspaces: [{ id: "task-1" }] },
    });
    const startTask = vi.fn(async () => ({ payload: null }));
    ctx.getApi = () => ({
      getClaudeHookStatus: async () => ({ status: "missing" }),
      configureClaudeHook: async () => {
        throw new Error("settings.json is read-only");
      },
      startTask,
    });
    const actions = createDialogActions(ctx);

    await actions.startTaskWithHookCheck("task-1");
    await (ctx.overlayProps.value.onConfigure as () => Promise<void>)();

    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Agent hook setup failed");
    expect(startTask).toHaveBeenCalledWith({ workspaceId: "task-1" });
  });
});

describe("createDialogActions.openWorkspaceDialog agent preparation", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-a" } };
  });

  it("does not start preparation when saving the edited parent workspace fails", async () => {
    const workspace = {
      id: "parent-1",
      kind: "azure",
      profileId: "profile-a",
      name: "Parent",
      panels: [{ id: "agent", title: "Claude", command: "claude", shell: true }],
    };
    const saveWorkspace = vi.fn().mockRejectedValue(new Error("Disk is read-only"));
    const startReviewAgentPreparation = vi.fn();
    const ctx = makeCtx({ appState: { workspaces: [workspace] } });
    ctx.getApi = () => ({ saveWorkspace, startReviewAgentPreparation });
    const actions = createDialogActions(ctx);

    actions.openWorkspaceDialog(workspace);
    await expect(
      (ctx.overlayProps.value.onPrepareAgent as (request: AnyApi) => Promise<void>)({
        workspace,
        selection: {
          provider: "azure-devops",
          connectionId: "az-1",
          projectName: "Project",
          repositoryId: "repo-1",
          panelId: "agent",
        },
      }),
    ).rejects.toThrow("Disk is read-only");

    expect(startReviewAgentPreparation).not.toHaveBeenCalled();
    expect(ctx.overlay.value).toBe("WorkspaceDialog");
  });
});

describe("createDialogActions.createWorktreeWithDialog", () => {
  it("single-repo workspace uses WorktreeDialog (no repo picker) and closes once the worktree exists", async () => {
    const ctx = makeCtx({ appState: { workspaces: [{ id: "ws-1", cwd: "/repo" }] } });
    ctx.createWorktree = vi.fn(async () => undefined);
    const actions = createDialogActions(ctx);

    actions.createWorktreeWithDialog("ws-1");

    expect(ctx.overlay.value).toBe("WorktreeDialog");
    expect(ctx.overlayProps.value.repoChoices).toEqual([]);
    await (ctx.overlayProps.value.onSubmit as (p: AnyApi) => Promise<void>)({ name: "feature/x", rootPath: "" });
    expect(ctx.createWorktree).toHaveBeenCalledWith("ws-1", "feature/x", "");
    expect(ctx.overlay.value).toBeNull();
  });

  // Regression: the dialog used to close BEFORE the create, so a backend
  // refusal (e.g. a branch name with `/`) left the user with nothing at all.
  it("a backend rejection re-throws for the inline banner and keeps the dialog open", async () => {
    const ctx = makeCtx({ appState: { workspaces: [{ id: "ws-1", cwd: "/repo" }] } });
    ctx.createWorktree = vi.fn(() =>
      Promise.reject(new Error("Failed to create git worktree: fatal: a branch named 'x' already exists")),
    );
    const actions = createDialogActions(ctx);

    actions.createWorktreeWithDialog("ws-1");
    await expect(
      (ctx.overlayProps.value.onSubmit as (p: AnyApi) => Promise<void>)({ name: "x", rootPath: "" }),
    ).rejects.toThrow("a branch named 'x' already exists");

    expect(ctx.overlay.value).toBe("WorktreeDialog");
  });

  it("uses the only nested Git root for both the branch list and the worktree destination", () => {
    const ctx = makeCtx({ appState: { workspaces: [{ id: "ws-1", cwd: "/stack", gitRoots: ["/stack/a"] }] } });
    createDialogActions(ctx).createWorktreeWithDialog("ws-1");
    expect(ctx.overlayProps.value.repoChoices).toEqual([]);
    expect(ctx.overlayProps.value.preselectedRootPath).toBe("/stack/a");
  });

  it("multi-repo workspace offers every git root and preselects the requested one", () => {
    const ctx = makeCtx({
      appState: { workspaces: [{ id: "ws-1", cwd: "/stack", gitRoots: ["/stack/a", "/stack/b"] }] },
    });
    const actions = createDialogActions(ctx);

    actions.createWorktreeWithDialog("ws-1", { preselectedRootPath: "/stack/b" });

    expect((ctx.overlayProps.value.repoChoices as AnyApi[]).map((c) => c.value)).toEqual(["/stack/a", "/stack/b"]);
    expect(ctx.overlayProps.value.preselectedRootPath).toBe("/stack/b");
  });
});

// makeOpenConnectionDialog is the factory behind openAzureConnectionDialog /
// openGitHubConnectionDialog. These tests exercise it directly (not through
// createDialogActions) to prove "azure" vs "github" config wires the right
// provider prop, settings key, and save-transport method — both open the
// same ConnectionDialog component.
describe("makeOpenConnectionDialog", () => {
  function makeDeps() {
    const dialogCalls: Array<{ name: string; props: Record<string, unknown> }> = [];
    const openDialog = (name: string, props: Record<string, unknown> = {}) => dialogCalls.push({ name, props });
    const closeDialog = vi.fn();
    const currentProfileId = () => "profile-a";
    return { dialogCalls, openDialog, closeDialog, currentProfileId };
  }

  (
    [
      { provider: "azure", settingsKey: "azureDevops" },
      { provider: "github", settingsKey: "github" },
    ] as const
  ).forEach(({ provider, settingsKey }) => {
    it(`${provider}: opens ConnectionDialog(provider=${provider}) seeded from integrations.${settingsKey} and saves via the ${provider} transport method`, async () => {
      const saveConnection = vi.fn(async (_api: AnyApi, draft: unknown) => ({ payload: { saved: draft } }));
      const ctx = {
        payload: shallowRef({
          appState: {
            settings: {
              integrations: {
                [settingsKey]: {
                  reviewRoot: "/repos",
                  connections: [{ id: "conn-1", name: "Existing" }],
                },
              },
            },
          },
        }),
        getApi: () => ({}),
        adoptPayload: (next: AnyApi) => {
          ctx.payload.value = next;
        },
      } as AnyApi;
      const { dialogCalls, openDialog, closeDialog, currentProfileId } = makeDeps();
      const open = makeOpenConnectionDialog(ctx, openDialog, closeDialog, currentProfileId, {
        settingsKey,
        provider,
        saveConnection,
      });

      open("conn-1");

      expect(dialogCalls).toHaveLength(1);
      expect(dialogCalls[0].name).toBe("ConnectionDialog");
      expect(dialogCalls[0].props.provider).toBe(provider);
      expect(dialogCalls[0].props.connection).toEqual({ id: "conn-1", name: "Existing" });
      expect(dialogCalls[0].props.defaultReviewRoot).toBe("/repos");

      const onSave = dialogCalls[0].props.onSave as (draft: AnyApi) => Promise<void>;
      await onSave({ id: "conn-1", name: "Updated" });

      expect(saveConnection).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: "conn-1", name: "Updated", profileId: "profile-a" }),
      );
      expect(ctx.payload.value).toEqual({
        saved: expect.objectContaining({ id: "conn-1", name: "Updated", profileId: "profile-a" }),
      });
      expect(closeDialog).toHaveBeenCalledTimes(1);
    });
  });
});

// makeOpenQuickFixWizard is the factory behind openQuickFixWizard (Azure) and
// openGitHubQuickFixWizard. Every wizard passes its own `provider` prop to
// QuickFixWizardDialog (the dialog has no default, so it can never run as Azure by accident).
describe("makeOpenQuickFixWizard", () => {
  function makeDeps() {
    const dialogCalls: Array<{ name: string; props: Record<string, unknown> }> = [];
    const openDialog = (name: string, props: Record<string, unknown> = {}) => dialogCalls.push({ name, props });
    const closeDialog = vi.fn();
    const currentProfileId = () => "profile-a";
    return { dialogCalls, openDialog, closeDialog, currentProfileId };
  }

  function makeQuickFixCtx(connections: AnyApi[]) {
    const ctx = {
      payload: shallowRef({
        appState: { settings: { integrations: { github: { connections }, azureDevops: { connections } } } },
      }),
      activeViewId: ref<string | null>("some-view"),
      splitGroup: ref<AnyApi>({ layout: "grid", viewIds: [] }),
      adoptPayload: (next: AnyApi) => {
        ctx.payload.value = next;
      },
    } as AnyApi;
    return ctx;
  }

  it('github: passes provider: "github" in QuickFixWizardDialog props', () => {
    const ctx = makeQuickFixCtx([{ id: "gh-1", enabled: true, profileId: "profile-a" }]);
    const { dialogCalls, openDialog, closeDialog, currentProfileId } = makeDeps();
    const openConnectionDialog = vi.fn();
    const open = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
      settingsKey: "github",
      dialogProvider: "github",
      openConnectionDialog,
    });

    open();

    expect(dialogCalls).toHaveLength(1);
    expect(dialogCalls[0].name).toBe("QuickFixWizardDialog");
    expect(dialogCalls[0].props.provider).toBe("github");
    expect(openConnectionDialog).not.toHaveBeenCalled();
  });

  it('azure: passes provider: "azure" so the dialog never defaults to Azure DevOps', () => {
    const ctx = makeQuickFixCtx([{ id: "az-1", enabled: true, profileId: "profile-a" }]);
    const { dialogCalls, openDialog, closeDialog, currentProfileId } = makeDeps();
    const open = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
      settingsKey: "azureDevops",
      dialogProvider: "azure",
      openConnectionDialog: vi.fn(),
    });

    open();

    expect(dialogCalls).toHaveLength(1);
    expect(dialogCalls[0].props.provider).toBe("azure");
  });

  it("falls back to opening the connection dialog when no connections exist for this profile", () => {
    const ctx = makeQuickFixCtx([]);
    const { openDialog, closeDialog, currentProfileId } = makeDeps();
    const openConnectionDialog = vi.fn();
    const open = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
      settingsKey: "github",
      dialogProvider: "github",
      openConnectionDialog,
    });

    open();

    expect(openConnectionDialog).toHaveBeenCalledWith("");
  });

  it("filters connections to the current profile before opening the wizard", () => {
    const ctx = makeQuickFixCtx([
      { id: "gh-a", enabled: true, profileId: "profile-a" },
      { id: "gh-b", enabled: true, profileId: "profile-b" },
    ]);
    const { dialogCalls, openDialog, closeDialog, currentProfileId } = makeDeps();
    const open = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
      settingsKey: "github",
      dialogProvider: "github",
      openConnectionDialog: vi.fn(),
    });

    open();

    expect((dialogCalls[0].props.connections as AnyApi[]).map((c) => c.id)).toEqual(["gh-a"]);
  });

  it("onCreate adopts the result payload and resets active view / split state", () => {
    const ctx = makeQuickFixCtx([{ id: "gh-1", enabled: true, profileId: "profile-a" }]);
    const { dialogCalls, openDialog, closeDialog, currentProfileId } = makeDeps();
    const open = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
      settingsKey: "github",
      dialogProvider: "github",
      openConnectionDialog: vi.fn(),
    });

    open();
    const onCreate = dialogCalls[0].props.onCreate as (result: AnyApi) => void;
    onCreate({ some: "payload" });

    expect(ctx.payload.value).toEqual({ some: "payload" });
    expect(ctx.activeViewId.value).toBeNull();
    expect(ctx.splitGroup.value).toBeNull();
    expect(closeDialog).toHaveBeenCalledTimes(1);
  });
});

describe("createDialogActions.openTabNotesDialog", () => {
  function makeNotesCtx(panel: AnyApi) {
    const workspace = { id: "ws-a", panels: [{ id: "other" }, panel] };
    const ctx = makeCtx({ appState: { workspaces: [workspace] }, workspace });
    const saveWorkspace = vi.fn(async (ws: AnyApi) => ({ appState: { workspaces: [ws] }, workspace: ws }));
    ctx.getApi = () => ({ saveWorkspace });
    ctx.getPanelByViewId = () => ({ workspace, panel });
    return { ctx, saveWorkspace };
  }

  function savedPanels(saveWorkspace: AnyApi) {
    return saveWorkspace.mock.calls[0][0].panels;
  }

  it("seeds the dialog with the panel's existing note", () => {
    const { ctx } = makeNotesCtx({ id: "p1", title: "Bug Jana", notes: "waiting on review" });

    createDialogActions(ctx).openTabNotesDialog("ws-a:p1");

    expect(ctx.overlay.value).toBe("TextAreaDialog");
    expect(ctx.overlayProps.value.value).toBe("waiting on review");
    expect(ctx.overlayProps.value.title).toBe("Notes — Bug Jana");
    // Without this the dialog refuses to submit a cleared box.
    expect(ctx.overlayProps.value.allowEmpty).toBe(true);
  });

  it("saves the note onto the matching panel only", async () => {
    const { ctx, saveWorkspace } = makeNotesCtx({ id: "p1", title: "Bug Jana" });
    const actions = createDialogActions(ctx);

    actions.openTabNotesDialog("ws-a:p1");
    await (ctx.overlayProps.value.onSubmit as AnyApi)("  TODO: wire up retry  ");

    expect(savedPanels(saveWorkspace)).toEqual([
      { id: "other" },
      { id: "p1", title: "Bug Jana", notes: "TODO: wire up retry" },
    ]);
    expect(ctx.overlay.value).toBe(null);
  });

  it("clears the note when the box is emptied", async () => {
    const { ctx, saveWorkspace } = makeNotesCtx({ id: "p1", title: "Bug Jana", notes: "old note" });
    const actions = createDialogActions(ctx);

    actions.openTabNotesDialog("ws-a:p1");
    await (ctx.overlayProps.value.onSubmit as AnyApi)("");

    expect(savedPanels(saveWorkspace)[1].notes).toBe("");
  });

  it("skips the save when the note is unchanged", async () => {
    const { ctx, saveWorkspace } = makeNotesCtx({ id: "p1", title: "Bug Jana", notes: "same" });
    const actions = createDialogActions(ctx);

    actions.openTabNotesDialog("ws-a:p1");
    await (ctx.overlayProps.value.onSubmit as AnyApi)("same");

    expect(saveWorkspace).not.toHaveBeenCalled();
    expect(ctx.overlay.value).toBe(null);
  });

  it("does nothing for a view id with no panel", () => {
    const { ctx } = makeNotesCtx({ id: "p1" });
    ctx.getPanelByViewId = () => null;

    createDialogActions(ctx).openTabNotesDialog("ws-a:nope");

    expect(ctx.overlay.value).toBe(null);
  });
});

describe("createDialogActions.editSshHostForView", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const inline = { host: "mini.local", username: "js", advanced: { launchVia: "ssh2" }, auth: { methods: ["agent"] } };
  function quickConnectCtx(extraLaunch = {}) {
    const workspace = {
      id: "ws",
      panels: [{ id: "p1", title: "@mini.local", launch: { kind: "ssh", sshInline: inline, ...extraLaunch } }],
    };
    const ctx = makeCtx({ appState: { ssh: { hosts: [] } }, workspace });
    ctx.getPanelByViewId = () => ({ workspace, panel: workspace.panels[0] });
    return ctx;
  }

  it("opens a quick-connect tab's connection as a new host and links the tab to it once saved", async () => {
    const ctx = quickConnectCtx();
    const saveWorkspace = vi.fn(async (next: AnyApi) => ({ workspace: next }));
    ctx.getApi = () => ({ saveWorkspace });
    const actions = createDialogActions(ctx);

    await actions.editSshHostForView("ws:p1");

    expect(ctx.overlay.value).toBe("SshHostEditor");
    const props = ctx.overlayProps.value as AnyApi;
    expect(props.host).toEqual(inline);
    expect(props.host.id).toBeUndefined();

    await props.onSaved({ ...inline, id: "host-1" });

    expect(saveWorkspace).toHaveBeenCalledTimes(1);
    expect(saveWorkspace.mock.calls[0][0].panels[0].launch).toEqual({ kind: "ssh", sshHostId: "host-1" });
  });

  it("tells the user when linking the tab to the saved host fails", async () => {
    const ctx = quickConnectCtx();
    ctx.getApi = () => ({
      saveWorkspace: async () => {
        throw new Error("disk full");
      },
    });
    const actions = createDialogActions(ctx);

    await actions.editSshHostForView("ws:p1");
    await (ctx.overlayProps.value as AnyApi).onSaved({ ...inline, id: "host-1" });

    const event = useNotificationStore().sessions[0]?.events[0];
    expect(event?.title).toBe("Host saved, but the tab could not be linked to it");
    expect(event?.body).toBe("disk full");
  });

  it("keeps the tmux target when the inline host becomes a saved host", async () => {
    const tmux = { name: "build", readOnly: true };
    const ctx = quickConnectCtx({ tmux });
    const saveWorkspace = vi.fn(async (next: AnyApi) => ({ workspace: next }));
    ctx.getApi = () => ({ saveWorkspace });
    await createDialogActions(ctx).editSshHostForView("ws:p1");
    await (ctx.overlayProps.value as AnyApi).onSaved({ ...inline, id: "host-1" });

    expect(saveWorkspace.mock.calls[0][0].panels[0].launch).toEqual({ kind: "ssh", sshHostId: "host-1", tmux });
  });

  it("reports a saved-host tab whose host was deleted instead of doing nothing", async () => {
    const workspace = { id: "ws", panels: [{ id: "p1", launch: { kind: "ssh", sshHostId: "gone" } }] };
    const ctx = makeCtx({ appState: { ssh: { hosts: [] } }, workspace });
    ctx.getPanelByViewId = () => ({ workspace, panel: workspace.panels[0] });
    const actions = createDialogActions(ctx);

    await actions.editSshHostForView("ws:p1");

    expect(ctx.overlay.value).toBeNull();
    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Cannot edit SSH host");
  });
});

describe("createDialogActions.editTabWithDialog on an SSH tab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function sshTabCtx(launchedSessions: AnyApi[] = [], extraLaunch = {}) {
    const host = { id: "host-1", host: "mini.local", username: "js" };
    const panel = {
      id: "p1",
      title: "mini",
      command: "",
      launch: { kind: "ssh", sshHostId: "host-1", ...extraLaunch },
    };
    const workspace = { id: "ws", panels: [panel], sessions: launchedSessions };
    const ctx = makeCtx({ appState: { ssh: { hosts: [host] } }, workspace });
    ctx.getPanelByViewId = () => ({ workspace, panel });
    return ctx;
  }

  it("opens EditTabDialog (not the host editor) flagged as an SSH tab", () => {
    const ctx = sshTabCtx();
    createDialogActions(ctx).editTabWithDialog("ws:p1");

    expect(ctx.overlay.value).toBe("EditTabDialog");
    const props = ctx.overlayProps.value as AnyApi;
    expect(props.mode).toBe("edit");
    expect(props.sshTab).toBe(true);
  });

  it("does not flag a local tab as an SSH tab", () => {
    const panel = { id: "p2", title: "sh", command: "" };
    const workspace = { id: "ws", panels: [panel], sessions: [] };
    const ctx = makeCtx({ appState: {}, workspace });
    ctx.getPanelByViewId = () => ({ workspace, panel });
    createDialogActions(ctx).editTabWithDialog("ws:p2");

    expect((ctx.overlayProps.value as AnyApi).sshTab).toBe(false);
  });

  it("saves the command and offers a reload when the tab is live", async () => {
    const ctx = sshTabCtx([{ sessionId: "ws:p1" }]);
    const saveWorkspace = vi.fn(async (next: AnyApi) => ({ workspace: next }));
    ctx.getApi = () => ({ saveWorkspace });
    createDialogActions(ctx).editTabWithDialog("ws:p1");

    await (ctx.overlayProps.value as AnyApi).onSubmit({ title: "mini", command: "claude" });

    expect(saveWorkspace.mock.calls[0][0].panels[0]).toMatchObject({ title: "mini", command: "claude" });
    expect(ctx.overlay.value).toBe("ConfirmDialog");
    expect((ctx.overlayProps.value as AnyApi).title).toBe("Reload tab now?");
  });

  it("saves a changed remote directory on the tab's launch and offers a reload", async () => {
    const ctx = sshTabCtx([{ sessionId: "ws:p1" }]);
    const saveWorkspace = vi.fn(async (next: AnyApi) => ({ workspace: next }));
    ctx.getApi = () => ({ saveWorkspace });
    createDialogActions(ctx).editTabWithDialog("ws:p1");
    expect((ctx.overlayProps.value as AnyApi).remoteCwd).toBe("");

    await (ctx.overlayProps.value as AnyApi).onSubmit({ title: "mini", command: "", remoteCwd: " ~/app " });

    expect(saveWorkspace.mock.calls[0][0].panels[0].launch).toEqual({
      kind: "ssh",
      sshHostId: "host-1",
      remoteCwd: "~/app",
    });
    expect((ctx.overlayProps.value as AnyApi).title).toBe("Reload tab now?");
  });

  it("persists changed tmux access and offers to reconnect the live tab", async () => {
    const ctx = sshTabCtx([{ sessionId: "ws:p1" }], { tmux: { name: "dev", readOnly: true } });
    const saveWorkspace = vi.fn(async (next: AnyApi) => ({ workspace: next }));
    const restartTerminal = vi.fn(async () => ({}));
    ctx.getApi = () => ({ saveWorkspace, restartTerminal });
    createDialogActions(ctx).editTabWithDialog("ws:p1");
    expect(ctx.overlayProps.value).toMatchObject({ tmux: { name: "dev", readOnly: true }, sshTabHostId: "host-1" });

    await (ctx.overlayProps.value as AnyApi).onSubmit({ title: "mini", command: "", tmux: { name: "dev" } });

    expect(saveWorkspace.mock.calls[0][0].panels[0].launch.tmux).toEqual({ name: "dev" });
    expect((ctx.overlayProps.value as AnyApi).message).toContain("tmux attachment changed");
    await (ctx.overlayProps.value as AnyApi).onConfirm();
    expect(restartTerminal).toHaveBeenCalledWith("ws:p1");
  });
});

describe("createDialogActions.openWorkspaceDialog per-repository create", () => {
  it("saves each draft in order, reports each success, activates only the first and closes", async () => {
    const ctx = makeCtx({ appState: { workspaces: [] } });
    const saved: AnyApi[] = [];
    const saveWorkspace = vi.fn(async (draft: AnyApi) => {
      saved.push(draft);
      return { appState: { workspaces: [...saved] } };
    });
    const activateWorkspace = vi.fn(async () => ({ appState: { workspaces: saved } }));
    ctx.getApi = () => ({ saveWorkspace, activateWorkspace });
    const actions = createDialogActions(ctx);
    actions.openWorkspaceDialog();
    const props = ctx.overlayProps.value as AnyApi;
    const onCreated = vi.fn();

    await props.onSubmitMany(
      [
        { id: "ws-a", cwd: "/r/a", panels: [{ id: "pa", command: "" }] },
        { id: "ws-b", cwd: "/r/b", panels: [{ id: "pb", command: "" }] },
      ],
      onCreated,
    );

    expect(saveWorkspace.mock.calls.map(([d]) => d.id)).toEqual(["ws-a", "ws-b"]);
    expect(saved.every((d) => d.profileId)).toBe(true);
    expect(onCreated.mock.calls.map(([d]) => d.id)).toEqual(["ws-a", "ws-b"]);
    expect(activateWorkspace).toHaveBeenCalledTimes(1);
    expect(activateWorkspace).toHaveBeenCalledWith("ws-a");
    expect(ctx.activeViewId.value).toBe("ws-a:pa");
    expect(ctx.overlay.value).toBeNull();
  });

  it("stops at the first failure, keeps the dialog open and has reported only what was saved", async () => {
    const ctx = makeCtx({ appState: { workspaces: [] } });
    const saveWorkspace = vi
      .fn()
      .mockResolvedValueOnce({ appState: { workspaces: [] } })
      .mockRejectedValueOnce(new Error("disk full"));
    const activateWorkspace = vi.fn();
    ctx.getApi = () => ({ saveWorkspace, activateWorkspace });
    const actions = createDialogActions(ctx);
    actions.openWorkspaceDialog();
    const props = ctx.overlayProps.value as AnyApi;
    const onCreated = vi.fn();

    await expect(
      props.onSubmitMany(
        [
          { id: "ws-a", cwd: "/r/a", panels: [] },
          { id: "ws-b", cwd: "/r/b", panels: [] },
          { id: "ws-c", cwd: "/r/c", panels: [] },
        ],
        onCreated,
      ),
    ).rejects.toThrow("disk full");
    expect(saveWorkspace).toHaveBeenCalledTimes(2);
    expect(onCreated.mock.calls.map(([d]) => d.id)).toEqual(["ws-a"]);
    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(ctx.overlay.value).toBe("WorkspaceDialog");
  });
});

describe("createDialogActions.openPluginWorkspaceDialog", () => {
  it("opens the workspace dialog prefilled from the plugin instead of asking for a template again", () => {
    const ctx = makeCtx({
      appState: { workspaces: [], tabTemplates: [] },
      plugins: [
        {
          id: "azure-devops",
          name: "Azure DevOps",
          icon: "AZ",
          color: "#0078d4",
          workspaceDefaults: { name: "Azure DevOps", kind: "azure", notes: "Azure DevOps inbox", panels: [] },
        },
      ],
    });
    const actions = createDialogActions(ctx);

    actions.openPluginWorkspaceDialog("azure-devops");

    expect(ctx.overlay.value).toBe("WorkspaceDialog");
    const workspace = (ctx.overlayProps.value as AnyApi).workspace;
    expect(workspace).toMatchObject({
      kind: "azure",
      pluginId: "azure-devops",
      source: "plugin",
      name: "Azure DevOps",
    });
  });

  it("falls back to an empty workspace dialog for a plugin without workspace defaults", () => {
    const ctx = makeCtx({ appState: { workspaces: [] }, plugins: [{ id: "bare", name: "Bare" }] });
    const actions = createDialogActions(ctx);

    actions.openPluginWorkspaceDialog("bare");

    expect(ctx.overlay.value).toBe("WorkspaceDialog");
    expect((ctx.overlayProps.value as AnyApi).workspace).toBeNull();
  });
});

describe("createDialogActions GitLab", () => {
  it("opens the connection dialog for GitLab with GitLab settings and saves under the viewer's profile, also remotely", async () => {
    const saveGitLabConnection = vi.fn((draft: AnyApi) => Promise.resolve({ payload: { ok: true, draft } }));
    const ctx = makeCtx({
      remoteClient: { id: "remote-a", profileId: "profile-b", activeWorkspaceId: "ws-b", activeSessionId: "" },
      appState: {
        profiles: [{ id: "profile-b", name: "B", color: "#fff" }],
        settings: {
          integrations: { gitlab: { reviewRoot: "/reviews", connections: [{ id: "gl-1", label: "GitLab" }] } },
        },
        windowSlots: [],
      },
    });
    ctx.getApi = () => ({ isRemote: true, saveGitLabConnection });
    const actions = createDialogActions(ctx);

    actions.openGitLabConnectionDialog("gl-1");

    expect(ctx.overlay.value).toBe("ConnectionDialog");
    expect(ctx.overlayProps.value).toMatchObject({
      provider: "gitlab",
      connection: { id: "gl-1" },
      defaultReviewRoot: "/reviews",
    });
    await (ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "gl-1" });
    expect(saveGitLabConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "gl-1", profileId: "profile-b" }));
    expect(ctx.overlay.value).toBe(null);
  });

  it("keeps the connection dialog open and rethrows when the save fails", async () => {
    const saveGitLabConnection = vi.fn(() => Promise.reject(new Error("401 Unauthorized")));
    const ctx = makeCtx({ appState: { profiles: [], settings: { integrations: { gitlab: { connections: [] } } } } });
    ctx.getApi = () => ({ isRemote: false, saveGitLabConnection });
    const actions = createDialogActions(ctx);

    actions.openGitLabConnectionDialog();
    await expect((ctx.overlayProps.value.onSave as (draft: AnyApi) => Promise<void>)({ id: "gl-1" })).rejects.toThrow(
      "401 Unauthorized",
    );
    expect(ctx.overlay.value).toBe("ConnectionDialog");
  });

  it("quick-fix wizard opens the GitLab connection dialog without a connection, else the wizard with provider gitlab and this profile's connections only", () => {
    const ctx = makeCtx({
      appState: {
        profiles: [],
        settings: { integrations: { gitlab: { connections: [] } } },
        windowSlots: [],
      },
    });
    const actions = createDialogActions(ctx);
    actions.openGitLabQuickFixWizard();
    expect(ctx.overlay.value).toBe("ConnectionDialog");
    expect(ctx.overlayProps.value).toMatchObject({ provider: "gitlab" });

    const ctx2 = makeCtx({
      appState: {
        profiles: [],
        settings: {
          integrations: {
            gitlab: {
              connections: [
                { id: "mine", profileId: "default", enabled: true },
                { id: "other", profileId: "profile-x", enabled: true },
                { id: "off", profileId: "default", enabled: false },
              ],
            },
          },
        },
        windowSlots: [],
      },
    });
    createDialogActions(ctx2).openGitLabQuickFixWizard();
    expect(ctx2.overlay.value).toBe("QuickFixWizardDialog");
    expect(ctx2.overlayProps.value).toMatchObject({ provider: "gitlab" });
    expect((ctx2.overlayProps.value as AnyApi).connections.map((c: AnyApi) => c.id)).toEqual(["mine"]);
  });

  it("saving a gitlab workspace lands on the canonical gitlab: view id", async () => {
    const saveWorkspace = vi.fn((w: AnyApi) => Promise.resolve({ appState: { workspaces: [w] } }));
    const activateWorkspace = vi.fn(() => Promise.resolve({ appState: { workspaces: [] } }));
    const ctx = makeCtx({ appState: { workspaces: [], profiles: [], settings: {} } });
    ctx.getApi = () => ({ isRemote: false, saveWorkspace, activateWorkspace });
    const actions = createDialogActions(ctx);

    actions.openWorkspaceDialog();
    await (ctx.overlayProps.value.onSubmit as (draft: AnyApi) => Promise<void>)({
      id: "ws-gl",
      kind: "gitlab",
      name: "GitLab",
      panels: [],
    });

    expect(ctx.activeViewId.value).toBe("gitlab:ws-gl");
  });

  it("does not offer the GitLab template when the payload has no gitlab slice (older paired host)", () => {
    const gitlabPlugin = {
      id: "gitlab",
      name: "GitLab",
      workspaceDefaults: { name: "GitLab", kind: "gitlab", panels: [] },
    };
    const olderHost = makeCtx({ appState: { workspaces: [], tabTemplates: [] }, plugins: [gitlabPlugin] });
    const older = createDialogActions(olderHost);
    older.openNewWorkspaceFlow();
    expect(olderHost.overlayProps.value.plugins).toEqual([]);
    older.openPluginWorkspaceDialog("gitlab");
    // Falls back to the empty workspace dialog instead of a gitlab-kind draft.
    expect((olderHost.overlayProps.value as AnyApi).workspace).toBeNull();

    const current = makeCtx({
      appState: { workspaces: [], tabTemplates: [] },
      plugins: [gitlabPlugin],
      gitlab: { connections: [] },
    });
    const actions = createDialogActions(current);
    actions.openNewWorkspaceFlow();
    expect(current.overlayProps.value.plugins).toHaveLength(1);
    actions.openPluginWorkspaceDialog("gitlab");
    expect((current.overlayProps.value as AnyApi).workspace).toMatchObject({ kind: "gitlab" });
  });
});
describe("New worktree agent", () => {
  const appState = {
    workspaces: [
      { id: "ws-1", kind: "terminal", cwd: "/repo" },
      { id: "ws-inbox", kind: "github", cwd: "/repo" },
    ],
    tabTemplates: [{ title: "Claude Code", command: "claude" }],
  };
  const templatesFor = (isRemote: boolean, meta: AnyApi = {}, workspaceId = "ws-1") => {
    const ctx = makeCtx({ appState, meta });
    const api = ctx.getApi();
    ctx.getApi = () => ({ ...api, isRemote });
    createDialogActions(ctx).createWorktreeWithDialog(workspaceId);
    return ctx.overlayProps.value.templates;
  };

  it("is offered locally and by a host that announces it, never by an older host", () => {
    expect(templatesFor(false)).toEqual(appState.tabTemplates);
    expect(templatesFor(true, { capabilities: { worktreeAgent: true } })).toEqual(appState.tabTemplates);
    expect(templatesFor(true, { capabilities: {} })).toEqual([]);
  });

  it("is not offered for an inbox workspace", () => {
    expect(templatesFor(false, {}, "ws-inbox")).toEqual([]);
  });

  it("passes the agent on to the create", async () => {
    const ctx = makeCtx({ appState });
    ctx.createWorktree = vi.fn(async () => undefined);
    createDialogActions(ctx).createWorktreeWithDialog("ws-1");
    const agent = { agent: "claude", prompt: "Do it" };
    const base = { baseCommit: "a".repeat(40), baseRef: "refs/heads/main" };
    await (ctx.overlayProps.value.onSubmit as (p: AnyApi) => Promise<void>)({
      name: "x",
      rootPath: "",
      ...base,
      agent,
    });
    expect(ctx.createWorktree).toHaveBeenCalledWith("ws-1", "x", "", base.baseCommit, base.baseRef, agent);
  });
});
