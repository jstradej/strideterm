import type { SavedGitHubProject } from "../github-project.js";
import type { TaskState } from "./task.js";
import type { SandboxHostCommand } from "../sandbox.js";
import type { SshHost, SshKey, SshCert } from "./ssh.js";
import type { SshConnectionSettings } from "../ssh-connection.js";
import type { SshTmuxTarget } from "../ssh-tmux.js";
import type { Alert } from "./notifications.js";
import type { AzureClosedPrCleanupFinished } from "../azure-closed-pr-cleanup-events.js";
import type { ClosedPrCleanupFinished } from "../closed-pr-cleanup-events.js";
import type { OperationsState } from "../operation-events.js";
import type { ReviewGitState } from "../review-git-events.js";
import type { SshFileTransfersState } from "../ssh-file-events.js";
import type { PeerAttachmentCopiesState } from "../peer-attachment-copy-events.js";
import type { ReviewTrustState } from "../pull-request-review.js";
import type { ReviewPrActionsState } from "../review-pr-actions.js";
import type { AppDistribution, MicrosoftStoreUpdateStatus } from "../app-distribution.js";
import type { AgentUsageSettings } from "../agent-usage.js";
import type { UsageWarningsState } from "../usage-limit-warning.js";
import type { JiraWorkspaceViewsSnapshot } from "./jira-workspace-views.js";
import type { JiraConnectionHealthState } from "../jira-error-codes.js";

// Re-export for convenience
export type { Alert };

// ------- Settings -------

export interface NotificationSettings {
  /** Show the active program detected from OSC 7501 in terminal visual state. */
  programStatus: boolean;
  /** Show the topic an agent announces in its window title in tab names and notifications. */
  agentTopic: boolean;
  /** Show desktop/browser interruptions for passive background events as well as requests. */
  notifyOnActivity?: boolean;
  promptQuietMs: number;
  agentQuietMs: number;
  agentQuietFastMs: number;
  alertCooldownMs: number;
  userInteractionGraceMs: number;
  shellIntegration: boolean;
  agentHook: boolean;
  debug: boolean;
  /**
   * When true (default), shell-completion alerts (OSC 133;D, prompt-pattern,
   * shell exit) are suppressed — only AI agent sessions raise alerts. Users
   * can opt back in on a specific panel via PanelState.alertsForceOn.
   */
  agentsOnly: boolean;
  /**
   * When true, a sub-agent finishing within a turn (Claude Code SubagentStop)
   * raises a user-facing "finished" notification. Off by default — sub-agent
   * completions read as false "done" signals; most users only act on the
   * end-of-turn Stop.
   */
  subagentCompletion: boolean;
  /**
   * When true, strIDEterm answers Claude Code's `PermissionRequest` hook with
   * `allow` — the permission prompt never appears and the agent keeps going.
   * Off by default; it is a deliberate bypass, and every approval it makes is
   * recorded in the approval audit log.
   *
   * Writable from desktop IPC only: `sanitizeSettingsFromRemote()` drops it
   * from `/api/settings/update`, so a remote client (or a leaked token) can
   * never quietly arm what the desktop will then execute unattended.
   */
  autoApprovePermissions: boolean;
}

export interface RemoteAccessSettings {
  enabled: boolean;
  paused?: boolean;
  host: string;
  /**
   * Allow access from other devices on the network (LAN, VPN, Tailscale). Default true. When false,
   * a wildcard/loopback `host` binds loopback only — enough for the tunnel and the relay. An
   * explicit address in `host` or `STRIDETERM_REMOTE_HOST` still wins. Never changed automatically
   * and never writable by a remote client.
   */
  networkAccess: boolean;
  port: number;
  token: string;
  customPublicUrl: string;
  cloudflaredPath: string;
  autoTunnel: boolean;
  sessionIdleTtlMinutes: number;
  sessionAbsoluteTtlMinutes: number;
}

export interface ProviderDefaultConfig {
  providerId: string;
  model: string;
}

export interface TaskDefaults {
  workerProvider: ProviderDefaultConfig;
  judgeProvider: ProviderDefaultConfig;
}

export interface AzureIntegrationSettings {
  enabled: boolean;
  reviewRoot: string;
  defaultPollSeconds: number;
  connections: AzureConnection[];
}

export interface GitHubIntegrationSettings {
  enabled: boolean;
  reviewRoot: string;
  defaultPollSeconds: number;
  connections: GitHubConnection[];
}

export interface GitLabIntegrationSettings {
  enabled: boolean;
  reviewRoot: string;
  defaultPollSeconds: number;
  connections: GitLabConnection[];
}

export interface GiteaIntegrationSettings {
  enabled: boolean;
  reviewRoot: string;
  defaultPollSeconds: number;
  connections: GiteaConnection[];
}

export interface JiraConnection {
  id: string;
  profileId: string;
  label: string;
  issueKeyPrefixes?: string[];
  defaultJql?: string;
  projectKeys?: string[];
  pollSeconds?: number;
  enabled: boolean;
  deployment: "cloud" | "data-center";
  webUrl: string;
  apiBaseUrl: string;
  cloudId?: string;
  auth: {
    kind: "cloud-api-token" | "dc-pat" | "dc-apim";
    secretRef?: string;
    passphraseRef?: string;
    email?: string;
  };
  subscriptionHeaderName?: string;
  clientCertificatePath?: string;
  accountPurpose: "personal" | "technical";
  verifiedIdentity?:
    | { kind: "cloud"; accountId: string; displayName: string }
    | { kind: "data-center"; key?: string; name: string; displayName: string };
  ownIdentity?:
    | { kind: "cloud"; accountId: string; displayName: string }
    | { kind: "data-center"; key?: string; name: string; displayName: string };
  status?: "connected" | "needs-login" | "unavailable";
  health?: {
    state: JiraConnectionHealthState;
    checkedAt: string;
    retryAfterMs?: number;
  };
}

export interface JiraIntegrationSettings {
  enabled: boolean;
  defaultPollSeconds: number;
  connections: JiraConnection[];
  queries: JiraSavedQuery[];
  repoBindings?: JiraRepoBindingPreference[];
  commentAttribution: { enabled: boolean; text: string; position: "before" | "after" };
  agentAttachments: { maxFiles: number; maxMegabytes: number };
}

export interface JiraRepoBindingPreference {
  profileId: string;
  jiraConnectionId: string;
  projectKey: string;
  provider: import("../review-providers.js").ReviewWorkspaceKind;
  connectionId: string;
  repoId: string;
  projectId?: string;
  repoName: string;
  remoteUrl: string;
  baseBranch: string;
}

export interface JiraSavedQuery {
  id: string;
  connectionId: string;
  profileId: string;
  name: string;
  jql: string;
  /** Explicit opt-in; false unless the user enables change notifications. */
  notificationsEnabled: boolean;
  updatedAt: string;
}

export interface TelegramConnection {
  id: string;
  label: string;
  botTokenRef: string;
  chatId: string;
  enabled: boolean;
  /** Whether automatic strIDEterm alerts are forwarded to this chat. */
  notificationsEnabled: boolean;
  pollSeconds: number;
  /** Profile this chat controls. Empty/undefined means ask when multiple profiles exist. */
  profileId?: string;
  /** Which notification kinds to forward (empty = all) */
  forwardKinds: string[];
}

export interface TelegramIntegrationSettings {
  enabled: boolean;
  defaultPollSeconds: number;
  connections: TelegramConnection[];
}

/** Per-device notification filter preferences (plan §10.4). */
export interface MobileNotificationFilter {
  minPriority: "high" | "normal" | "low";
  mutedKinds: string[];
}

/**
 * A paired mobile device as persisted in the main state JSON (plan §10.4):
 * id/label/platform/timestamps/fingerprint/capability+profile allowlist/
 * revocation status/notification filter prefs, plus the non-secret
 * identifiers (uid/pairId/publicKey) needed to address the device over
 * Firebase — never a private key or any runtime-only handle.
 */
/**
 * The grants a paired device may hold (review 2 §P0.3).
 *
 * A closed set, deliberately coarser than the command type. The desktop's COMMAND_POLICY table
 * (electron/backend/mobile/mobile-command-policy.ts) maps each command type to exactly one of
 * these, so what a device is allowed to do is decided by the receiver from the type it decrypted —
 * not from a `requiredCapability` label the sending client wrote onto the message, which is what
 * this replaced.
 */
export type MobileCapability =
  | "notifications"
  | "status.read"
  | "task.control"
  | "task.destructive"
  | "review.start"
  | "remote.request"
  | "remote.webSession";

/**
 * Where a paired device is in the pairing state machine (review 3 §P0.1).
 *
 * `active` is the ONLY value that authorizes anything: no event is sent to a device in any other
 * state, no command from one is dispatched, and no WebView ticket is issued. Reaching it takes a human
 * comparing the pairing code on this desktop and the cloud committing the activation.
 *
 * `userApproved` is desktop-local — the human pressed the button and the cloud has not confirmed yet.
 * Persisted so a crash in that window neither activates the device nor loses the ability to reject it.
 */
export type MobileDeviceState = "claimed" | "keyProven" | "userApproved" | "active" | "revoked";

export interface MobileDeviceRecord {
  deviceId: string;
  uid: string;
  pairId: string;
  /**
   * The invitation this device claimed, and the server's digest of the grants that invitation
   * approved. Both are COMPARED at adoption time, not merely stored: a record claimed under a
   * different invitation, or one whose recorded grants differ from what the human ticked, is refused
   * (review 3 §P0.1).
   */
  pairingId: string;
  grantCommitment: string;
  /** The claim-time key proof, as submitted. Kept for the audit trail after verification. */
  keyProof: string;
  state: MobileDeviceState;
  platform: "android" | "ios";
  label: string;
  fingerprint: string;
  publicKey: string;
  /**
   * Which generation of `publicKey` this record pins. Part of the AAD and of the session-key cache
   * key, so a key rotation cannot be applied silently: an envelope sealed under one sessionKeyVersion
   * never opens against another.
   */
  sessionKeyVersion: number;
  capabilities: MobileCapability[];
  profileAllowlist: string[];
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
  revokedAt: number | null;
  /** Desktop-local reversible block for remote UI sessions; pairing and other grants stay intact. */
  remoteUiPaused: boolean;
  notificationFilter: MobileNotificationFilter;
  notificationFeatures: import("./notifications.js").MobileNotificationFeature[];
  /**
   * When THIS desktop verified the claim's cryptographic key proof, or null while it has not.
   *
   * A successful `claimPairing` proves the device held the invitation secret and nothing about the E2E
   * keys, because that callable never touches them. The proof is an HMAC over the pairing transcript
   * under the derived session key, with the QR's one-time challenge folded in — so only a device that
   * holds the private key behind its published public key AND scanned this desktop's code can produce
   * one. It replaced an automatic challenge/echo over the event mailbox, which required delivering a
   * real event to a device no human had approved (review 3 §P0.1).
   *
   * Verification is NOT authorization: a `keyProven` device still does nothing until `activatedAt`.
   */
  verifiedAt: number | null;
  /** When a human typed the phone's pairing code AND the cloud confirmed. Null means nobody has approved this. */
  activatedAt: number | null;
  /**
   * The cloud half of a revocation this desktop has already applied locally, still owed.
   *
   * Set the moment `applyLocalRevocation` lands and cleared only when the Cloud Function confirms
   * (`MobileManager.flushCloudRevoke`/`markCloudRevokePending`, mobile-device-store.ts). Optional so a
   * record written before this existed loads unchanged.
   */
  pendingCloudRevoke?: {
    /** Which Cloud Function is owed: a revoke of an adopted device, or a rejection of a claim. */
    kind: "revoke" | "reject";
    /** `rejectPairing`'s reason. Absent for `kind: "revoke"`, which takes none. */
    reason?: string;
    requestedAt: number;
    attempts: number;
    lastAttemptAt?: number;
    /** A stable `mobileErrorCode`, never a transport message — this crosses into the renderer. */
    lastErrorCode?: string;
  };
  /**
   * When this device first completed a relay session WITH end-to-end encryption; absent or null while
   * it never has. A latch (`markRelayE2eSeen`, mobile-device-store.ts): once set, a relay ticket
   * request from this device without an `e2e` acceptance is refused regardless of
   * `MobileRelaySettings.requireE2e`. Optional so a record written before this loads unchanged.
   */
  relayE2eSeenAt?: number | null;
}

/**
 * The managed relay: a THIRD remote transport, used only by the mobile app.
 *
 * Enabled automatically after account registration. The user can turn it off afterward.
 * Turning it on does not open a LAN listener, start a Cloudflare tunnel or change the browser
 * remote's URL or token; turning it off leaves no relay connector, listener or socket behind.
 */
export interface MobileRelaySettings {
  enabled: boolean;
  /**
   * Refuse a relay session whose phone does not offer end-to-end encryption. Default true. Desktop
   * only: `sanitizeSettingsFromRemote` drops the whole `integrations.mobile` subtree. Turn off only
   * for a phone app that predates relay end-to-end encryption.
   */
  requireE2e: boolean;
}

export interface MobileIntegrationSettings {
  enabled: boolean;
  devices: MobileDeviceRecord[];
  relay: MobileRelaySettings;
}

/** Private package registries the host reaches for sandboxed agents. Desktop-only, like the Jira connections. */
export interface RegistryIntegrationSettings {
  connections: import("../registry.js").RegistryConnection[];
}

export interface IntegrationSettings {
  azureDevops: AzureIntegrationSettings;
  github: GitHubIntegrationSettings;
  gitlab: GitLabIntegrationSettings;
  gitea: GiteaIntegrationSettings;
  jira: JiraIntegrationSettings;
  telegram: TelegramIntegrationSettings;
  mobile: MobileIntegrationSettings;
  registry: RegistryIntegrationSettings;
  peers: import("../peers.js").PeerIntegrationSettings;
}

export interface GitUiSettings {
  showAllActions: boolean;
  /**
   * Which strategy the Update / Pull split buttons OFFER by default when the
   * current branch cannot simply fast-forward.
   *
   * It is a default, not a policy: the caret still overrides it per click, and
   * nothing here picks a git command on its own. It is persisted rather than
   * held in component state because the main button's LABEL has to name the
   * strategy before the click ("Pull (rebase)"), and it has to name the same
   * one next time — a component-local ref resets on every remount, so what the
   * button did silently changed between two visits to the tab.
   */
  updateStrategy: "rebase" | "merge";
}

export interface GitSettings {
  ui: GitUiSettings;
}

/**
 * How a path-link click in the terminal opens its target.
 *
 * - `system`: hand it to the OS default opener (`shell.openPath` —
 *   Finder/Explorer/xdg-open). Always works, never blocks the user on
 *   editor configuration, which is why it's the default. Executables (see
 *   `executable-paths.ts`) prompt first, because this is the one mode where
 *   the OS runs the target instead of showing it, and terminal output is not
 *   a trusted source of paths.
 * - `command`: run a user-supplied command template, e.g.
 *   `code -g \${path}:\${line}:\${column}` for VS Code or
 *   `nvim +\${line} \${path}` for Neovim. The template is parsed argv-style
 *   (no shell), so nothing gets evaluated by `sh -c`. Substitutable
 *   placeholders are `\${path}`, `\${line}`, `\${column}`. Missing line/
 *   column fall back to empty strings.
 * - `internal`: open inside strIDEterm — switch to the active workspace's
 *   Files tab (creating it if absent) and select the file there.
 */
export interface ExternalPathOpenerSettings {
  mode: "system" | "command" | "internal";
  /** Used only when `mode === "command"`. Empty for the other modes. */
  command: string;
}

export interface Settings {
  theme: string;
  /** Colour mood of the surfaces and accent; missing means the default palette. */
  palette?: "default" | "soft" | "autumn" | "winter" | "forest";
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  logLevel: "error" | "warn" | "info" | "debug" | "trace";
  notifications: NotificationSettings;
  ssh: SshConnectionSettings;
  remoteAccess: RemoteAccessSettings;
  taskDefaults: TaskDefaults;
  /** Installation-wide automation pause. */
  automations: { paused: boolean };
  /**
   * Whether and how often agent quota is checked, and whether readings are kept locally.
   * Desktop-only to change, through its own channel; `settings:update` and remote saves keep the stored value.
   */
  agentUsage?: AgentUsageSettings;
  integrations: IntegrationSettings;
  git: GitSettings;
  /**
   * Editor invoked when the user clicks on a *file* link in terminal output.
   * Tokenised argv-style (no shell): `code --wait` becomes
   * `spawn("code", ["--wait", <path>])`, with the resolved file path appended
   * as the final argv slot. Quote binaries that contain spaces
   * (`"C:\\Program Files\\App\\app.exe"`). Empty = fall through to
   * `externalPathOpener`. Directory clicks ignore this field.
   */
  externalEditor: string;
  externalPathOpener: ExternalPathOpenerSettings;
  /** Terminal font size for desktop (Electron) windows. Range 8–32, default 13. */
  terminalFontSizeLocal: number;
  /** Terminal font size for remote/mobile web clients. Range 8–32, default 13. */
  terminalFontSizeRemote: number;
  /**
   * New workspaces start with "Work in isolation" on. Default false. Desktop-only to change:
   * `sanitizeSettingsFromRemote` drops it, and a workspace a remote client creates starts off regardless.
   */
  isolateNewWorkspaces: boolean;
  /**
   * Master switch for the image-aware terminal paste. When false, Ctrl+V
   * / Shift+Insert / right-click in a terminal behave like vanilla xterm
   * — bitmaps in the clipboard get silently dropped (xterm's text-only
   * paste) instead of being saved to disk and pathed into the terminal.
   * Default true.
   */
  clipboardImagePasteEnabled: boolean;
  /**
   * Folder where `clipboard:paste-image` saves PNGs when the user pastes
   * a screenshot into a terminal. Supports a leading `~/` for the home
   * directory. Empty string = use OS default (`~/Desktop` on macOS,
   * `~/Pictures/Screenshots` on Windows/Linux). Desktop-only: the
   * remote/HTTP transport blocks writes to this key — without that, a
   * remote attacker could repoint the path to a sensitive location and
   * trigger writes there on the next desktop paste.
   */
  clipboardImagePasteDir: string;
  /**
   * Ids of one-shot state migrations that have already run against this state
   * file (see `STATE_MIGRATIONS` in `default-state.ts`).
   *
   * `normalizeState` runs on load AND after every mutation, so a migration
   * expressed as "add X when Y" is not a migration at all — it is a rule that
   * keeps re-asserting itself, and the user can never undo what it did. A
   * migration that records having run can be undone the moment after it runs,
   * which is what "one-shot" has to mean.
   */
  appliedMigrations: string[];
}

// ------- Tab templates -------

export interface TabTemplate {
  id: string;
  title: string;
  command: string;
  icon: string;
  platforms?: string[];
}

// ------- Profile -------

export interface Profile {
  id: string;
  name: string;
  color: string;
  workspaceIds: string[];
  projectIds?: string[];
  /**
   * @deprecated Legacy/default grid only. The authoritative grid is viewer-owned
   * (WindowSlot.workspaceGrid / remote client). Kept as the default seed when a
   * viewer opens this profile without its own grid, and for downgrade compat.
   */
  workspaceGrid?: WorkspaceGridState | null;
  /** Last workspace the user was viewing in this profile — restored on profile switch. */
  lastActiveWorkspaceId?: string;
  /** Last session the user was viewing in this profile — restored on profile switch. */
  lastActiveSessionId?: string;
  /**
   * Which sidebar workspace list layout this profile uses: the manually
   * ordered/hierarchical `tree` alone (default), or `recent` — the same tree
   * with a compact "Recently worked · 24h" shortcut list added above it.
   * `recent` is additive: it never hides, reorders or fragments the tree.
   * Purely a per-profile UI preference, not a security boundary; normalized
   * to "tree" when missing/invalid.
   */
  sidebarWorkspaceViewMode?: "tree" | "recent";
}

// ------- Window slot (per BrowserWindow persistent state) -------

export interface WindowSlotBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowSlot {
  /** Stable UUID assigned at window creation; survives app restarts. */
  id: string;
  /** Profile shown in this window. NOT unique — multiple windows may show the same profile. */
  profileId: string;
  /** Workspace currently focused inside this window. */
  activeWorkspaceId: string;
  /** Session currently focused inside this window. */
  activeSessionId: string;
  /** Per-window workspace grid — viewer-owned; two windows of the same profile keep independent grids. */
  workspaceGrid?: WorkspaceGridState | null;
  /** Last persisted window bounds for restore. */
  bounds: WindowSlotBounds;
  /** Display ID for multi-monitor restore. */
  displayId?: number;
  isMaximized?: boolean;
  /** Timestamp (ms since epoch) of last focus event — used to pick primaryWindow. */
  lastFocusedAt?: number;
}

// ------- Remote client session (runtime-only, not persisted) -------

export interface RemoteClientSession {
  /** Cookie session ID — server-only identity; never sent to the browser. */
  id: string;
  profileId: string;
  activeWorkspaceId: string;
  activeSessionId: string;
  connectedAt: number;
  lastSeenAt: number;
}

// ------- Workspace / Panel -------

export interface PanelLaunch {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Shell / binary override — when set the panel launches this file instead of the default shell */
  file?: string;
  /** SSH launch kind marker */
  kind?: string;
  /** Reference to a saved SSH host in the host book */
  sshHostId?: string;
  /** Inline ad-hoc SSH host config (quick-connect) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sshInline?: Record<string, any>;
  /** SSH only: directory on the server to change to before the startup command. */
  remoteCwd?: string;
  /** SSH only: attach to an existing remote tmux session. */
  tmux?: SshTmuxTarget;
  skipCommandInjection?: boolean;
}

/** What an SFTP browser tab (`command: "__sftp__"`) browses; persisted so the view survives a restart. */
export interface PanelSftp {
  /** The SSH tab (same workspace) whose live connection is preferred. */
  sourcePanelId?: string;
  /** Saved host to reconnect to when that tab is gone (desktop only). */
  sshHostId?: string;
  /** Inline host of the source tab, kept for the same reason. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sshInline?: Record<string, any>;
  /** Last browsed absolute remote directory. */
  path?: string;
}

export interface PanelState {
  isolatedBrowserSession?: boolean;
  id: string;
  title: string;
  command: string;
  launch?: PanelLaunch | null;
  shell?: boolean;
  startup?: string;
  cwd?: string;
  /**
   * Per-panel override that re-enables alerts when the global
   * `notifications.agentsOnly` is on. Useful for shell tabs where the user
   * does want the "command finished" ping (e.g. a long build script).
   * Default false → panel inherits the global setting.
   */
  alertsForceOn?: boolean;
  /** Exposes saved Built-in SSH hosts as tools to this Claude/Codex tab only. */
  sshMcpEnabled?: boolean;
  /**
   * Runs this shell tab inside the sandbox of an isolated workspace. Narrowing only, desktop-only to change:
   * a remote client keeps the stored value, and it does nothing where the workspace is not isolated.
   */
  sandboxShell?: boolean;
  /**
   * Free-text scratchpad for this tab. Purely a note to self — nothing reads
   * it but the notes dialog, and an empty string is stored as absent.
   */
  notes?: string;
  /** `files:<panelId>` of the Files tab showing this terminal inside its commander; empty for an ordinary tab. */
  hostedBy?: string;
  /** SFTP browser tabs only (`command: "__sftp__"`). */
  sftp?: PanelSftp;
}

export interface ReviewPrInfo {
  id: number;
  number: number;
  restId?: number;
  nodeId?: string;
  title: string;
  status: string;
  mergeStatus: string;
  url: string;
  webUrl: string;
  sourceRefName: string;
  targetRefName: string;
  sourceCommitId?: string;
  targetCommitId?: string;
}

export interface ReviewCheckout {
  mode: string;
  rootPath: string;
  cacheRepoPath: string;
}

export interface ReviewProject {
  id: string;
  name: string;
}

export interface ReviewRepository {
  id: string;
  name: string;
  fullName?: string;
  remoteUrl: string;
}

export interface ReviewSourceRepository {
  id: string;
  name: string;
  fullName: string;
  remoteUrl: string;
  /** True when the PR's source branch lives in the same repository as its target (no fork). */
  sameAsTarget: boolean;
  /** Provider-reported write access to the source repository; null when the provider did not say. */
  canPush: boolean | null;
}

export interface ReviewInfo {
  /** Automation and run that created this isolated review, if any. */
  automationRun?: { workspaceId: string; runId: string };
  provider: import("../review-providers.js").ReviewProviderId;
  prKey: string;
  connectionId: string;
  orgUrl: string;
  parentWorkspaceId: string;
  project: ReviewProject | null;
  repository: ReviewRepository | null;
  pullRequest: ReviewPrInfo | null;
  role: string;
  /** The repository the PR's SOURCE branch lives in; distinct from `repository` (the target). */
  sourceRepository?: ReviewSourceRepository | null;
  /**
   * The PR source commit last incorporated into, or successfully pushed from,
   * this checkout. Bound to provider, connection, PR key, full source ref and
   * source repository; not the activity cursor and not a tracking-ref value.
   */
  sourceBaselineSha?: string;
  checkout: ReviewCheckout | null;
}

export interface QuickfixInfo {
  connectionId: string;
  projectName: string;
  repositoryId: string;
  repositoryName: string;
  remoteUrl: string;
  baseBranch: string;
  parentWorkspaceId: string;
  /** The branch created for this quickfix, recorded at creation; empty on a quickfix that predates it. */
  branchName?: string;
  /** The branch tip last integrated into or pushed from this checkout; same rules as `ReviewInfo.sourceBaselineSha`. */
  sourceBaselineSha?: string;
  hasGitHubIssueContext?: true;
  /**
   * The workspace was started in an empty repository: its branch holds the repository's first commit and becomes the
   * default branch when published. Drives the Pull request pane's copy only; Git outcomes come from the checkout.
   */
  initialCommit?: true;
  githubPullRequestSource?: import("../github-workspace-pr.js").GitHubDevelopmentPullRequest;
  githubProjectDraftSource?: import("../github-project.js").GitHubProjectDraftIdentity;
  gitlabIssueSource?: GitLabIssueWorkspaceSource;
}

/** Local, credential-free identity for reopening a GitLab issue linked to development. */
export interface GitLabIssueWorkspaceSource {
  connectionId: string;
  projectId: number;
  projectPath: string;
  iid: number;
  /** Normalized configured instance URL, including a self-managed path prefix. */
  origin: string;
  /** SHA-256 fingerprint of the host and verified account identity; never a token. */
  accountFingerprint: string;
  /** Stable verified account id or normalized login, used to match a connection after reconnect. */
  accountIdentity: string;
  webUrl: string;
  title: string;
}

export type WorkspaceKind = "docker" | "azure" | "github" | "gitlab" | "gitea" | "task" | "manual" | string;
export type WorkspaceSource = "plugin" | "manual";

/** A saved Jira board view, represented as a child workspace of its Jira inbox. */
export interface JiraBoardWorkspaceInfo {
  parentWorkspaceId: string;
  connectionId: string;
  boardId: string;
  boardName: string;
  projectKeys?: string[];
}

export interface WorkspaceState {
  id: string;
  name: string;
  icon: string;
  color: string;
  kind: WorkspaceKind;
  source: WorkspaceSource;
  pluginId: string;
  cwd: string;
  gitRoots: string[];
  activeRootPath: string;
  gitViewPreferences?: Record<string, "history" | "changes" | "review">;
  notes: string;
  profileId: string;
  connectionId: string;
  activePanelId: string | null;
  activeViewId: string | null;
  splitLayout: string | null;
  splitViewIds: string[];
  panels: PanelState[];
  review: ReviewInfo | null;
  quickfix: QuickfixInfo | null;
  starred: boolean;
  task: TaskState | null;
  /** Runtime-owned automation definition; its identity is this workspace id. */
  automation?: import("../automation.js").AutomationState;
  /** Profile-scoped Jira work items linked to this workspace (no auth data). */
  workItems?: Array<{ ref: import("./task.js").JiraIssueRef; summary: string; status: string }>;
  githubWorkItems?: import("../github-work-item.js").GitHubWorkItem[];
  /** Credential-free identity of the GitLab issue that started this workspace. */
  gitlabIssueSource?: GitLabIssueWorkspaceSource;
  githubPullRequestLinks?: import("../github-workspace-pr.js").GitHubWorkspacePullRequest[];
  /** Profile-scoped saved Jira board view; only used by `kind: "jira-board"` workspaces. */
  jiraBoard?: JiraBoardWorkspaceInfo;
  /** Id of the `kind: "group"` workspace of the same profile this workspace is filed under. Purely organisational. */
  groupId?: string;
  /**
   * Lets Claude Code / Codex terminals started in this workspace create and watch
   * tasks through the internal MCP. Off by default, desktop-only to turn on, and
   * never inherited by the task workspaces it creates.
   */
  internalMcpEnabled?: boolean;
  /** Enables read-only Jira tools for agents in this workspace; off by default and never inherited. */
  jiraMcpEnabled?: boolean;
  /**
   * Lets agents in this workspace read AND write GitHub through the internal MCP (issues, comments, pull
   * requests, workflows, start development) with the account of the profile's connection, without asking.
   * Off by default, never inherited, desktop-only to turn on (a remote viewer may only turn it off).
   */
  githubMcpEnabled?: boolean;
  gitlabMcpEnabled?: boolean;
  /** Opt-in to Gitea read and write tools for local agents in this workspace. */
  giteaMcpEnabled?: boolean;
  giteaIssue?: import("../gitea-requests.js").GiteaIssueLink;
  /** Jira MCP comment suggestions awaiting review; never posted automatically. */
  jiraMcpCommentDrafts?: import("./task.js").JiraCommentDraft[];
  /**
   * Lets every eligible Claude Code / Codex tab of this workspace use the Built-in SSH
   * tools without ticking the tab's own `sshMcpEnabled`. Same rules as the internal
   * MCP: off by default, desktop-only to turn on, never on a task workspace.
   */
  sshMcpEnabled?: boolean;
  /**
   * Runs the agent tabs of this workspace (and the Worker/Judge of its tasks) inside the sandbox.
   * Off by default, desktop-only to change, inherited by the workspaces created from it.
   */
  sandboxEnabled?: boolean;
  /** Destinations the user allowed this workspace's sandbox to reach (beyond its agent and toolchain defaults). */
  sandboxAllowedDomains?: string[];
  /** Destinations the user refused for this workspace's sandbox: they are denied without asking. Never overlaps the allowed list. */
  sandboxBlockedDomains?: string[];
  /**
   * macOS only: the isolated agents of this workspace may read the user's Keychain (read-only), for tools that keep
   * their passwords there. Widens access: off by default, desktop-only to turn on, inherited by tasks and companions.
   */
  sandboxKeychainRead?: boolean;
  /**
   * Commands the isolated agents of this workspace run OUTSIDE the sandbox, on the host (their output is all the agent
   * sees). Widens access: desktop-only to change, and a task or automation always carries its parent's list.
   */
  sandboxHostCommands?: SandboxHostCommand[];
  /**
   * ISO timestamp of the last CONFIRMED, workspace-scoped piece of user work
   * — meaningful terminal input that the backend accepted, creating this
   * workspace, a task lifecycle action, or a successful git/review mutation
   * driven from the built-in UI. Stamped only after the action succeeded,
   * never optimistically, and only through `markWorkspaceWorked()`.
   *
   * Explicitly NOT moved by: activating a workspace or session, switching a
   * tab, focusing a grid cell, opening a launch panel, searching, starring,
   * collapsing, reordering, passive terminal focus/mouse sequences, PTY
   * output, agent-internal writes, polling, hooks, running/progress/
   * completion signals, attention alerts, or background refreshes. An agent's
   * ongoing work therefore does not extend it — `RUNNING` already answers
   * "what is working"; this field answers "where did I work".
   *
   * Replaces the old `lastUsedAt`, which conflated navigation with work.
   * Deliberately NOT backfilled from it: the historical values are
   * contaminated by activations and cannot be told apart after the fact, so
   * the recent section starts empty after an upgrade and fills with real work.
   */
  lastWorkedAt?: string;
  /** Latest successful interactive agent turn in this workspace (ISO). Independent of user work and tab activity. */
  lastAgentFinishedAt?: string;
}

// ------- SSH app state -------

export interface SshSettings {
  importedSshConfig: boolean;
}

export interface SshAppState {
  hosts: SshHost[];
  keys: SshKey[];
  certificates: SshCert[];
  knownHosts: Record<string, unknown>;
  settings: SshSettings;
}

// ------- Azure / GitHub connections -------

export interface AzureConnection {
  id: string;
  label: string;
  orgUrl: string;
  pat?: string;
  enabled: boolean;
  /**
   * Owning profile. Connections are profile-owned (the provider inbox, PR
   * reviews and quickfix workspaces land in this profile); the credential
   * secret itself stays global per install. Empty/missing = "default".
   */
  profileId?: string;
}

export interface GitHubConnection {
  id: string;
  label: string;
  token?: string;
  tokenRef?: string;
  hostUrl?: string;
  apiBaseUrl?: string;
  currentUserLogin?: string;
  ownerFilters?: string[];
  repositoryFilters?: string[];
  projects?: SavedGitHubProject[];
  enabled: boolean;
  /** Owning profile — see AzureConnection.profileId. */
  profileId?: string;
}

export interface GitLabConnectionCapabilities {
  requestChanges: "yes" | "no" | "unknown";
  autoMergeParam: "auto_merge" | "merge_when_pipeline_succeeds";
  cancelAutoMerge: "cancel_auto_merge" | "legacy";
  approvalState: "yes" | "no" | "unknown";
}

export interface GitLabConnection {
  id: string;
  label: string;
  enabled: boolean;
  /** Owning profile — see AzureConnection.profileId. */
  profileId?: string;
  /** Instance root, `https://gitlab.com` or a self-managed host (optionally with a relative-URL prefix). */
  hostUrl: string;
  /** Derived by the backend from `hostUrl` (`<hostUrl>/api/v4`); a stored value is never trusted. */
  apiBaseUrl?: string;
  /** Derived from the connection id by the backend, never taken from a request. */
  tokenRef?: string;
  /** Optional SSH host when it differs from the host in `hostUrl`. */
  sshHost?: string;
  currentUserId?: string;
  /** GitLab username. */
  currentUserLogin?: string;
  currentUserName?: string;
  /** `GET /user` answered with a bot user (project/group access token). */
  isBot?: boolean;
  projectFilters?: string[];
  pollSeconds?: number;
  reviewRoot?: string;
  server?: { version: string; revision?: string; enterprise?: boolean; plan?: string; checkedAt: string };
  token?: { scopes: string[]; expiresAt: string | null; granular: boolean; checkedAt: string };
  capabilities?: GitLabConnectionCapabilities;
}

export interface GiteaConnection {
  id: string;
  label: string;
  enabled: boolean;
  profileId: string;
  /** Instance root, including the reverse proxy path when present. */
  hostUrl: string;
  tokenRef: string;
  currentUserId: string;
  currentUserLogin: string;
  currentUserName: string;
  version: string;
  repositoryFilters: string[];
  pollSeconds: number;
  reviewRoot: string;
}

// ------- Workspace grid -------

export type WorkspaceGridLayout = "cols" | "rows" | "top-split" | "left-split" | "grid";

export interface WorkspaceGridState {
  layout: WorkspaceGridLayout;
  /** Length === LAYOUTS[layout].slots; null = empty slot */
  cellWorkspaceIds: (string | null)[];
}

export interface ScratchpadRecord {
  workspaceId: string;
  profileId: string;
  name: string;
  path: string;
  createdAt: string;
}

// ------- AppState (persisted) -------

export interface SidebarNoteRecord {
  owner: "profile" | "workspace" | "installation";
  ownerId: string;
  id: string;
  text: string;
  revision: number;
  previousText?: string;
  color?: import("../sidebar-notes.js").SidebarNoteColor;
  /** ISO time the text last changed; absent on notes saved before it was recorded. */
  updatedAt?: string;
}

export interface AppState {
  activeWorkspaceId: string;
  settings: Settings;
  tabTemplates: TabTemplate[];
  profiles: Profile[];
  workspaces: WorkspaceState[];
  /** Backend-owned records for app-managed scratchpad workspaces. */
  scratchpads?: ScratchpadRecord[];
  sidebarNotes?: SidebarNoteRecord[];
  ssh: SshAppState;
  /** @deprecated Global grid moved to Profile.workspaceGrid; kept for downgrade compat. */
  workspaceGrid?: WorkspaceGridState | null;
  /** Per-window state slots. Replaces the single-window global state. */
  windowSlots: WindowSlot[];
  /** Windows that show a profile of another desktop; never mixed into `windowSlots`. */
  peerWindows?: import("../peers.js").PeerWindowSlot[];
  // Legacy aliases
  activeProjectId?: string;
  projects?: WorkspaceState[];
}

// ------- Runtime-only state pieces broadcast to frontend -------

/** Only stable, non-textual OSC 7501 state leaves the PTY owner. */
export type TerminalProgramStatus =
  "idle" | "working" | "blocked" | "permission" | "question" | "auth" | "done" | "error";

export interface AttentionState {
  sessions: Record<
    string,
    {
      sessionId: string;
      workspaceId: string;
      panelId: string;
      lastActivity: string;
      alertKind: string | null;
      alertedAt: string | null;
      programStatus?: TerminalProgramStatus;
      /** The tab's name with the agent's topic; absent when the stored name applies. Runtime-only. */
      tabTitle?: import("../agent-topic.js").TabTitleParts;
      /** Provider that supplied the live topic, including agents started inside an ordinary shell. */
      topicAgent?: import("../agent-topic.js").TopicAgent;
      activity?: "idle" | "running" | "done" | string;
      /**
       * Epoch ms when the current "running" stretch began; 0 (or absent) when
       * the session is not running. Runtime-only — like the rest of this
       * snapshot it is never persisted into AppState.
       */
      activityStartedAt?: number;
      agentLike?: boolean;
      hasUserInput?: boolean;
      lastExitCode?: number | null;
      lastCommandFinishedAt?: number;
    }
  >;
  /** Process lifetime for all workspaces, including SSH. An absent key means no process. Independent of command activity. */
  processStatus?: Record<string, "running" | "exited" | "idle">;
  /** Running local terminals: true = launched inside the sandbox, false = running outside it. Runtime-only. */
  isolation?: Record<string, boolean>;
  byWorkspace?: Record<string, AttentionBucket>;
  byProject?: Record<string, AttentionBucket>;
  activeWorkspace?: AttentionBucket | null;
  activeProject?: AttentionBucket | null;
  alerts?: Alert[];
}

export interface AttentionBucket {
  count: number;
  latestAt: string | null;
  alerts: AttentionAlert[];
}

export interface AttentionAlert {
  /**
   * Stable identity of ONE backend alert instance, minted once in
   * `addProjectAlert()` and never regenerated. A rebroadcast, a reconnect or a
   * renderer-side cache replay carries the same id, so the notification
   * capture can tell "the same alert again" from "a genuinely new alert for
   * the same panel" — the latter always gets a fresh id. V2 plan, Fáze 2.
   */
  alertId: string;
  projectId: string;
  panelId: string;
  sessionId: string;
  title: string;
  exitCode: number | null;
  kind: string;
  tier: number;
  urgency: string;
  detail: string;
  /**
   * Human-readable context for the alert, when the source provided any.
   * For `kind: "question"` this is what the agent is actually asking about —
   * either the summary strIDEterm derived from a `PermissionRequest` hook
   * (`"Bash: chmod +x deploy.sh"`) or, failing that, Claude's own hook
   * `message` (`"Claude needs your permission to use Bash"`). `detail` stays
   * the technical code; nothing human goes in there.
   */
  message?: string;
  jiraIssueRef?: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
  /** Backend event time. The renderer uses it as the event's `occurredAt`. */
  at: string;
}

export type DockerBackendId = string;

export interface DockerBackend {
  id: DockerBackendId;
  type: "host" | "wsl";
  label: string;
  available: "pending" | "ok" | "error";
  error?: string;
}

export interface DockerLabels {
  composeProject?: string;
  composeService?: string;
  composeWorkingDir?: string;
  composeConfigFiles?: string;
  raw: Record<string, string>;
}

export interface DockerContext {
  Name: string;
  DockerEndpoint: string;
  Current: boolean;
  backendId: DockerBackendId;
  available: "pending" | "ok" | "error";
  error?: string;
  containerCount?: number;
}

export interface DockerContainer {
  ID: string;
  Names: string;
  Image: string;
  ImageID: string;
  Command: string;
  Created: number;
  RunningFor: string;
  Ports: string;
  Status: string;
  State: string;
  Size: string;
  Labels: string;
  parsedLabels?: DockerLabels;
  health?: "healthy" | "unhealthy" | "starting" | "none";
  backendId: DockerBackendId;
  contextName: string;
  [key: string]: unknown;
}

export interface DockerImage {
  ID: string;
  Repository: string;
  Tag: string;
  CreatedSince: string;
  Size: string;
  backendId: DockerBackendId;
  contextName: string;
}

export interface DockerVolume {
  Name: string;
  Driver: string;
  Mountpoint?: string;
  Scope?: string;
  backendId: DockerBackendId;
  contextName: string;
}

export interface DockerNetwork {
  ID: string;
  Name: string;
  Driver: string;
  Scope?: string;
  CreatedAt?: string;
  backendId: DockerBackendId;
  contextName: string;
}

export interface DockerState {
  available: boolean;
  backends: DockerBackend[];
  contexts: DockerContext[];
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
  lazydocker: Record<DockerBackendId, { available: boolean; error: string }>;
  error: string;
  lastUpdatedAt: string | null;
}

export interface GitFileEntry {
  path: string;
  code: string;
  [key: string]: unknown;
}

export interface GitDiffStat {
  files: number;
  insertions: number;
  deletions: number;
  renames: number;
  deletes: number;
}

export interface GitChangeGroup {
  name: string;
  files: GitFileEntry[];
  diffStat: GitDiffStat;
}

export interface GitLogEntry {
  hash: string;
  date: string;
  author: string;
  refs: string;
  subject: string;
}

export interface GitOperationState {
  kind: "idle" | "rebase" | "merge" | "cherry-pick" | "revert";
  inProgress: boolean;
  label: string;
  details: string;
  conflicts: Array<{ path: string; ours: string; theirs: string }>;
  canContinue: boolean;
  canAbort: boolean;
}

export interface GitLazygitState {
  available: boolean;
  backend: "host" | "wsl" | null;
  error: string;
  launch?: string;
}

export interface GitWorktreeEntry {
  path: string;
  branch: string;
  head: string;
  isCurrent: boolean;
  isMainWorktree: boolean;
  dirty: boolean;
  dirtyCount: number;
  /** False when this worktree has not been scanned for uncommitted changes. */
  dirtyKnown?: boolean;
  /** True when dirty/clean is the last known value and may be out of date. */
  dirtyStale?: boolean;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  branchMerged?: boolean;
}

export interface GitCompareWithBase {
  baseBranch: string;
  aheadCount: number;
  behindCount: number;
  commits: GitLogEntry[];
  files: GitFileEntry[];
  diffStat: GitDiffStat;
  potentialConflicts: string[];
  baseChangedFiles: string[];
}

export interface GitSnapshot {
  workspaceId: string;
  projectId?: string;
  cwd: string;
  rootPath?: string;
  available: boolean;
  root: string;
  repository: string;
  branch: string;
  remotes: Record<string, string[]>;
  commitCount: number;
  dirty: boolean;
  dirtyCount: number;
  status: GitFileEntry[];
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
  changes: {
    staged: GitChangeGroup;
    unstaged: GitChangeGroup;
    untracked: GitChangeGroup;
  };
  diffStat: GitDiffStat;
  log: GitLogEntry[];
  lazygit: GitLazygitState;
  gitDir: string;
  gitCommonDir: string;
  isWorktree: boolean;
  isMainWorktree: boolean;
  branchMerged?: boolean;
  worktreePath: string;
  mainWorktreePath: string;
  siblingWorktrees: GitWorktreeEntry[];
  upstream: string;
  /** The configured upstream ref does not exist on the remote (`[gone]`), e.g. before the first push. */
  upstreamGone?: boolean;
  baseBranch: string;
  branchNames: string[];
  stashCount: number;
  aheadCount: number;
  behindCount: number;
  compareWithBase: GitCompareWithBase;
  lastFetchAt: string | null;
  operationState: GitOperationState;
  error: string;
  lastUpdatedAt: string;
  /**
   * ISO timestamp of the last write to this workspace — the newest of the last
   * commit/checkout (HEAD mtime) and any uncommitted working-tree edit. Null
   * when unknown. Drives the relative "last change" chip on the sidebar card.
   */
  lastChangeAt: string | null;
}

export interface GitConnectionInfo {
  id: string;
  label: string;
  provider: string;
  enabled: boolean;
}

export interface GitState {
  workspaces: Record<string, GitSnapshot>;
  projects?: Record<string, GitSnapshot>;
  activeWorkspace: GitSnapshot | null;
  activeProject?: GitSnapshot | null;
  connections: GitConnectionInfo[];
}

export interface AzureDevopsState {
  inboxItems: unknown[];
  connections: AzureConnection[];
  lastUpdatedAt: string | null;
  error: string;
}

/** The snapshot shape every review provider (Azure DevOps, GitHub, GitLab) publishes. */
export type ProviderSnapshotState = AzureDevopsState;

export interface ReviewBridgeState {
  sessions: Record<string, unknown>;
  enabled: boolean;
}

export interface RemoteAccessState {
  enabled: boolean;
  host: string;
  port: number;
  urls?: string[];
  error?: string;
  tunnel: {
    active: boolean;
    url: string | null;
    error: string | null;
  };
}

/** The GitHub releases comparison `createVersionChecker` (electron/backend/version-checker.ts) caches and hands out. */
export interface VersionCheckState {
  lastCheckAt: string;
  etag: string;
  latestVersion: string;
  latestUrl: string;
  versionsBehind: number;
  releases: Array<{ tag: string; url: string; publishedAt: string }>;
}

export interface RecoveryCandidate {
  taskId: string;
  workspaceId: string;
  workspaceName: string;
  profileId: string;
  currentRound: number;
  maxRounds: number;
  /** The task state at the time the app was closed (e.g. "running", "judge-evaluating"). */
  previousState: string;
}

/**
 * What actually happened to ONE recovery candidate.
 *
 * The recovery batch used to answer `{ ok: true }` unconditionally, so a
 * refused resume, a dangling attached Primary or a failed session spawn all
 * reported success — and an explicit Resume stamped `lastWorkedAt` on a
 * workspace whose agent never came back (V4 review, §"P1 — task recovery
 * hlásí úspěch"). Every processed candidate now reports its own result:
 *
 *   - "continued" — the agent was resumed AND the session it must re-orient in
 *     is up. The only outcome that counts as work.
 *   - "fresh"     — the round history was reset; the task is idle and startable.
 *   - "skipped"   — the user left it paused. Nothing was attempted.
 *   - "stale"     — the workspace was not (or no longer) a candidate: this
 *     window already settled it, or another window got there first. Settled,
 *     not failed — the renderer may drop it, and nothing is stamped. Without
 *     it the backend answered such a request by omitting the key, which the
 *     renderer read as success (V5 review, §"P2 — recovery kontrakt končí
 *     před transportní hranicí", oprava 2).
 *   - "failed"    — the decision could not be carried out. The candidate stays
 *     in the list so it can be retried or skipped, and never stamps work.
 */
export type RecoveryOutcome = "continued" | "fresh" | "skipped" | "stale" | "failed";

/** Every value the contract defines. A response carrying anything else is as
 *  unusable as one carrying nothing, so the renderer validates against this. */
export const RECOVERY_OUTCOMES: readonly RecoveryOutcome[] = ["continued", "fresh", "skipped", "stale", "failed"];

/** Every outcome that means "this candidate is done with"; the renderer may
 *  drop those from its local list. Anything else — `failed`, or a missing /
 *  unrecognised value — keeps the candidate. */
export const SETTLED_RECOVERY_OUTCOMES: readonly RecoveryOutcome[] = ["continued", "fresh", "skipped", "stale"];

/**
 * Who asked for a recovery batch.
 *
 * "interactive" is a person clicking Resume / Start fresh / Resume all, and is
 * the only origin that stamps `lastWorkedAt`. "internal" is a delegation from
 * another endpoint that owns its own stamp (`resumeTask`), or a future
 * automatic recovery, and stamps nothing.
 */
export type RecoveryOrigin = "interactive" | "internal";

/**
 * The result of one `resolveTaskRecovery` batch. `ok` is derived — it is false
 * as soon as ANY processed candidate failed — so a mixed batch can no longer
 * present itself as a clean success.
 */
export interface RecoveryResult<Payload = unknown> {
  ok: boolean;
  /** Keyed by workspace id. EVERY requested id gets an outcome. */
  outcomes: Record<string, RecoveryOutcome>;
  payload: Payload;
}

/**
 * What the renderer learned from one recovery batch.
 *
 * `unanswered` lists the requested ids the response carried no recognisable
 * outcome for. That is a PROTOCOL failure, not a success: those candidates
 * stay in the local list and the dialog says so, instead of the old
 * `ok: result?.ok !== false` / `outcomes[id] !== "failed"` pair silently
 * turning a missing or malformed response into "all done" (V5 review,
 * §"P2 — recovery kontrakt končí před transportní hranicí").
 */
export interface RecoveryDecisionReport {
  ok: boolean;
  outcomes: Record<string, RecoveryOutcome>;
  unanswered: string[];
}

export interface MetaState {
  appVersion: string;
  /** Optional feature flags for remote clients talking to hosts that may predate a route. */
  capabilities?: {
    telegramPreferencesAutosave?: boolean;
    mobileGitLabProjectJobLogs?: boolean;
    mobileGitLabIssueNotes?: boolean;
    mobileGitLabIssueCreate?: boolean;
    mobileGitHubIssueCreate?: boolean;
    /** A paired phone may edit, close and reopen issues, rerun and cancel runs, and set PR metadata and follow. */
    mobileRepositoryActions?: boolean;
    mobileCiDispatch?: boolean;
    mobileTaskSettings?: boolean;
    issueDevelopment?: boolean;
    /** createWorktree takes `agent`; an older host would ignore it and start nothing. */
    worktreeAgent?: boolean;
    mobileGitHubIssueComments?: boolean;
    mobileJiraInboxCreation?: boolean;
  };
  repositoryUrl: string;
  distribution: AppDistribution;
  microsoftStoreUrl: string;
  /** Null until the first GitHub check answers; never a GitHub comparison on a Microsoft Store install. */
  versionCheck: VersionCheckState | MicrosoftStoreUpdateStatus | null;
  platform: string;
  recoveryCandidates: RecoveryCandidate[];
}

// ------- Remote slim-core contract -------

/**
 * The light git fields the always-on UI (sidebar cards, tab bar, hero) reads —
 * everything the heavy GitSnapshot carries beyond these is pane-only detail
 * fetched on demand. Pushed as `payload.gitSummaries[workspaceId]` in the slim
 * remote core (protocol 2); absent on the desktop full payload, where the same
 * six fields are read straight off `git.workspaces[id]`.
 */
export interface GitSummary {
  verifiedGitHubPullRequestRoots?: string[];
  available: boolean;
  branch: string;
  dirty: boolean;
  dirtyCount: number;
  branchMerged?: boolean;
  lastChangeAt: string | null;
  stale?: boolean;
  refreshing?: boolean;
  refreshError?: string | null;
  error?: string | null;
  verified?: boolean;
  summaryOnly?: boolean;
}

/**
 * Per-resource revision map in the slim remote core. Keys are resource ids
 * (`git:<workspaceId>`, `docker`, `azure-inbox`, `github-inbox`, …); values are
 * opaque change tokens the client compares to decide whether a cached detail is
 * stale. Purely a freshness signal — never a correctness boundary.
 */
export type RemoteResourceRevisions = Record<string, string>;

/**
 * Runtime-only, never persisted: the Azure DevOps workspaces whose closed-PR
 * cleanup is running right now, and the last finished run of each. In the
 * payload rather than renderer state so every client — the phone that started
 * it, the desktop, one that connects mid-run or after the end — shows the same
 * spinner and learns the same outcome.
 */
export interface AzureClosedPrCleanupState {
  parentWorkspaceIds: string[];
  /**
   * At most one per parent: the outcome its last run delivered. An Azure DevOps run keeps the legacy shape
   * (`azure:closed-pr-cleanup:finished`); any other provider's carries `provider`.
   */
  lastRuns: Array<AzureClosedPrCleanupFinished | ClosedPrCleanupFinished>;
}

// ------- Full payload broadcast to frontend -------

export interface AutomationUiState {
  paused: boolean;
  byWorkspaceId: Record<string, unknown>;
  recentRuns: Array<Record<string, unknown>>;
  recentAgentChanges?: import("../automation-agent-change.js").AutomationAgentChange[];
  connections?: Array<{
    id: string;
    label: string;
    profileId: string;
    source: import("../automation-events.js").AutomationEventSource;
  }>;
  queries?: Array<{ id: string; name: string; connectionId: string; profileId: string }>;
}

export interface StatePayload {
  meta: MetaState;
  appState: Omit<AppState, "sidebarNotes">;
  workspace: WorkspaceState | null;
  attention: AttentionState;
  docker: DockerState;
  git: GitState;
  azureDevops: AzureDevopsState;
  github: ProviderSnapshotState;
  gitlab: ProviderSnapshotState;
  gitea: ProviderSnapshotState;
  reviewBridge: ReviewBridgeState;
  plugins: unknown[];
  environment: Record<string, unknown>;
  remoteAccess: RemoteAccessState;
  taskRunner: Record<string, unknown>;
  automations?: AutomationUiState;
  jiraWorkspaceViews?: JiraWorkspaceViewsSnapshot;
  azureClosedPrCleanup: AzureClosedPrCleanupState;
  /** Runtime-only: running long operations and their last results (24 h). */
  operations: OperationsState;
  /** Review Git operations running now and finished within 24 h (runtime-only, never persisted). */
  reviewGit: ReviewGitState;
  /** profileId → change counter of that profile's sidebar notes (runtime-only, restarts at 0; never note text). */
  sidebarNotesRevisions: Record<string, number>;
  /** Change counter of the installation's note (runtime-only, starts at the clock; never note text, never profile-scoped). */
  installationNoteRevision: number;
  /** SSH file transfers running now and finished within 24 h (runtime-only, never persisted). */
  sshFileTransfers: SshFileTransfersState;
  /** Copies of a paired desktop's attachments into local workspaces, queued or running now and finished within 24 h. */
  peerAttachmentCopies: PeerAttachmentCopiesState;
  /** Review agents waiting in their terminal for the user to trust their checkout (runtime-only). */
  reviewTrust: ReviewTrustState;
  /** Usage limits close or used up while agents run on them (runtime-only). */
  usageWarnings: UsageWarningsState;
  /** Pending MCP PR actions awaiting an explicit application decision. */
  reviewPrActions: ReviewPrActionsState;
  /** Per-remote-client context — only set when the payload is composed for a specific remote session. */
  remoteClient?: RemoteClientContext;
}

/** Per-remote-client view context injected by the registry when composing. */
export interface RemoteClientContext {
  id: string;
  profileId: string;
  activeWorkspaceId: string;
  activeSessionId: string;
  workspaceGrid?: WorkspaceGridState | null;
}

// ------- Remote slim-core payload (protocol 2) -------

/**
 * The slim `appState` the remote core carries — an explicit ALLOWLIST, not the
 * full persisted `AppState`. Built by `buildRemoteCoreAppState`. Deliberately
 * omits the legacy `projects`/`activeProjectId` aliases (unread by the
 * renderer) and reduces `ssh` to non-secret host metadata (private key material
 * in `keys`/`certificates`/`knownHosts` never reaches a browser). `settings`
 * keeps the shape the remote Settings dialog reads but with provider PATs /
 * GitHub tokens / Telegram connections and the tunnel token+binary path
 * stripped (see `slimRemoteSettings`).
 */
export interface RemoteCoreAppState {
  /** VIEWER-scoped (from `remoteClient`), NOT the desktop-global selection — the
   *  remote renderer reads its own `remoteClient.activeWorkspaceId`; empty for an
   *  unbound socket. */
  activeWorkspaceId: string;
  settings: Settings;
  tabTemplates: TabTemplate[];
  profiles: Profile[];
  /** Only the workspaces in the client's active profile. */
  workspaces: WorkspaceState[];
  /** profileId → workspace count, computed from the FULL workspace list BEFORE
   *  profile-filtering. Lets the remote Profiles dialog show an accurate count
   *  for every profile even though `workspaces` above carries only the viewer's
   *  one profile — a bare count leaks no workspace data. */
  profileWorkspaceCounts: Record<string, number>;
  /** Reduced per-window slots ({ id, profileId, windowIndex }). */
  windowSlots: unknown[];
  /** Host metadata only — keys/certificates/knownHosts are stripped. */
  ssh?: Pick<SshAppState, "hosts" | "settings">;
  /** VIEWER-scoped (from `remoteClient.workspaceGrid`), NOT the desktop-global
   *  grid — the remote renderer reads its own per-client grid; absent for an
   *  unbound socket. */
  workspaceGrid?: WorkspaceGridState | null;
}

/**
 * Reduced provider (Azure DevOps / GitHub) snapshot in the core: badge +
 * notification fields only, profile-filtered. Per-PR entries drop the heavy
 * detail collections (threads / issueComments / reviews / changedFiles), which
 * are fetched on demand via the PR detail endpoint.
 */
export interface RemoteProviderSummary {
  connections: unknown[];
  pullRequests: Record<string, unknown>;
  reviewActivity: unknown[];
  trackedPullRequests: Record<string, unknown>;
  sync?: unknown;
  lastUpdatedAt: string | null;
  error: string;
}

/**
 * The explicit slim remote-state contract (protocol 2). NOT a partially
 * populated desktop `StatePayload`: the remote transport and app store treat it
 * as its own type so a summary field is never confused with a full snapshot.
 * Full git logs, provider PR threads, review-bridge contexts and Docker lists
 * live behind the on-demand detail resources, never in here.
 */
export interface RemoteStateV2 {
  /** Slim-core contract version (== 2). Lets an old tab detect the shape. */
  stateProtocol: number;
  /** Capabilities the server selected for this client (intersection of what the
   *  client advertised and what the server supports). */
  capabilities: string[];
  /** Monotonic per-broadcast revision. The client applies a snapshot only when
   *  its revision is newer than the last applied one (bootstrap→WS handoff). */
  coreRevision: number;
  meta: MetaState;
  appState: RemoteCoreAppState;
  workspace: WorkspaceState | null;
  attention: AttentionState;
  taskRunner: Record<string, unknown>;
  automations?: AutomationUiState;
  jiraWorkspaceViews?: JiraWorkspaceViewsSnapshot;
  /** Only the client's profile's parents and runs. */
  azureClosedPrCleanup: AzureClosedPrCleanupState;
  /** Only the client's profile's operations. */
  operations: OperationsState;
  /** Only the client's profile's operations. */
  reviewGit: ReviewGitState;
  /** Only the client's own profile's notes counter. */
  sidebarNotesRevisions: Record<string, number>;
  /** The installation's note counter: one number for every client, whatever its profile. */
  installationNoteRevision: number;
  /** Only the client's profile's SSH file transfers. */
  sshFileTransfers: SshFileTransfersState;
  /** Always empty: copies into this machine's workspaces are for its own desktop windows, never a remote client. */
  peerAttachmentCopies: PeerAttachmentCopiesState;
  /** Only the client's profile's review agents waiting for folder trust. */
  reviewTrust: ReviewTrustState;
  /** Only the client's profile's usage limit warnings. */
  usageWarnings: UsageWarningsState;
  /** Pending MCP PR actions in the remote client's active profile only. */
  reviewPrActions: ReviewPrActionsState;
  plugins: unknown[];
  environment: Record<string, unknown>;
  /** Share-URL surface only (token blanked). */
  remoteAccess: Partial<RemoteAccessState>;
  /** Light git fields per profile workspace; full snapshots are detail. */
  gitSummaries: Record<string, GitSummary>;
  git: { connections: unknown[] };
  azureDevops: RemoteProviderSummary;
  github: RemoteProviderSummary;
  gitlab: RemoteProviderSummary;
  /** Older desktops omit this provider. */
  gitea?: RemoteProviderSummary;
  /** Per-PR badge counts/status only. agentPrompts + full contexts are detail. */
  reviewBridge: { pullRequests: Record<string, unknown> };
  docker: Record<string, unknown>;
  /** Per-resource change tokens (freshness signal, never a correctness boundary). */
  revisions: RemoteResourceRevisions;
  remoteClient?: RemoteClientContext;
}
