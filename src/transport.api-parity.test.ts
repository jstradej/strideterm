/**
 * Verifies that the remote transport routes profile/workspace/session
 * activations to the correct /api/remote-client/* endpoints.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { reactive } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRemoteTransport, createTransport } from "./transport.js";
import {
  attachmentReadSchema,
  attachmentTransferSchema,
  attachmentUploadBeginSchema,
  attachmentUploadChunkSchema,
} from "../electron/shared/attachment-upload.js";
import { registerTransportHooks, makeRemoteTransport, MockWebSocket } from "../test/helpers/transport-harness.js";

registerTransportHooks();

/**
 * Regression guard for review-code-quality-2026-07.md finding 1.3 ("forgot the
 * remote mapping" bug class): a desktop preload method with no remote-transport
 * counterpart isn't a compile error, because `Transport` wraps `StridetermAPI`
 * in `Partial<>` for exactly this reason (some desktop methods legitimately
 * don't apply remotely). That means a genuinely missing mapping — like
 * gitCompareBranch, which HAD a working server route and desktop binding but
 * no remote fetchJson call — only ever surfaced as a runtime TypeError on a
 * real remote client.
 *
 * This test parses both object literals as text (no Electron import, so it
 * runs under plain jsdom) and asserts the only keys present in the desktop
 * API but absent from the remote transport are ones we've deliberately
 * decided don't apply remotely. Adding a new desktop-only preload method
 * requires a conscious addition to KNOWN_DESKTOP_ONLY_METHODS below — any
 * other gap fails the test instead of shipping silently.
 */
describe("remote transport API parity — no method silently missing its remote mapping", () => {
  // Keep in sync with any legitimately desktop-only additions. Each entry
  // documents WHY the remote transport doesn't (or doesn't yet) implement it.
  const KNOWN_DESKTOP_ONLY_METHODS = new Set([
    // GitLab issue creation and edits affect the remote project account, like GitHub issue writes.
    "createGitLabIssue",
    "updateGitLabIssue",
    "setGitLabIssueStatus",
    // Project Markdown uploads are desktop-only and bind to the local viewer's connection.
    "uploadGitLabIssueAttachment",
    "linkGitLabIssueToWorkspace",
    "unlinkGitLabIssueFromWorkspace",
    "verifyGiteaConnection",
    "saveGiteaConnection",
    "deleteGiteaConnection",
    // Desktop IPC uses a request ID; remote clients abort their HTTP request directly.
    "cancelGitHubCheckDetail",
    // Native OS integration with no remote-browser equivalent.
    "openTerminalPath",
    "pasteClipboardImageForTerminal",
    // Commander navigates local roots and copies between desktop panes. Its SFTP editor
    // also uses desktop IPC only, separate from the remote file browser's transfer API.
    "commanderParent",
    "commanderSftpCopy",
    "commanderForgetFolders",
    "sshFilePreview",
    "sshFileSaveText",
    // Uploads the desktop's clipboard screenshot; a remote client has no such file.
    "sshFilePasteImage",
    // The saved host book is a desktop resource, and discovery can require a desktop SSH prompt.
    "sshTmuxList",
    "sshTmuxPreview",
    "sshTmuxCancel",
    // Agent isolation and private registries: arming isolation, installing its prerequisites, answering for a sandbox
    // and connecting a registry are decisions for the machine that runs the agents, never for a browser or phone.
    "getSandboxStatus",
    "installSandboxPrerequisites",
    "listSandboxRequests",
    "decideSandboxRequest",
    "listSandboxDestinations",
    "setSandboxDestinationRule",
    "saveRegistryConnection",
    "deleteRegistryConnection",
    "testRegistryConnection",
    // Re-points an idle task's Worker/Judge at another agent: choosing what runs on the machine is decided there.
    "updateTaskSettings",
    // Credentials held for external systems: listing and removing them is a decision for the desktop user only.
    "listCredentials",
    "removeCredential",
    "removeOrphanCredentials",
    // Attaching profiles between desktops, host side: pairing and removing devices is decided at this machine only.
    "getPeerHostState",
    "setPeerHosting",
    "approvePeerPairing",
    "rejectPeerPairing",
    "removePeerDevice",
    "renamePeerDevice",
    "onPeersUpdated",
    "onPeerPairingProgress",
    // The device side: which desktops this one attaches and the windows bound to them are decided at this machine
    // only. The link (peerHttp, peerWs*) is carried by the main process for the window's own binding.
    "listPeerHosts",
    "refreshPeerHost",
    // Every profile's attachments on this machine: a phone stays confined to its profile.
    "attachmentListAll",
    // Copying a paired desktop's attachments into a local workspace writes this machine's disk from a local window.
    "listPeerAttachments",
    "startPeerAttachmentCopy",
    "cancelPeerAttachmentCopy",
    "onPeerAttachmentCopyFinished",
    "onPeerAttachmentCopyProgress",
    // A paired desktop's global note is read and written from a local window over the link only this machine holds.
    "getPeerGlobalNote",
    "savePeerGlobalNote",
    "undoPeerGlobalNote",
    "onPeerHostNoteChanged",
    "startPeerPairing",
    "cancelPeerPairing",
    "removePeerHost",
    "updatePeerHostAddress",
    "renamePeerHost",
    "acceptPeerHostVersion",
    "getWindowBackend",
    "getLocalProfilesOverview",
    "openPeerWindow",
    "activatePeerProfile",
    "activateLocalProfile",
    "setPeerWindowProfile",
    "setPeerWindowAttention",
    "setPeerWindowFontSize",
    "peerHttp",
    "peerWsOpen",
    "peerWsSend",
    "peerWsClose",
    "onPeerPairingResult",
    "onPeerPairingRetrying",
    "onPeerWsState",
    "onPeerWsMessage",
    "onSandboxDenied",
    "onSandboxDeniedSettled",
    "showSystemNotification",
    // Clicks from the system notification tray arrive through Electron preload;
    // the browser handles its own Web Notification click.
    "onNotificationOpenSession",
    "checkForUpdates",
    // The host's installed copy can only be updated from its desktop renderer.
    "getAppUpdateStatus",
    "downloadAppUpdate",
    "openAppUpdateRelease",
    "restartForAppUpdate",
    "onAppUpdateStatus",
    "browseDirectory",
    // Native picker of upload sources on the desktop's own disk.
    "browsePaths",
    "browseFile",
    "saveFile",
    "getNotificationMetrics",
    "closeTerminal",
    "listPlugins",
    "getPluginWorkspaceTemplate",
    // A paired phone can request its UI session, but only the local desktop user may pause or resume it.
    "setMobileDeviceRemoteUiPaused",
    // Electron multi-window management — a remote client is a single browser
    // tab, there is no OS-level window to create/close/focus.
    "getWindowId",
    "focusWindow",
    "createWindow",
    "closeWindow",
    "respondConfirmClose",
    "openDiffPopout",
    "getDiffPopoutInit",
    "openFilePopout",
    "getFilePopoutInit",
    "getPathForDroppedFile",
    // A Jira issue in its own desktop window; the issue detail hides the pop-out button without it.
    // A note in its own desktop window; the notes panel hides its pop-out button without it.
    "openNotePopout",
    "getNotePopoutInit",
    "openJiraIssuePopout",
    "getJiraIssuePopoutInit",
    "onNewWindowShortcut",
    "onMenuAction",
    "onConfirmCloseRequest",
    // Stands in for the Page Visibility API, which Electron pins to "visible"
    // while backgroundThrottling is disabled. A remote browser client has a
    // working visibilitychange and doesn't need the push.
    "onWindowVisibility",
    // Renderer-side logging writes into the Electron main-process log file,
    // which doesn't exist for a remote browser client. Always called via
    // optional chaining (api.logRenderer?.(...)) at every call site.
    "logRenderer",
    // Plain data, not an RPC method.
    "startupFlags",
    // review-code-quality-2026-07.md §1.3: agent prompts are a global (not
    // per-profile) resource; save/delete are intentionally desktop-IPC-only
    // (reset is the only remote-reachable prompt mutation). ReviewAgentTab
    // hides the edit/delete affordance when the transport is remote.
    "saveAgentPrompt",
    "deleteAgentPrompt",
    // The approval trail is the accountability record for a bypass that runs
    // on the DESKTOP. Reading it remotely is allowed and useful (GET
    // /api/approvals/audit-log, scoped to the caller's profile); erasing it
    // from a phone is not, for the same reason a remote client may not arm
    // `autoApprovePermissions` in the first place. remote-server.ts registers
    // no delete route, and the Approvals tab hides the delete controls when
    // the transport does not provide this method.
    "deleteApprovalAuditEntries",
    // A failed operation keeps its record and idempotency key until a person drops it on the desktop.
    "discardOperation",
    // Performance diagnostics rely on Electron process metrics
    // (app.getAppMetrics) and the webContents CPU profiler, which have no
    // remote-browser equivalent. The Performance panel is gated on the
    // transport advertising these, so it stays hidden on remote clients.
    "getPerformanceSnapshot",
    "addUsageAccountProfile",
    "removeUsageAccountProfile",
    // Usage checking and the local history it records are the desktop user's decisions about this machine.
    "updateAgentUsageSettings",
    "gitWorktreeCleanupPlan",
    "gitWorktreeCleanup",
    "listLocalDevServers",
    "fileContentSearch",
    "listAgentConversations",
    "listUsageHistorySeries",
    "queryUsageHistory",
    "openUsageHistory",
    "captureRendererCpuProfile",
    "revealCpuProfile",
    // Mobile pairing/device management (plan §10.5): Electron/desktop-only.
    // A remote HTTP client must never be able to pair/rename/revoke a mobile
    // device or read its own audit log/quota — that's the same boundary
    // remote-server.ts's sanitizeSettingsFromRemote already enforces for the
    // persisted mobile settings themselves. RemoteAccessDialog.vue hides the
    // Mobile tab entirely on a remote client (`!isRemote`), where the transport
    // does not advertise these methods (the WorkspaceDialog browseDirectory
    // v-if precedent), rather than showing controls that would silently no-op.
    "createMobilePairingInvitation",
    "cancelMobilePairingInvitation",
    "listMobileDevices",
    "renameMobileDevice",
    "revokeMobileDevice",
    // Clearing a revoked row from the list. Desktop-only for the same reason as the rest: the list
    // it edits is this installation's own state blob, not anything a remote client holds.
    "forgetMobileDevice",
    // Review 3 §P0.1: the human decision that activates a pairing, and its refusal. Desktop-only for
    // the same reason the rest of this group is — the pairing code being compared is derived from this
    // installation's own key material, and a remote client is not the party doing the comparing.
    "approveMobileDevice",
    "rejectMobileDevice",
    "listMobileDevicesAwaitingApproval",
    "updateMobileDeviceAllowlist",
    "setMobileEnabled",
    "setMobileRelayEnabled",
    "setMobileRelayRequireE2e",
    "getMobileRelayStatus",
    "refreshMobileConnectionHealth",
    "sendMobileTestPush",
    "queryMobileAuditLog",
    "onMobileStatus",
    "onMobileSessionStarted",
    "onMobilePairingProgress",
    "onMobileDeviceRevoked",
    // Browser sessions and authentication alerts are private to the desktop owner.
    "listRemoteSessions",
    "revokeRemoteSessions",
    "onRemoteAuthFailures",
    // Account (plan §8.2). Every one of these is desktop-only on purpose, and the reason is not
    // "not yet": signing in, paying and revoking are acts whose consequences land at THIS machine,
    // and a credential crossing a remote HTTP hop is a credential in one more place than it needs to
    // be. It used to say "a password" here, and there is no longer one to say it about — what crosses
    // now is a live sign-in code, which is worse rather than better.
    // `remote-server.ts` routes none of them — asserted separately in remote-server.sessions.test.ts.
    "getAccountState",
    "onAccountUpdated",
    // The passwordless sign-in, which is desktop-only for a sharper reason than the rest: the flow
    // holds a live sign-in code and a claim secret in the backend for a few minutes, and the manual
    // fallback carries the whole email link across one IPC hop. None of that belongs on a remote HTTP
    // transport, and the confirmation that redeems the code has to happen at the machine being signed
    // in.
    "accountBeginSignIn",
    "accountRetryOnlineBootstrap",
    "accountCancelOnlineBootstrap",
    "accountConfirmSignIn",
    "accountResendSignIn",
    "accountCancelSignIn",
    "accountReleaseSignInFlow",
    "accountSubmitSignInLink",
    "accountChangeLoginEmail",
    "accountClearPendingEmailChange",
    "accountDismissOwnerEmailNotice",
    "accountDismissRecoveryRefused",
    "accountEnrolInstallation",
    "accountStartTrial",
    "accountRefreshOverview",
    "accountOpenCheckout",
    "accountCopyCheckoutUrl",
    "accountOpenBillingPortal",
    "accountRevoke",
    "accountAcknowledgeNotice",
    "accountSignOut",
    "accountDelete",
    "accountSubmitDiagnostics",
    "accountExportDiagnostics",
    // Attaching Projects changes the saved GitHub account configuration.
    "manageGitHubProject",
    "setGitHubPullRequestFollow",
    "setGitLabMergeRequestFollow",
    "cleanupGitHubReviewWorktree",
    "syncGitHubInlineReview",
    "previewGitHubStackBase",
    "retryGitHubStackRegistration",
    // PR metadata writes use the same desktop-only policy as issue metadata updates.
    "githubUpdatePullRequestLabels",
    "githubUpdatePullRequestAssignees",
    "githubRequestPullRequestReviewer",
    "runGitHubActionsCommand",
    "runGitLabProjectPipeline",
    "retryGitLabProjectPipeline",
    "cancelGitLabProjectPipeline",
    "setGitHubProjectCardField",
    "setGitHubIssueState",
    "updateGitHubIssue",
    "setGitHubIssueStatus",
    "createGitHubIssue",
    // Attachments go through the host's own `gh` login, so adding them and asking about that login stay desktop only.
    "getGitHubCliStatus",
    "addGitHubIssueAttachments",
    "linkGitHubIssue",
    "unlinkGitHubIssue",
    // Jira auth/configuration and workspace/task mutations remain desktop-only; issue writes (comment,
    // status, assign, worklog, link) go through the remote preview/execute routes. The one remote workspace bootstrap is
    // profile-scoped and explicitly denied to paired mobile sessions.
    "previewJiraTaskContext",
    "getJiraTaskContext",
    "attachJiraIssueToWorkspace",
    "detachJiraIssueFromWorkspace",
    "saveJiraCommentDraft",
    "listJiraCommentDrafts",
    "deleteJiraCommentDraft",
    "saveJiraConnection",
    "deleteJiraConnection",
    "verifyJiraConnection",
    "updateJiraConnectionMetadata",
    "setJiraCommentAttribution",
    "setJiraAgentAttachmentLimits",
    "getJiraRepoBindingPreference",
    "saveJiraQuery",
    "deleteJiraQuery",
    "listJiraFavoriteFilters",
    "getJiraSavedFilter",
    // Connection verification may mint temporary credentials and attachment writes target local files.
    "testJiraConnection",
    "saveJiraIssueAttachment",
    "uploadJiraIssueAttachment",
  ]);

  function extractDesktopApiKeys(): string[] {
    const preloadSrc = readFileSync(resolve(process.cwd(), "electron/preload.cts"), "utf8");
    const start = preloadSrc.indexOf('exposeInMainWorld("strideterm", {');
    const end = preloadSrc.indexOf("} satisfies StridetermAPI);", start);
    if (start < 0 || end < 0) throw new Error("Could not locate the strideterm API object literal in preload.cts");
    const body = preloadSrc.slice(start, end);
    const keys = new Set<string>();
    for (const m of body.matchAll(/^ {2}([a-zA-Z_$][\w$]*)[:,]/gm)) keys.add(m[1]);
    return [...keys];
  }

  it("every desktop API key is either remote-mapped or an acknowledged desktop-only method", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = {};
    const desktopKeys = extractDesktopApiKeys();
    expect(desktopKeys.length).toBeGreaterThan(50); // sanity check the regex actually matched something

    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    const remoteKeys = new Set(Object.keys(transport));

    const unmapped = desktopKeys.filter((key) => !remoteKeys.has(key) && !KNOWN_DESKTOP_ONLY_METHODS.has(key));
    expect(unmapped).toEqual([]);
  });

  it("KNOWN_DESKTOP_ONLY_METHODS doesn't accumulate stale entries that are now mapped", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = {};
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    const remoteKeys = new Set(Object.keys(transport));
    const stale = [...KNOWN_DESKTOP_ONLY_METHODS].filter((key) => remoteKeys.has(key));
    expect(stale).toEqual([]);
  });
});

describe("remote transport — agent isolation and registries", () => {
  it("has no method to arm isolation, answer for a sandbox or connect a registry", () => {
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    for (const method of [
      "getSandboxStatus",
      "installSandboxPrerequisites",
      "listSandboxRequests",
      "decideSandboxRequest",
      "listSandboxDestinations",
      "setSandboxDestinationRule",
      "saveRegistryConnection",
      "deleteRegistryConnection",
      "testRegistryConnection",
      "listCredentials",
      "removeCredential",
      "removeOrphanCredentials",
      "getPeerHostState",
      "setPeerHosting",
      "approvePeerPairing",
      "rejectPeerPairing",
      "removePeerDevice",
      "renamePeerDevice",
      "onPeersUpdated",
      "onPeerPairingProgress",
      "listPeerHosts",
      "refreshPeerHost",
      "listPeerAttachments",
      "startPeerAttachmentCopy",
      "cancelPeerAttachmentCopy",
      "onPeerAttachmentCopyFinished",
      "onPeerAttachmentCopyProgress",
      "getPeerGlobalNote",
      "savePeerGlobalNote",
      "undoPeerGlobalNote",
      "onPeerHostNoteChanged",
      "startPeerPairing",
      "cancelPeerPairing",
      "removePeerHost",
      "updatePeerHostAddress",
      "renamePeerHost",
      "acceptPeerHostVersion",
      "getWindowBackend",
      "getLocalProfilesOverview",
      "openPeerWindow",
      "activatePeerProfile",
      "activateLocalProfile",
      "setPeerWindowProfile",
      "setPeerWindowAttention",
      "setPeerWindowFontSize",
      "peerHttp",
      "peerWsOpen",
      "peerWsSend",
      "peerWsClose",
      "onPeerPairingResult",
      "onPeerPairingRetrying",
      "onPeerWsState",
      "onPeerWsMessage",
    ]) {
      expect(transport[method], method).toBeUndefined();
    }
  });
});

describe("remote transport — Jira agent attachment limits", () => {
  it("has no setter, so a remote client cannot change them", () => {
    expect((makeRemoteTransport() as unknown as Record<string, unknown>).setJiraAgentAttachmentLimits).toBeUndefined();
  });
});

describe("remote transport — Jira comment attribution", () => {
  it("has no setter, so a remote client cannot change it", () => {
    expect((makeRemoteTransport() as unknown as Record<string, unknown>).setJiraCommentAttribution).toBeUndefined();
  });
});

describe("electron transport — sidebar notes", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  it("passes reactive notes payloads to the preload as cloneable objects", async () => {
    const invoke = async (payload: unknown) => structuredClone(payload);
    (window as unknown as Record<string, unknown>).strideterm = {
      listSidebarNotes: invoke,
      saveSidebarNote: invoke,
      undoSidebarNote: invoke,
      deleteSidebarNote: invoke,
      setSidebarNoteColor: invoke,
      saveInstallationNote: invoke,
      undoInstallationNote: invoke,
    };

    const transport = createTransport();
    const scope = { profileId: "default", workspaceId: "demo" };
    const undo = { ...scope, id: "note", expectedRevision: 1 };
    const save = { ...undo, text: "Note" };
    await expect(transport.listSidebarNotes!(reactive(scope))).resolves.toEqual(scope);
    await expect(transport.saveSidebarNote!(reactive(save))).resolves.toEqual(save);
    await expect(transport.undoSidebarNote!(reactive(undo))).resolves.toEqual(undo);
    await expect(transport.deleteSidebarNote!(reactive(undo))).resolves.toEqual(undo);
    const colour = { ...scope, id: "note", color: "red" as const };
    await expect(transport.setSidebarNoteColor!(reactive(colour))).resolves.toEqual(colour);
    await expect(transport.saveInstallationNote!(reactive({ text: "Note", expectedRevision: 0 }))).resolves.toEqual({
      text: "Note",
      expectedRevision: 0,
    });
    await expect(transport.undoInstallationNote!(reactive({ expectedRevision: 1 }))).resolves.toEqual({
      expectedRevision: 1,
    });
  });
});

describe("electron transport — performance diagnostics validation", () => {
  const validSnapshot = {
    sampledAt: 1,
    intervalMs: 2000,
    warmingUp: false,
    currentRendererPid: 10,
    totalCpuPercent: 12,
    totalWorkingSetKb: 100,
    systemMemory: { totalKb: 16000, freeKb: 4000 },
    processes: [{ pid: 10, type: "Tab", creationTime: 5, cpuPercent: 12, workingSetKb: 100, isCurrentRenderer: true }],
  };

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  function stubElectron(overrides: Record<string, unknown>): void {
    (window as unknown as Record<string, unknown>).strideterm = overrides;
  }

  it("passes a valid snapshot through unchanged", async () => {
    stubElectron({ getPerformanceSnapshot: async () => validSnapshot });
    const transport = createTransport();
    expect(transport.isRemote).toBe(false);
    await expect(transport.getPerformanceSnapshot!()).resolves.toEqual(validSnapshot);
  });

  it("rejects a malformed snapshot with a controlled error", async () => {
    // Missing required `processes` / wrong types → schema.parse throws.
    stubElectron({ getPerformanceSnapshot: async () => ({ sampledAt: "nope" }) });
    const transport = createTransport();
    await expect(transport.getPerformanceSnapshot!()).rejects.toThrow();
  });

  it("validates the CPU profile capture result", async () => {
    stubElectron({
      captureRendererCpuProfile: async () => ({ ok: true, path: "/logs/x.cpuprofile", durationMs: 6000 }),
    });
    const transport = createTransport();
    await expect(transport.captureRendererCpuProfile!()).resolves.toEqual({
      ok: true,
      path: "/logs/x.cpuprofile",
      durationMs: 6000,
    });
  });
});

describe("notification:target-removed — transport boundary validation", () => {
  describe("remote transport", () => {
    let originalWebSocket: typeof globalThis.WebSocket;
    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
      MockWebSocket.instances.length = 0;
      originalWebSocket = globalThis.WebSocket;
      originalFetch = globalThis.fetch;
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    });

    afterEach(() => {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    });

    function connected(): { transport: ReturnType<typeof createRemoteTransport>; socket: MockWebSocket } {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      return { transport, socket };
    }

    it("dispatches a well-formed workspace removal", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({
        type: "notification:target-removed",
        payload: { target: "workspace", workspaceId: "ws-1", profileId: "default" },
      });

      expect(seen).toEqual([{ target: "workspace", workspaceId: "ws-1", profileId: "default" }]);
    });

    it("dispatches a well-formed view removal", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({
        type: "notification:target-removed",
        payload: { target: "view", workspaceId: "ws-1", viewId: "ws-1:a", profileId: "work" },
      });

      expect(seen).toEqual([{ target: "view", workspaceId: "ws-1", viewId: "ws-1:a", profileId: "work" }]);
    });

    // Dropping it here rather than downstream matters: a payload with an empty
    // or missing workspaceId reaching the store would delete the wrong history.
    it("drops a malformed payload instead of dispatching it", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({ type: "notification:target-removed", payload: { target: "workspace", workspaceId: "" } });
      socket.message({ type: "notification:target-removed", payload: { target: "view", workspaceId: "ws-1" } });
      socket.message({ type: "notification:target-removed", payload: null });

      expect(seen).toEqual([]);
    });
  });

  describe("electron transport", () => {
    afterEach(() => {
      delete (window as unknown as Record<string, unknown>).strideterm;
    });

    function stubElectron(): (payload: unknown) => void {
      let bridged: ((payload: unknown) => void) | null = null;
      (window as unknown as Record<string, unknown>).strideterm = {
        onNotificationTargetRemoved: (handler: (payload: unknown) => void) => {
          bridged = handler;
        },
      };
      return (payload: unknown) => bridged?.(payload);
    }

    it("subscribes through the preload bridge and dispatches a valid event", () => {
      const emitFromMain = stubElectron();
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      emitFromMain({ target: "workspace", workspaceId: "ws-1", profileId: "default" });

      expect(seen).toEqual([{ target: "workspace", workspaceId: "ws-1", profileId: "default" }]);
    });

    it("drops a malformed event", () => {
      const emitFromMain = stubElectron();
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      emitFromMain({ target: "workspace", workspaceId: "ws-1", profileId: "default", viewId: "extra" });
      emitFromMain("not an object");

      expect(seen).toEqual([]);
    });
  });
});

describe("azure:closed-pr-cleanup:finished — transport boundary validation", () => {
  // The two shapes runtime.ts cleanupAzureClosedPullRequests emits.
  const finished = {
    runId: "run-1",
    parentWorkspaceId: "azure-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:00.000Z",
    result: {
      deleted: 1,
      skipped: [{ workspaceId: "pr-2", name: "PR 2", reason: "PR is still active." }],
      errors: [{ workspaceId: "pr-3", name: "PR 3", error: "Could not verify PR status: Azure unavailable" }],
    },
  };
  const failed = {
    runId: "run-2",
    parentWorkspaceId: "azure-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:01.000Z",
    error: "malformed PR status",
  };
  const malformed = [
    { parentWorkspaceId: "azure-root", profileId: "default" },
    { ...failed, runId: "" },
    { ...failed, finishedAt: undefined },
    { parentWorkspaceId: "", profileId: "default", error: "x" },
    { ...finished, result: { deleted: 1, skipped: [] } },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      transport.onAzureClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "azure:closed-pr-cleanup:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    let bridged: ((payload: unknown) => void) | null = null;
    (window as unknown as Record<string, unknown>).strideterm = {
      onAzureClosedPrCleanupFinished: (handler: (payload: unknown) => void) => {
        bridged = handler;
      },
    };
    const emitFromMain = (payload: unknown) => bridged?.(payload);
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onAzureClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) emitFromMain(payload);

      expect(seen).toEqual([finished, failed]);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

describe("closed-pr-cleanup:finished — transport boundary validation", () => {
  const finished = {
    provider: "gitlab",
    runId: "run-1",
    parentWorkspaceId: "gitlab-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:00.000Z",
    result: {
      deleted: 1,
      skipped: [{ workspaceId: "mr-2", name: "MR 2", reason: "Pull request is still active." }],
      errors: [],
    },
  };
  const failed = {
    provider: "gitlab",
    runId: "run-2",
    parentWorkspaceId: "gitlab-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:01.000Z",
    error: "GitLab unavailable",
  };
  const malformed = [
    // The legacy Azure shape has no provider: it belongs on the Azure channel only.
    { ...failed, provider: undefined },
    { ...failed, provider: "bitbucket" },
    { ...failed, runId: "" },
    { ...finished, result: { deleted: 1, skipped: [] } },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      const azureSeen: unknown[] = [];
      transport.onClosedPrCleanupFinished((event) => seen.push(event));
      transport.onAzureClosedPrCleanupFinished((event) => azureSeen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "closed-pr-cleanup:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);
      expect(azureSeen).toEqual([]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    let bridged: ((payload: unknown) => void) | null = null;
    (window as unknown as Record<string, unknown>).strideterm = {
      onClosedPrCleanupFinished: (handler: (payload: unknown) => void) => {
        bridged = handler;
      },
    };
    const emitFromMain = (payload: unknown) => bridged?.(payload);
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) emitFromMain(payload);

      expect(seen).toEqual([finished, failed]);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

/**
 * What a failed remote request actually says to the person holding the phone.
 *
 * THE BUG THESE PIN. `request()` passed `await response.text()` — the whole HTTP response body — as
 * the error's `rawMessage`, and any status without its own branch fell through to
 * `message = rawMessage`. The server answers every failure as `{"error":"<sentence>"}` (see `json()`
 * in electron/backend/remote-server.ts), so the workspace banner rendered the raw envelope, braces
 * and quotes included, as a single unbreakable token. On a phone that is three faults at once: it
 * reads as leaked plumbing, it stretches the hero sideways because the token cannot wrap, and the
 * only actionable words in it are buried in punctuation.
 *
 * The case that surfaced it is the 403 below — the server refusing a profile switch inside a mobile
 * session, which is by design and is not a fault at all.
 */
describe("remote transport failure messages", () => {
  let originalFetch: typeof globalThis.fetch;
  let originalWebSocket: typeof globalThis.WebSocket;

  function respondWith(status: number, body: string) {
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: status >= 200 && status < 300,
          status,
          text: async () => body,
          json: async () => JSON.parse(body || "{}"),
          headers: { get: () => null },
        }) as unknown as Response,
    );
  }

  /** The error one request threw, with the fields the UI reads. */
  async function failureOf(status: number, body: string) {
    respondWith(status, body);
    const transport = makeRemoteTransport();
    try {
      await transport.getState();
      throw new Error("expected the request to fail");
    } catch (error) {
      return error as Error & { statusCode: number; hint: string; rawMessage: string };
    }
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  it("unwraps the server's {error} envelope instead of showing it", async () => {
    const failure = await failureOf(409, '{"error":"That workspace is already open elsewhere."}');
    expect(failure.message).toBe("That workspace is already open elsewhere.");
    // The shape the banner used to render, and the reason it stretched the page.
    expect(failure.message).not.toContain("{");
    expect(failure.message).not.toContain('"error"');
  });

  it("turns the mobile profile-switch refusal into an instruction, not an error", async () => {
    const failure = await failureOf(403, '{"error":"Mobile sessions cannot switch profiles"}');
    // It is not a fault: a session's ticket is minted for one profile on purpose. So the banner says
    // what is true and where the switch actually lives, rather than reporting a failure.
    expect(failure.message).toBe("This session is tied to one profile.");
    expect(failure.hint).toContain("strIDEterm app");
  });

  it("keeps a hint attached to the statuses a person can act on", async () => {
    expect((await failureOf(401, '{"error":"no session"}')).hint).toContain("Open this terminal again");
    expect((await failureOf(503, "")).hint).toContain("come back on its own");
  });

  it("leaves a non-JSON body exactly as it was", async () => {
    // A proxy's HTML page, a plain-text body, a gateway's own words: none of those are the envelope
    // this unwraps, and mangling them would lose the only information there is.
    const failure = await failureOf(500, "upstream connect error");
    expect(failure.message).toBe("upstream connect error");
  });

  it("a body that starts like JSON and is not falls back to the raw text", async () => {
    const failure = await failureOf(500, '{"error": truncated');
    expect(failure.message).toBe('{"error": truncated');
  });

  it("an empty body still says something", async () => {
    const failure = await failureOf(418, "");
    expect(failure.message).toBe("Remote connection failed.");
  });

  it("carries the hint to the request-issue listeners the banner reads, without reporting a disconnect", async () => {
    respondWith(403, '{"error":"Mobile sessions cannot switch profiles"}');
    const transport = makeRemoteTransport();
    const states: Array<{ connected: boolean; message?: string; hint?: string }> = [];
    const issues: Array<{ message: string; hint: string; code: number }> = [];
    transport.onConnectionState((state) => states.push(state));
    transport.onRequestIssue!((issue) => issues.push(issue));
    await transport.getState().catch(() => {});

    // The store reads the hint from here — a message that arrived without one would leave the
    // banner saying what happened and not what to do, which is where this started.
    expect(issues).toEqual([
      { message: "This session is tied to one profile.", hint: expect.stringContaining("strIDEterm app"), code: 403 },
    ]);
    // A refusal is the desktop answering: the connection is fine, and saying otherwise cleared the
    // terminal's readiness proof and told the phone its transport had dropped.
    expect(states.filter((state) => !state.connected)).toEqual([]);
  });

  it("lets a pending detail retry silently without masking real errors or other requests", async () => {
    const transport = makeRemoteTransport();
    const issues: unknown[] = [];
    transport.onRequestIssue!((issue) => issues.push(issue));
    respondWith(404, '{"error":"Resource not available yet"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toMatchObject({ statusCode: 404 });
    expect(issues).toEqual([]);

    await transport.getState().catch(() => {});
    expect(issues).toHaveLength(1);
    respondWith(404, '{"error":"Workspace removed"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toThrow("Workspace removed");
    expect(issues).toHaveLength(2);
    respondWith(403, '{"error":"Not available to a mobile session"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toMatchObject({ statusCode: 403 });
    expect(issues).toHaveLength(3);
  });

  it("a quiet repository list leaves its failure to the field, and the default still reports it", async () => {
    respondWith(500, '{"error":"GitHub did not answer"}');
    const transport = makeRemoteTransport();
    const issues: unknown[] = [];
    transport.onRequestIssue!((issue) => issues.push(issue));
    await expect(transport.githubQuickFixListRepos!({ connectionId: "gh" }, { quiet: true })).rejects.toThrow(
      "GitHub did not answer",
    );
    expect(issues).toEqual([]);
    await transport.githubQuickFixListRepos!({ connectionId: "gh" }).catch(() => {});
    expect(issues).toHaveLength(1);
  });
});

describe("host connection-state dedupe and session-lost reason", () => {
  let originalFetch: typeof globalThis.fetch;
  let originalWebSocket: typeof globalThis.WebSocket;
  let originalVisibilityState: PropertyDescriptor | undefined;
  type Bridge = { suspend(): void; resume(): void; isSuspended(): boolean; isSessionLost(): boolean };
  const bridge = () => (window as unknown as Record<string, Bridge>).__stridetermRemote;

  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    originalVisibilityState = Object.getOwnPropertyDescriptor(document, "visibilityState");
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
  });

  afterEach(() => {
    (window as unknown as Record<string, { suspend?: () => void } | undefined>).__stridetermRemote?.suspend?.();
    delete (window as unknown as Record<string, unknown>).StridetermHost;
    if (originalVisibilityState) Object.defineProperty(document, "visibilityState", originalVisibilityState);
    else Reflect.deleteProperty(document, "visibilityState");
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  function hostMessages(posted: string[], type: string) {
    return posted.map((message) => JSON.parse(message)).filter((message) => message.type === type);
  }

  it("does not tell the host it is connected from an HTTP reply that lands while suspended", async () => {
    // A reply that resolves after the suspend made the host believe a backgrounded page was
    // connected, which caused false "resume stalled" re-bootstraps.
    vi.useFakeTimers();
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    let release: (response: Response) => void = () => {};
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const pending = transport.getState();
    bridge().suspend();
    const before = hostMessages(posted, "connection-state").length;
    release({ ok: true, json: async () => ({}) } as Response);
    await pending.catch(() => {});
    const after = hostMessages(posted, "connection-state");
    expect(after).toHaveLength(before);
    expect(after.at(-1)).toMatchObject({ connected: false });
  });

  it("sends foreground presence immediately and while visible, and none once suspended", async () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(2);
    bridge().suspend();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(2);
  });

  it("does not send initial foreground presence when the native-host page is hidden", () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(0);
  });

  it("does not send foreground presence for a browser client without the native host", () => {
    vi.useFakeTimers();
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(0);
  });

  it("sends an immediate presence after resuming a suspended native-host socket", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const first = MockWebSocket.instances[0];
    first.open();
    const presenceCount = () =>
      MockWebSocket.instances.reduce(
        (count, socket) =>
          count + socket.sent.filter((message) => JSON.parse(message).type === "client:presence").length,
        0,
      );
    expect(presenceCount()).toBe(1);
    bridge().suspend();
    bridge().resume();
    const resumed = MockWebSocket.instances.at(-1)!;
    resumed.open();
    expect(presenceCount()).toBe(2);
  });

  it.each([
    ["device revoked", "revoked"],
    ["idle-expired", "expired"],
    ["absolute-expired", "expired"],
    ["session expired", "expired"],
    ["unauthorized", "unauthorized"],
    ["temporarily-paused", "temporarily-paused"],
    ["some other server text with /secret/path", "unknown"],
  ])("reports a server close reason %j to the host as the allowlisted %s", (closeReason, expected) => {
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1008, closeReason);
    expect(hostMessages(posted, "session-lost")).toEqual([{ type: "session-lost", reason: expected }]);
  });

  it("shows a temporary pause message to the remote renderer", () => {
    const states: Array<{ connected: boolean; message?: string }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => states.push(state));
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1008, "temporarily-paused");
    expect(states.at(-1)).toMatchObject({
      connected: false,
      message: "Remote UI access is temporarily paused on the desktop.",
    });
  });

  it("latches an HTTP temporary-pause denial and reports its stable host reason", async () => {
    vi.useFakeTimers();
    const posted: string[] = [];
    const states: Array<{ connected: boolean; message?: string }> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: false,
          status: 423,
          text: async () => "Remote UI access is temporarily paused on the desktop.",
        }) as Response,
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => states.push(state));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow("Remote UI access is temporarily paused on the desktop.");

    expect(bridge().isSessionLost()).toBe(true);
    expect(hostMessages(posted, "session-lost")).toEqual([{ type: "session-lost", reason: "temporarily-paused" }]);
    expect(states.at(-1)).toMatchObject({
      connected: false,
      message: "Remote UI access is temporarily paused on the desktop.",
    });
    const socketCount = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(socketCount);
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual([
      { type: "session-lost", reason: "temporarily-paused" },
    ]);
  });
});

describe("operation:finished — transport boundary validation", () => {
  const finished = {
    operationId: "op-1",
    kind: "task.provision",
    profileId: "default",
    workspaceId: "ws-task",
    finishedAt: "2026-10-17T10:00:00.000Z",
    result: { workspaceId: "ws-task", awaitingUserInTerminal: ["worker"] },
  };
  const failed = {
    operationId: "op-2",
    kind: "task.provision",
    profileId: "default",
    finishedAt: "2026-10-17T10:00:01.000Z",
    error: { code: "checkout_conflict", message: "Branch exists" },
  };
  const malformed = [
    { ...failed, operationId: "" },
    { ...failed, error: "plain string" },
    { ...finished, extra: true },
    { ...finished, result: "nope" },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      transport.onOperationFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "operation:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);

      const stopped: unknown[] = [];
      const stop = transport.onOperationFinished((event) => stopped.push(event));
      stop();
      socket.message({ type: "operation:finished", payload: finished });
      expect(stopped).toEqual([]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    const bridge: { handler: ((payload: unknown) => void) | null; removed: number } = { handler: null, removed: 0 };
    (window as unknown as Record<string, unknown>).strideterm = {
      onOperationFinished: (handler: (payload: unknown) => void) => {
        bridge.handler = handler;
        return () => {
          bridge.removed += 1;
        };
      },
    };
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onOperationFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) bridge.handler?.(payload);

      expect(seen).toEqual([finished, failed]);
      const stop = transport.onOperationFinished(() => {});
      stop();
      expect(bridge.removed).toBe(1);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

describe("attachment upload and read on both transports", () => {
  const transferId = "6f1c7d0e-6b52-4f3c-9d44-1f2a3b4c5d6e";
  const record = {
    transferId,
    path: `.strideterm/attachments/${transferId}/a.png`,
    size: 4,
    sha256: "a".repeat(64),
    name: "a.png",
    uploadedAt: 5,
  };
  const calls = [
    {
      method: "attachmentUploadBegin",
      channel: "attachment:upload:begin",
      route: "/api/attachment/upload/begin",
      schema: attachmentUploadBeginSchema,
      payload: { workspaceId: "ws", name: "a.png", size: 4, idempotencyKey: "k" },
      reply: { transferId, chunkBytes: 512 * 1024, received: 0 },
    },
    {
      method: "attachmentUploadChunk",
      channel: "attachment:upload:chunk",
      route: "/api/attachment/upload/chunk",
      schema: attachmentUploadChunkSchema,
      payload: { workspaceId: "ws", transferId, offset: 0, data: "AAAA" },
      reply: { received: 3 },
    },
    {
      method: "attachmentUploadFinish",
      channel: "attachment:upload:finish",
      route: "/api/attachment/upload/finish",
      schema: attachmentTransferSchema,
      payload: { workspaceId: "ws", transferId },
      reply: record,
    },
    {
      method: "attachmentUploadCancel",
      channel: "attachment:upload:cancel",
      route: "/api/attachment/upload/cancel",
      schema: attachmentTransferSchema,
      payload: { workspaceId: "ws", transferId },
      reply: { ok: true },
    },
    {
      method: "attachmentRead",
      channel: "attachment:read",
      route: "/api/attachment/read",
      schema: attachmentReadSchema,
      payload: { workspaceId: "ws", transferId, name: "a.png", offset: 0, length: 4 },
      reply: { data: "AAAAAA==", size: 4, eof: true },
    },
  ] as const;

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  it("the Electron transport sends each payload to its channel and validates the answer", async () => {
    const invoked: Array<{ channel: string; payload: unknown }> = [];
    const stub: Record<string, unknown> = {};
    for (const call of calls)
      stub[call.method] = async (payload: unknown) => {
        invoked.push({ channel: call.channel, payload });
        return call.reply;
      };
    (window as unknown as Record<string, unknown>).strideterm = stub;
    const transport = createTransport() as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
    for (const call of calls) {
      expect(call.schema.safeParse(call.payload).success, call.method).toBe(true);
      await expect(transport[call.method](reactive({ ...call.payload })), call.method).resolves.toEqual(call.reply);
    }
    expect(invoked.map((entry) => entry.payload)).toEqual(calls.map((call) => call.payload));
    stub.attachmentUploadBegin = async () => ({ nope: true });
    await expect(transport.attachmentUploadBegin(calls[0].payload)).rejects.toThrow(
      "Invalid attachment upload response",
    );
    stub.attachmentRead = async () => ({ data: 1 });
    await expect(transport.attachmentRead(calls[4].payload)).rejects.toThrow("Invalid attachment read response");
  });

  it("the remote transport posts each payload to its route and validates the answer", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const call = calls.find((entry) => String(url) === entry.route)!;
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return { ok: true, json: async () => call.reply } as Response;
    }) as unknown as typeof fetch;
    const transport = makeRemoteTransport() as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
    for (const call of calls) {
      expect(typeof transport[call.method], call.method).toBe("function");
      await expect(transport[call.method](call.payload), call.method).resolves.toEqual(call.reply);
    }
    expect(sent).toEqual(calls.map((call) => ({ url: call.route, body: call.payload })));
    for (const entry of sent) {
      const call = calls.find((candidate) => candidate.route === entry.url)!;
      expect(call.schema.safeParse(entry.body).success, call.route).toBe(true);
    }
    globalThis.fetch = vi.fn(
      async () => ({ ok: true, json: async () => ({ received: "x" }) }) as Response,
    ) as unknown as typeof fetch;
    await expect(transport.attachmentUploadChunk(calls[1].payload)).rejects.toThrow(
      "Invalid attachment upload response",
    );
  });
});
