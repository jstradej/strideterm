import { EventEmitter } from "node:events";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import type { RecoveryCandidate, AutomationUiState } from "../shared/types/state.js";
import type { createSshMcpBroker } from "./ssh/ssh-mcp-broker.js";
import type { createInternalMcpBroker } from "./internal-mcp/internal-mcp-broker.js";
import type { JiraPollingService } from "./jira/jira-polling.js";
import type { createReviewGitBroker } from "./review-git/broker.js";
import type { ReviewPrActionService } from "./review-git/pr-actions.js";
import type { createSshCommandService } from "./ssh/ssh-command-service.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import type { MobileRelayManager } from "./mobile/mobile-relay-manager.js";
import type { MobileConnectedDevice } from "../shared/mobile-session-events.js";
import type { createMobileFirebaseRestClient } from "./mobile/mobile-firebase-rest.js";
import type { AccountManager } from "./account/account-manager.js";
import type { AccountUiState } from "./account/account-state.js";
import type { NotifyServerHandle } from "./notify-server.js";
import type { AutomationRunner } from "./automations/automation-runner.js";
import type { RepositoryIssuePollHealth } from "./automations/github-issue-poller.js";
import type { JiraWorkspaceViewsSnapshot } from "../shared/types/jira-workspace-views.js";
import type { AutomationScheduler } from "./automations/automation-scheduler.js";
import type { CodexTerminalNotifications } from "./notifications/codex-terminal-notifications.js";
import type { SshConnectionTestState } from "../shared/types/ssh.js";
import type { SshTestMarkerCapture } from "./ssh/ssh-test-marker.js";
import type { MobileFirebaseConfig, MobileFirebaseConfigRefusal } from "./mobile/mobile-firebase-config.js";

export type SshTestRecord = {
  ownerWindowId: string;
  profileId: string;
  mode: "ssh2" | "system-ssh" | "wsl";
  status: SshConnectionTestState["status"];
  probeMarker?: string;
  probeCapture?: SshTestMarkerCapture;
};

export type ReviewAgentPreparationRecord = {
  operationId: string;
  sessionId?: string;
  ownerWindowId: string;
  profileId: string;
  cancelled: boolean;
};

/** The mutable state of createRuntime that more than one part reads or writes. */
export interface RuntimeSharedState {
  // Forward reference populated at the end of createRuntime() so async
  // handlers (e.g. Telegram command dispatch) can call runtime methods.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _rt: any;
  _remoteClientRegistries: Set<RemoteClientRegistry>;
  // Injected by startRemoteServer (setMobileRemoteSessionRevoker) once the
  // remote HTTP server's session registry exists. remote-server.ts isn't
  // constructed until after createRuntime() returns (main.ts starts it
  // afterwards), so MobileManager.revokeDevice() reaches it through this
  // mutable indirection instead of a direct reference — same forward-
  // reference shape as `_rt` above.
  _mobileRemoteSessionRevokers: Set<(deviceId: string, reason?: string) => void>;
  // Forward-declare plugin manager so getPayload() can read it safely even
  // when broadcastState() fires via queueMicrotask during the createRuntime
  // bootstrap (e.g. "logger reconfigured from stored settings" triggers a
  // broadcast while the `await createPluginManagerImpl(...)` below is still
  // pending). Declaring as `const` further down causes a TDZ ReferenceError
  // in those microtasks; a `let` initialized to null lets the nullish check
  // in getPayload do its job until the real manager is assigned.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pluginManager: any;
  liveConversations: Map<string, string>;
  // Populated after taskRunner.init() — see below.
  _recoveryCandidates: RecoveryCandidate[];
  /**
   * Per-PTY ownership tokens.
   *
   * Hook routing is by project directory, which proves nothing: a `claude` the
   * user started in a plain terminal inside the same repository, a second
   * panel with the same `cwd`, and a dev instance running beside prod all
   * reach the same responder. The token closes that gap — it is minted here,
   * injected into the terminal strIDEterm spawns as `STRIDETERM_SESSION_TOKEN`,
   * and a hook process that inherited that environment can echo it back. Only
   * a request carrying the right token for the session it addresses is allowed
   * to be auto-approved.
   *
   * Nothing else depends on it: alerts keep working over plain cwd routing,
   * because getting a notification for the wrong panel is a cosmetic problem
   * and answering a permission prompt for the wrong panel is not.
   */
  sessionOwnershipTokens: Map<string, string>;
  sshMcpBroker: ReturnType<typeof createSshMcpBroker> | null;
  internalMcpBroker: ReturnType<typeof createInternalMcpBroker> | null;
  jiraPolling: JiraPollingService | null;
  reviewGitBroker: ReturnType<typeof createReviewGitBroker> | null;
  reviewPrActionService: ReviewPrActionService | null;
  sshMcpCommandService: ReturnType<typeof createSshCommandService> | null;
  sessionsForSshMcp: {
    sessions: Map<string, { status: string; workspaceId?: string; panelId?: string; kind?: string }>;
  } | null;
  // One-shot action prompt/context lives only in runtime memory. It is consumed
  // by the first launch for this fresh session and never saved into workspace state.
  pendingPullRequestReviewLaunch: Map<
    string,
    { prompt: string; context: Record<string, unknown>; agentName: string; executable: string; interactive: boolean }
  >;
  // The first message of an interactive agent a backend action started (a pipeline run, …). Same lifetime as above:
  // consumed by the session's first launch, never persisted. Unlike the review launch it changes nothing else about
  // the session — the agent stays an ordinary interactive one.
  pendingAgentInitialPrompt: Map<
    string,
    {
      prompt: string;
      agentName: string;
      executable: string;
      unattended?: boolean;
      /** Runs before a launch that carries `prompt`; a throw stops the launch and the entry stays. */
      prepare?: () => void;
    }
  >;
  automationSandboxRequests: Map<string, Set<string>>;
  deliverAutomationClosure: (event: AutomationEvent) => Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  events: EventEmitter<any>;
  sshTestSessions: Map<string, SshTestRecord>;
  reviewAgentPreparations: Map<string, ReviewAgentPreparationRecord>;
  cancelledReviewAgentPreparationOperations: Set<string>;
  sshTestShuttingDown: boolean;
  // Transport-neutral notification source (plan §10.1) — raiseAlert() and the
  // PR/pipeline forwarders below emit ExternalNotificationEvent here, once,
  // alongside their existing (unchanged) direct telegramManager.forwardAlert()
  // call. MobileManager is this event source's second subscriber; Telegram
  // itself is never rewired to consume it, so its formatting/behavior can't
  // regress from adding a mobile listener (see the "ExternalNotificationEvent"
  // tests in runtime.mobile.test.ts).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  externalNotificationEvents: EventEmitter<any>;
  remoteInfo: Record<string, unknown> | null;
  // One-shot guard so the startup auto-tunnel restoration only triggers
  // on the FIRST setRemoteInfo (i.e. the boot-time bind result). Subsequent
  // toggles of remote access (user Disable → Enable) restart the server
  // and call setRemoteInfo again, but we don't want those to re-spawn a
  // tunnel — that matches the previous "fires once at app startup"
  // behavior of runInitialRefresh.
  autoTunnelBootstrapped: boolean;
  claudeAvailableCache: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mobileDeviceId: any;
  // Forward reference: the relay manager needs the transport, which is built below this point, so
  // the dispatcher reads its status through a closure rather than a value. A build with no relay
  // answers "off" here forever, which is exactly what makes the Cloudflare path the only one it
  // offers.
  mobileRelayManager: MobileRelayManager | null;
  mobileConnectedDevices: MobileConnectedDevice[];
  /**
   * Writes a marker. `none` is WRITTEN, never a deletion: an absent marker means "the server has never
   * answered", and that is not the same fact as "the server said this machine is not bound".
   */
  mobileRuntimeInitialized: boolean;
  mobileIdentityTransition: boolean;
  mobileFirebase: {
    config: MobileFirebaseConfig | null;
    missing: string[];
    refusal: MobileFirebaseConfigRefusal | null;
  };
  // ONE REST client over the credential slot, and one only.
  //
  // There used to be two — this one and a second built for the account transport's installation leg —
  // both reading and writing the SAME persisted refresh token from separate in-memory caches. A
  // shared token is not a shared state machine: on a cold start with no stored token both would sign
  // in anonymously and produce TWO uids, of which one becomes the installation identity and the other
  // is an orphan the account never sees; and a rejection handled by one left the other holding a
  // session for a credential that had just been deleted.
  //
  // Held in a `let` because the account manager is constructed after this and needs to answer
  // "is this installation bound to an account" for the anonymous-fallback guard — a forward reference
  // in the same style as `_externalUrlOpener` and `_mobileRemoteSessionRevoker` above.
  installationRestClient: ReturnType<typeof createMobileFirebaseRestClient> | null;
  /**
   * Forward reference to the account manager, which is constructed further down.
   *
   * Two things need it from up here: the anonymous-fallback guard (an account-bound installation must
   * not answer a rejected refresh token by minting a new uid) and the token-refresh listener. Same
   * shape as `_externalUrlOpener` and `_mobileRemoteSessionRevoker`.
   */
  accountManagerRef: AccountManager | null;
  // Installed after the first real Firebase client use. Keeping this lazy avoids creating an
  // anonymous session on desktops that never use the hosted control plane.
  startInstallationTokenRefresh: (() => void) | null;
  /**
   * The window that OWNS the sign-in attempt in flight, if any.
   *
   * Plan §8, Fáze 3: "zavření vlastníka přihlašovacího dialogu zruší tok, zavření jiného okna jej
   * neruší." Every window sees the same attempt — that is what one derived state buys — but only the
   * one that STARTED it is the one whose closing means "never mind". Closing a second window while a
   * sign-in is waiting must not throw away a link somebody is about to open.
   */
  signInOwnerWindowId: string | null;
  onlineBootstrapState: NonNullable<AccountUiState["onlineBootstrap"]>;
  /** Mirrors reconfigureTelegram()'s stop-then-conditionally-start shape. */
  mobileReconfigureGeneration: number;
  replayRecentReviewStartOutcomes: (() => void) | null;
  notifyServerHandle: NotifyServerHandle | null;
  // Referenced by callbacks established before initialization.
  // eslint-disable-next-line prefer-const
  automationRunner: AutomationRunner | undefined;
  // One-shot listeners used by testClaudeHook() to confirm end-to-end
  // round-trip: notify.mjs → notify-server → dispatcher.
  // Key = probe_id, value = resolve callback.  Cleared on resolution or timeout.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  hookProbeListeners: Map<any, any>;
  sidebarNotesRevisions: Map<string, number>;
  // Counters restart with the process. Starting from the clock keeps a value from repeating across a restart,
  // which a client that was away for it would read as "nothing changed".
  sidebarNotesRevisionBase: number;
  installationNoteRevision: number;
  githubIssuePollHealth: () => RepositoryIssuePollHealth[];
  gitlabIssuePollHealth: () => RepositoryIssuePollHealth[];
  giteaIssuePollHealth: () => RepositoryIssuePollHealth[];
  jiraWorkspaceViewsSnapshot: () => JiraWorkspaceViewsSnapshot;
  automationsSnapshot: () => AutomationUiState;
  reportAutomationDisableTransitions: () => void;
  automationCreateKeysAvailable: boolean;
  // eslint-disable-next-line prefer-const
  automationScheduler: AutomationScheduler;
  automationRestartingSessions: Map<string, object>;
  // perf-3: per-workspace debounce map for git refresh triggered by OSC 133;D
  gitRefreshDebounceMap: Map<string, ReturnType<typeof setTimeout>>;
  // Krok 3: last time a shell-triggered refresh actually ran, per workspace —
  // drives the leading-edge rate limit so an agent OSC storm doesn't spawn
  // ~15 git.exe per OSC, ~1x/sec for the whole turn.
  lastShellRefreshAt: Map<string, number>;
  lastRateLimitAlertAt: Map<string, number>;
  codexTerminalNotifications: Map<string, CodexTerminalNotifications>;
  pendingWorktreeDeletions: Set<string>;
  // Task workspaces currently being deleted, keyed by `${profileId} ${normalizedCwd}`.
  // The guard window covers:
  //   - the synchronous state lookup → store.mutate gap (workspace still in
  //     state but flagged for deletion); and
  //   - the asynchronous PTY tear-down inside sessions.removeWorkspaceSessions
  //     (the old worker/judge processes may still hold file handles in the cwd
  //     even after store.mutate has removed the workspace from state).
  // We release the key in a finally block AFTER awaiting sessionsExited so a
  // new task workspace at the same cwd cannot start until the OS has actually
  // released the previous task's resources. Composite key keeps the guard
  // profile-scoped — two profiles legitimately sharing a monorepo do not
  // block each other.
  pendingTaskWorkspaceDeletions: Set<string>;
}

/** Empty values only: what needs the runtime's dependencies is assigned in createRuntime, where it was computed. */
export function createRuntimeSharedState(): RuntimeSharedState {
  const sidebarNotesRevisionBase = Date.now();
  return {
    _rt: null,
    _remoteClientRegistries: new Set<RemoteClientRegistry>(),
    _mobileRemoteSessionRevokers: new Set<(deviceId: string, reason?: string) => void>(),
    pluginManager: null,
    liveConversations: new Map<string, string>(),
    _recoveryCandidates: [],
    sessionOwnershipTokens: new Map<string, string>(),
    sshMcpBroker: null,
    internalMcpBroker: null,
    jiraPolling: null,
    reviewGitBroker: null,
    reviewPrActionService: null,
    sshMcpCommandService: null,
    sessionsForSshMcp: null,
    pendingPullRequestReviewLaunch: new Map<
      string,
      { prompt: string; context: Record<string, unknown>; agentName: string; executable: string; interactive: boolean }
    >(),
    pendingAgentInitialPrompt: new Map<
      string,
      {
        prompt: string;
        agentName: string;
        executable: string;
        unattended?: boolean;
        /** Runs before a launch that carries `prompt`; a throw stops the launch and the entry stays. */
        prepare?: () => void;
      }
    >(),
    automationSandboxRequests: new Map<string, Set<string>>(),
    deliverAutomationClosure: async () => {
      throw new Error("Automation event router is not ready");
    },
    events: new EventEmitter(),
    sshTestSessions: new Map<string, SshTestRecord>(),
    reviewAgentPreparations: new Map<string, ReviewAgentPreparationRecord>(),
    cancelledReviewAgentPreparationOperations: new Set<string>(),
    sshTestShuttingDown: false,
    externalNotificationEvents: new EventEmitter(),
    remoteInfo: null,
    autoTunnelBootstrapped: false,
    claudeAvailableCache: undefined as unknown as RuntimeSharedState["claudeAvailableCache"],
    mobileDeviceId: undefined as unknown as RuntimeSharedState["mobileDeviceId"],
    mobileRelayManager: null,
    mobileConnectedDevices: [],
    mobileRuntimeInitialized: false,
    mobileIdentityTransition: false,
    mobileFirebase: undefined as unknown as RuntimeSharedState["mobileFirebase"],
    installationRestClient: null,
    accountManagerRef: null,
    startInstallationTokenRefresh: null,
    signInOwnerWindowId: null,
    onlineBootstrapState: { phase: "idle" },
    mobileReconfigureGeneration: 0,
    replayRecentReviewStartOutcomes: null,
    notifyServerHandle: null,
    automationRunner: undefined,
    hookProbeListeners: new Map(),
    sidebarNotesRevisions: new Map<string, number>(),
    sidebarNotesRevisionBase,
    installationNoteRevision: sidebarNotesRevisionBase,
    githubIssuePollHealth: () => [],
    gitlabIssuePollHealth: () => [],
    giteaIssuePollHealth: () => [],
    jiraWorkspaceViewsSnapshot: () => ({}),
    automationsSnapshot: undefined as unknown as RuntimeSharedState["automationsSnapshot"],
    reportAutomationDisableTransitions: () => {},
    automationCreateKeysAvailable: true,
    automationScheduler: undefined as unknown as RuntimeSharedState["automationScheduler"],
    automationRestartingSessions: new Map<string, object>(),
    gitRefreshDebounceMap: new Map<string, ReturnType<typeof setTimeout>>(),
    lastShellRefreshAt: new Map<string, number>(),
    lastRateLimitAlertAt: new Map<string, number>(),
    codexTerminalNotifications: new Map<string, CodexTerminalNotifications>(),
    pendingWorktreeDeletions: new Set<string>(),
    pendingTaskWorkspaceDeletions: new Set<string>(),
  };
}
