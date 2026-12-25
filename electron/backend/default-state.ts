import path from "node:path";
import { randomUUID } from "node:crypto";
import { APP_CONFIG } from "../../config/app-config.js";
import type {
  AppState,
  GitLabConnection,
  WorkspaceState,
  Profile,
  TabTemplate,
  ScratchpadRecord,
  WindowSlot,
  MobileCapability,
  MobileDeviceRecord,
  MobileDeviceState,
} from "../shared/types/state.js";
import { GITLAB_DEFAULT_HOST_URL, parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { normalizeGiteaRepositoryFilters, parseGiteaHost } from "../shared/gitea-host.js";
import { connectionSecretRef } from "./shared/connection-secret.js";
import { providerFromWorkspaceKind, reviewProviderInfo } from "../shared/review-providers.js";
import { sanitizeJiraPollingState } from "./jira/jira-polling.js";
import { normalizeRegistryConnections } from "./sandbox/registry-connections.js";
import { defaultPeerSettings } from "../shared/peers.js";
import { normalizePeerSettings } from "./peers/peer-settings.js";
import { normalizePeerWindows } from "./peers/peer-windows.js";
import { JIRA_CONNECTION_HEALTH_STATES } from "../shared/jira-error-codes.js";
import {
  DEFAULT_JIRA_COMMENT_ATTRIBUTION,
  normalizeJiraCommentAttribution,
} from "../shared/jira-comment-attribution.js";
import {
  DEFAULT_JIRA_AGENT_ATTACHMENT_LIMITS,
  normalizeJiraAgentAttachmentLimits,
} from "../shared/jira-agent-attachments.js";
import { clampJiraPollSeconds, JIRA_POLL_DEFAULT_SECONDS } from "../shared/jira-poll-interval.js";
import { normalizeSidebarNotes } from "./sidebar-notes.js";
import { hasKindSpecificParent } from "../shared/workspace-tree.js";
import {
  DEFAULT_AGENT_USAGE_SETTINGS,
  USAGE_INTERVAL_OPTIONS,
  USAGE_WARN_PERCENT_OPTIONS,
} from "../shared/agent-usage.js";
import {
  createAccessToken,
  defaultAzureReviewRoot,
  defaultGitHubReviewRoot,
  defaultGitLabReviewRoot,
  strideDataDir,
  normalizeWorkspaceGrid,
  repairVisibleText,
  normalizeTtlMinutes,
  TELEGRAM_QUESTION_FORWARD_MIGRATION,
  JIRA_POLLING_STATE_FILE_MIGRATION,
  JIRA_AUTH_KINDS,
  normalizeWorkspace,
  groupChildWorkspaces,
} from "./state-normalize-workspace.js";
export {
  strideDataDir,
  createAccessToken,
  TELEGRAM_QUESTION_FORWARD_MIGRATION,
  JIRA_POLLING_STATE_FILE_MIGRATION,
  normalizeWorkspace,
  GRID_LAYOUT_SLOTS,
  normalizeWorkspaceGrid,
} from "./state-normalize-workspace.js";

export function createDefaultState(): AppState & { activeProjectId: string; projects: WorkspaceState[] } {
  const state = {
    activeWorkspaceId: "",
    settings: {
      theme: APP_CONFIG.ui.defaultTheme,
      sidebarWidth: APP_CONFIG.ui.sidebarWidth,
      sidebarCollapsed: APP_CONFIG.ui.sidebarCollapsed,
      logLevel: APP_CONFIG.logging.level as "error" | "warn" | "info" | "debug" | "trace",
      notifications: {
        programStatus: true,
        agentTopic: true,
        promptQuietMs: APP_CONFIG.notifications.promptQuietMs,
        notifyOnActivity: false,
        agentQuietMs: APP_CONFIG.notifications.agentQuietMs,
        agentQuietFastMs: APP_CONFIG.notifications.agentQuietFastMs,
        alertCooldownMs: APP_CONFIG.notifications.alertCooldownMs,
        userInteractionGraceMs: APP_CONFIG.notifications.userInteractionGraceMs,
        shellIntegration: APP_CONFIG.notifications.shellIntegration,
        agentHook: APP_CONFIG.notifications.agentHook,
        debug: APP_CONFIG.notifications.debug,
        agentsOnly: APP_CONFIG.notifications.agentsOnly,
        subagentCompletion: APP_CONFIG.notifications.subagentCompletion,
        autoApprovePermissions: APP_CONFIG.notifications.autoApprovePermissions,
      },
      ssh: {
        defaultLaunchVia: (["ssh2", "wsl"].includes(APP_CONFIG.ssh.defaultLaunchVia)
          ? APP_CONFIG.ssh.defaultLaunchVia
          : "system-ssh") as "ssh2" | "system-ssh" | "wsl",
        systemSshPath: APP_CONFIG.ssh.systemSshPath,
        wslDefaultDistro: APP_CONFIG.ssh.wslDefaultDistro,
        wslSshExec: APP_CONFIG.ssh.wslSshExec,
        agentPath: APP_CONFIG.ssh.agentPath,
        defaultAgentMode: "auto" as const,
        requireEncryptedStorage: APP_CONFIG.ssh.requireEncryptedStorage,
      },
      remoteAccess: {
        enabled: APP_CONFIG.remoteAccess.enabled,
        paused: false,
        host: APP_CONFIG.remoteAccess.host,
        networkAccess: true,
        port: APP_CONFIG.remoteAccess.port,
        token: createAccessToken(),
        customPublicUrl: "",
        cloudflaredPath: "",
        autoTunnel: false,
        sessionIdleTtlMinutes: 1440,
        sessionAbsoluteTtlMinutes: 10080,
      },
      automations: { paused: false },
      taskDefaults: {
        workerProvider: { providerId: "claude", model: "sonnet" },
        judgeProvider: { providerId: "claude", model: "opus" },
      },
      integrations: {
        azureDevops: {
          enabled: true,
          reviewRoot: defaultAzureReviewRoot(),
          defaultPollSeconds: 120,
          connections: [],
        },
        github: {
          enabled: true,
          reviewRoot: defaultGitHubReviewRoot(),
          defaultPollSeconds: 120,
          connections: [],
        },
        // A fixed value: normalizeState mints nothing, so no applied-migration marker is needed (an opt-out survives).
        gitlab: {
          enabled: true,
          reviewRoot: defaultGitLabReviewRoot(),
          defaultPollSeconds: 120,
          connections: [],
        },
        gitea: {
          enabled: true,
          reviewRoot: path.join(strideDataDir(), "gitea-pr"),
          defaultPollSeconds: 120,
          connections: [],
        },
        jira: {
          enabled: true,
          defaultPollSeconds: JIRA_POLL_DEFAULT_SECONDS,
          connections: [],
          queries: [],
          commentAttribution: { ...DEFAULT_JIRA_COMMENT_ATTRIBUTION },
          agentAttachments: { ...DEFAULT_JIRA_AGENT_ATTACHMENT_LIMITS },
        },
        telegram: {
          enabled: true,
          defaultPollSeconds: 5,
          connections: [],
        },
        registry: { connections: [] },
        peers: defaultPeerSettings(),
        mobile: {
          enabled: false,
          devices: [],
          // The managed relay is off until the user turns it on. Nothing about a fresh install, an
          // upgrade, or enabling the mobile integration turns it on by itself.
          relay: { enabled: false, requireE2e: true },
        },
      },
      git: {
        ui: {
          showAllActions: false,
          updateStrategy: "rebase" as const,
        },
      },
      externalEditor: "",
      externalPathOpener: {
        mode: "system" as const,
        command: "",
      },
      terminalFontSizeLocal: 13,
      terminalFontSizeRemote: 13,
      agentUsage: { ...DEFAULT_AGENT_USAGE_SETTINGS },
      isolateNewWorkspaces: false,
      clipboardImagePasteEnabled: true,
      clipboardImagePasteDir: "",
      appliedMigrations: [] as string[],
    },
    // Tab templates surface in Settings → Tab Templates and in the "+" tab
    // quick-add dropdown. The `command` field has two runtime modes,
    // distinguished by tryDirectShellSpawn (electron/backend/direct-shell-spawn.ts):
    //  - shells in the allowlist (wsl / pwsh / powershell / cmd / bash / sh /
    //    zsh / fish, no top-level shell operators) are spawned as the direct
    //    PTY child. No typed injection happens; ConPTY → that shell, one layer.
    //  - everything else (claude, codex, npm run dev, docker compose up, …)
    //    spawns the OS default shell and types the command into it after a
    //    short delay — needed for PATH lookup, aliases, and shell features.
    // Keep this distinction in mind when adding templates: a "shell-like"
    // template means just the binary name + flags; a "command-in-a-shell"
    // template can use pipes, &&, env vars, etc.
    tabTemplates: [
      { id: "shell", title: "Shell", command: "", icon: "\u{1F4BB}" },
      { id: "powershell", title: "PowerShell", command: "powershell", icon: "\u{1F537}", platforms: ["win32"] },
      { id: "pwsh", title: "PowerShell 7", command: "pwsh", icon: "⚡", platforms: ["win32"] },
      { id: "git-bash", title: "Git Bash", command: "bash --login -i", icon: "\u{1F333}", platforms: ["win32"] },
      { id: "wsl", title: "WSL", command: "wsl", icon: "\u{1F427}", platforms: ["win32"] },
      { id: "bash", title: "Bash", command: "bash", icon: "\u{1F41A}", platforms: ["darwin", "linux"] },
      { id: "zsh", title: "Zsh", command: "zsh", icon: "\u{1F41A}", platforms: ["darwin", "linux"] },
      { id: "fish", title: "Fish", command: "fish", icon: "\u{1F420}", platforms: ["darwin", "linux"] },
      { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
      { id: "codex", title: "Codex", command: "codex", icon: "\u{1F9E0}" },
      { id: "gemini", title: "Gemini CLI", command: "gemini", icon: "\u2728" },
      { id: "copilot", title: "GitHub Copilot", command: "copilot", icon: "\u{1F419}" },
      { id: "opencode", title: "OpenCode", command: "opencode", icon: "\u{1F9EC}" },
      { id: "devserver", title: "Dev Server", command: "npm run dev", icon: "\u{1F680}" },
      { id: "tests", title: "Tests", command: "npm test", icon: "\u{1F9EA}" },
      { id: "docker", title: "Docker Compose", command: "docker compose up", icon: "\u{1F433}" },
      { id: "lazygit", title: "Lazygit", command: "lazygit", icon: "\u{1F500}" },
      { id: "browser", title: "Browser", command: "https://", icon: "\u{1F310}" },
      { id: "files", title: "Files", command: "__files__", icon: "\u{1F4C2}" },
    ],
    profiles: [
      {
        id: "default",
        name: "Default",
        color: "#ffa424",
        workspaceIds: [] as string[],
        sidebarWorkspaceViewMode: "tree" as const,
      },
    ],
    workspaces: [] as WorkspaceState[],
    scratchpads: [],
    sidebarNotes: [],
    windowSlots: [] as WindowSlot[],
    peerWindows: [],
    ssh: {
      hosts: [],
      keys: [],
      certificates: [],
      knownHosts: {},
      settings: {
        importedSshConfig: false,
      },
    },
  };

  return {
    ...state,
    activeProjectId: state.activeWorkspaceId,
    profiles: state.profiles.map((profile) => ({
      ...profile,
      projectIds: [...profile.workspaceIds],
    })),
    projects: state.workspaces,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeProfiles(rawProfiles: any, defaults: { profiles: Profile[] }): Profile[] {
  return Array.isArray(rawProfiles) && rawProfiles.length
    ? rawProfiles.map((profile: Record<string, unknown>) => {
        const base: Profile = {
          id: String(profile.id || `profile-${Date.now()}`),
          name: String(profile.name || "Unnamed"),
          color: String(profile.color || "#ffa424"),
          workspaceIds: Array.isArray(profile.workspaceIds)
            ? (profile.workspaceIds as string[])
            : Array.isArray(profile.projectIds)
              ? (profile.projectIds as string[])
              : [],
          // Sidebar workspace list layout — normalize to "tree" whenever
          // missing or not one of the two known values. Never a security
          // boundary, purely a per-profile UI preference (see Profile type).
          sidebarWorkspaceViewMode: profile.sidebarWorkspaceViewMode === "recent" ? "recent" : "tree",
        };
        // Preserve the distinction between "had no grid in saved state" (undefined)
        // and "explicitly null" so the later migration step can tell whether the
        // global workspaceGrid still needs to be moved into this profile.
        if (profile.workspaceGrid !== undefined) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          base.workspaceGrid = profile.workspaceGrid as any;
        }
        // Preserve last-active restore ids — validated against workspaces later in normalizeState.
        if (typeof profile.lastActiveWorkspaceId === "string" && profile.lastActiveWorkspaceId) {
          base.lastActiveWorkspaceId = profile.lastActiveWorkspaceId;
        }
        if (typeof profile.lastActiveSessionId === "string" && profile.lastActiveSessionId) {
          base.lastActiveSessionId = profile.lastActiveSessionId;
        }
        return base;
      })
    : defaults.profiles;
}

const DEFAULT_BOUNDS = { x: 100, y: 100, width: 1280, height: 800 };

/**
 * Deterministic id for the windowSlot created by migration when no slots
 * exist in persisted state (fresh install or pre-multi-window upgrade).
 *
 * Must be a constant, not a randomUUID(): normalizeState runs independently
 * in main.ts (bootstrap payload) and in the backend store, and main.ts also
 * spawns the boot BrowserWindow when the raw state has no slots. All three
 * must agree on the id, otherwise window 1's id never matches its slot —
 * breaking everything keyed by windowId↔slot (slot cleanup on close,
 * "Duplicate current window", per-window focus/attention bookkeeping).
 */
export const MIGRATION_WINDOW_SLOT_ID = "window-main";

function createMigrationWindowSlot(
  profiles: Profile[],
  activeProfileId: string,
  activeWorkspaceId: string,
  workspaces: WorkspaceState[],
): WindowSlot {
  const profile = profiles.find((p) => p.id === activeProfileId);
  return {
    id: MIGRATION_WINDOW_SLOT_ID,
    profileId: activeProfileId,
    activeWorkspaceId,
    activeSessionId: "",
    workspaceGrid: profile?.workspaceGrid
      ? normalizeWorkspaceGrid(profile.workspaceGrid, workspaces, activeProfileId)
      : null,
    bounds: { ...DEFAULT_BOUNDS },
    lastFocusedAt: Date.now(),
  };
}

/**
 * Normalise windowSlots (empty when there are none; normalizeState decides whether the migration slot is needed):
 * - Each slot is an independent viewer — duplicate profileIds are valid
 *   (multiple windows showing the same profile).
 * - Per-slot validation: profileId must exist; activeWorkspaceId must belong
 *   to the slot's profile (fallback otherwise); activeSessionId must belong
 *   to the active workspace (cleared otherwise); the per-window grid may only
 *   reference workspaces of the slot's profile.
 * - Migration: slots without their own workspaceGrid inherit an independent
 *   copy of the profile's legacy grid.
 * - Fill missing fields with defaults.
 */
function normalizeWindowSlots(
  rawSlots: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  profiles: Profile[],
  activeProfileId: string,
  workspaces: WorkspaceState[],
): WindowSlot[] {
  if (!Array.isArray(rawSlots) || rawSlots.length === 0) return [];

  const result: WindowSlot[] = [];
  for (const raw of rawSlots as Record<string, unknown>[]) {
    const profileId = String(raw.profileId || activeProfileId);
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) {
      console.warn("[default-state] windowSlot references unknown profile, dropping", { profileId });
      continue;
    }
    const profileWorkspaces = workspaces.filter((ws) => (ws.profileId || "default") === profileId);
    // activeWorkspaceId must belong to the slot's profile — otherwise fall back
    // to the profile's last-active workspace, then the first profile workspace.
    let slotActiveWorkspaceId = String(raw.activeWorkspaceId || "");
    if (
      !slotActiveWorkspaceId ||
      !profileWorkspaces.some((ws) => ws.id === slotActiveWorkspaceId && ws.kind !== "group")
    ) {
      slotActiveWorkspaceId =
        profile.lastActiveWorkspaceId &&
        profileWorkspaces.some((ws) => ws.id === profile.lastActiveWorkspaceId && ws.kind !== "group")
          ? profile.lastActiveWorkspaceId
          : profileWorkspaces.find((ws) => ws.kind !== "group")?.id || "";
    }
    // activeSessionId must belong to the active workspace — otherwise clear.
    let slotActiveSessionId = String(raw.activeSessionId || "");
    if (
      slotActiveSessionId &&
      (!slotActiveWorkspaceId || !slotActiveSessionId.startsWith(`${slotActiveWorkspaceId}:`))
    ) {
      slotActiveSessionId = "";
    }
    // Per-window grid: a slot that carries its own grid keeps it (re-normalized
    // against the slot's profile); a slot without one inherits an independent
    // copy of the profile's legacy grid so two windows never share layout state.
    const slotGrid =
      raw.workspaceGrid !== undefined
        ? normalizeWorkspaceGrid(raw.workspaceGrid, workspaces, profileId)
        : profile.workspaceGrid
          ? normalizeWorkspaceGrid(profile.workspaceGrid, workspaces, profileId)
          : null;
    result.push({
      id: String(raw.id || randomUUID()),
      profileId,
      activeWorkspaceId: slotActiveWorkspaceId,
      activeSessionId: slotActiveSessionId,
      workspaceGrid: slotGrid,
      bounds:
        raw.bounds && typeof raw.bounds === "object"
          ? {
              x: Number((raw.bounds as Record<string, unknown>).x) || DEFAULT_BOUNDS.x,
              y: Number((raw.bounds as Record<string, unknown>).y) || DEFAULT_BOUNDS.y,
              width: Number((raw.bounds as Record<string, unknown>).width) || DEFAULT_BOUNDS.width,
              height: Number((raw.bounds as Record<string, unknown>).height) || DEFAULT_BOUNDS.height,
            }
          : { ...DEFAULT_BOUNDS },
      displayId: typeof raw.displayId === "number" ? raw.displayId : undefined,
      isMaximized: Boolean(raw.isMaximized),
      lastFocusedAt: typeof raw.lastFocusedAt === "number" ? raw.lastFocusedAt : Date.now(),
    });
  }

  return result;
}

/** One-time additions to the tab picker for state files created before these templates shipped. */
function addMissingTabTemplates(tabTemplates: TabTemplate[]): void {
  // Ensure the "files" template exists for existing users.
  if (!tabTemplates.some((t) => t.id === "files" || t.command === "__files__")) {
    tabTemplates.push({ id: "files", title: "Files", command: "__files__", icon: "\u{1F4C2}" });
  }
  // Platform-conditional shell migrations. Insert right after the "shell"
  // template so the shells stay grouped in the Tab picker dropdown.
  const shellIdx = tabTemplates.findIndex((t) => t.id === "shell");
  const insertAfterShell = (tmpl: TabTemplate) => {
    if (shellIdx >= 0) tabTemplates.splice(shellIdx + 1, 0, tmpl);
    else tabTemplates.push(tmpl);
  };
  if (process.platform === "win32") {
    const ensureWinShell = (spec: TabTemplate, match: (t: TabTemplate) => boolean) => {
      if (!tabTemplates.some(match)) insertAfterShell(spec);
    };
    ensureWinShell(
      { id: "powershell", title: "PowerShell", command: "powershell", icon: "\u{1F537}", platforms: ["win32"] },
      (t) => t.id === "powershell" || t.command === "powershell",
    );
    ensureWinShell(
      { id: "pwsh", title: "PowerShell 7", command: "pwsh", icon: "⚡", platforms: ["win32"] },
      (t) => t.id === "pwsh" || t.command === "pwsh",
    );
    ensureWinShell(
      {
        id: "git-bash",
        title: "Git Bash",
        command: "bash --login -i",
        icon: "\u{1F333}",
        platforms: ["win32"],
      },
      (t) => t.id === "git-bash" || (typeof t.command === "string" && t.command.startsWith("bash")),
    );
    ensureWinShell(
      { id: "wsl", title: "WSL", command: "wsl", icon: "\u{1F427}", platforms: ["win32"] },
      (t) => t.id === "wsl" || t.command === "wsl" || (typeof t.command === "string" && t.command.startsWith("wsl ")),
    );
  } else {
    const ensurePosixShell = (spec: TabTemplate, match: (t: TabTemplate) => boolean) => {
      if (!tabTemplates.some(match)) insertAfterShell(spec);
    };
    ensurePosixShell(
      { id: "bash", title: "Bash", command: "bash", icon: "\u{1F41A}", platforms: ["darwin", "linux"] },
      (t) => t.id === "bash" || t.command === "bash",
    );
    ensurePosixShell(
      { id: "zsh", title: "Zsh", command: "zsh", icon: "\u{1F41A}", platforms: ["darwin", "linux"] },
      (t) => t.id === "zsh" || t.command === "zsh",
    );
    ensurePosixShell(
      { id: "fish", title: "Fish", command: "fish", icon: "\u{1F420}", platforms: ["darwin", "linux"] },
      (t) => t.id === "fish" || t.command === "fish",
    );
  }
  // Migration for existing users: ensure agent templates added after the initial
  // release exist for everyone. Each entry is inserted right after the first
  // anchor id found (searched in order), so it lands next to the most recently
  // added sibling agent when present, or after the last built-in agent
  // otherwise — keeping the agent group tidy in the Tab picker dropdown.
  const AGENT_TEMPLATE_MIGRATIONS: Array<{ tmpl: TabTemplate; anchors: string[] }> = [
    {
      tmpl: { id: "copilot", title: "GitHub Copilot", command: "copilot", icon: "\u{1F419}" },
      anchors: ["gemini", "codex", "claude"],
    },
    {
      tmpl: { id: "opencode", title: "OpenCode", command: "opencode", icon: "\u{1F9EC}" },
      anchors: ["copilot", "gemini", "codex", "claude"],
    },
  ];
  for (const { tmpl, anchors } of AGENT_TEMPLATE_MIGRATIONS) {
    if (tabTemplates.some((t) => t.id === tmpl.id || t.command === tmpl.command)) continue;
    const anchorIdx = (() => {
      for (const anchor of anchors) {
        const idx = tabTemplates.findIndex((t) => t.id === anchor);
        if (idx >= 0) return idx;
      }
      return -1;
    })();
    if (anchorIdx >= 0) tabTemplates.splice(anchorIdx + 1, 0, tmpl);
    else tabTemplates.push(tmpl);
  }
}

export function normalizeState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rawState: any = {},
  options: { seedRestoreIdsFromSlots?: boolean } = {},
): AppState & { activeProjectId: string; projects: WorkspaceState[] } {
  // The windowSlot → profile restore-id seed is a one-time load-time migration
  // for legacy state. It must NOT run on every normalize: after deleteWorkspace
  // clears a profile's lastActive ids, the re-normalize inside store.mutate would
  // otherwise re-seed them from the slot's still-present activeWorkspaceId. Live
  // mutate/replace paths pass false; disk-load paths use the default (true).
  const seedRestoreIdsFromSlots = options.seedRestoreIdsFromSlots ?? true;
  const defaults = createDefaultState();
  const rawWorkspaces = rawState.workspaces || rawState.projects || defaults.workspaces;
  const rawSettings = rawState.settings || {};
  // One-shot state migrations. A migration id lands here once its work is
  // done, and every subsequent normalizeState pass sees it and stands down.
  const rawAppliedMigrations = Array.isArray(rawSettings.appliedMigrations)
    ? rawSettings.appliedMigrations.filter((id: unknown) => typeof id === "string")
    : [];
  const templatesMigration = `tab-template-defaults-${process.platform}-v1`;
  const addDefaultTemplates = !rawAppliedMigrations.includes(templatesMigration);
  const rawTemplates = rawState.tabTemplates;
  const tabTemplates =
    Array.isArray(rawTemplates) && (rawTemplates.length || !addDefaultTemplates)
      ? rawTemplates.map((tmpl) => ({
          id: tmpl.id || `tmpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: repairVisibleText(tmpl.title || "Untitled"),
          command: tmpl.command ?? "",
          icon: repairVisibleText(tmpl.icon || "\u{1F4BB}"),
          ...(Array.isArray(tmpl.platforms) ? { platforms: tmpl.platforms.slice() } : {}),
        }))
      : defaults.tabTemplates;
  if (addDefaultTemplates) addMissingTabTemplates(tabTemplates);
  const profiles = normalizeProfiles(rawState.profiles, defaults);
  // Derive activeProfileId from the active workspace's profile. Used internally for
  // normalizeWindowSlots and activeWorkspaceId validation; not included in the returned state.
  const activeWsId = rawState.activeWorkspaceId || rawState.activeProjectId || "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawWsList = rawWorkspaces as any[];
  const activeWsProfileId = activeWsId ? rawWsList.find((w) => w.id === activeWsId)?.profileId || null : null;
  const activeProfileId =
    (activeWsProfileId && profiles.some((p) => p.id === activeWsProfileId) ? activeWsProfileId : null) ||
    profiles[0]?.id ||
    "default";

  const VALID_LOG_LEVELS = ["error", "warn", "info", "debug", "trace"];
  // Hoisted once instead of re-drilling `(rawState.settings || {})...` at each
  // use site below (previously repeated ~30 times across this block).
  const rawIntegrations = rawSettings.integrations || {};
  const rawAzureDevops = rawIntegrations.azureDevops || {};
  const rawGithub = rawIntegrations.github || {};
  const rawGitlab = rawIntegrations.gitlab || {};
  const rawGitea = rawIntegrations.gitea || {};
  const rawTelegram = rawIntegrations.telegram || {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw JSON from disk has unknown Jira shape
  const { pollingState: rawJiraPollingState, ...rawJira } = (rawIntegrations.jira || {}) as Record<string, any>;
  const rawMobile = rawIntegrations.mobile || {};
  const rawRemoteAccess = rawSettings.remoteAccess || {};
  const remoteSessionAbsoluteTtlMinutes = normalizeTtlMinutes(
    rawRemoteAccess.sessionAbsoluteTtlMinutes,
    60,
    129600,
    defaults.settings.remoteAccess.sessionAbsoluteTtlMinutes,
  );
  const remoteSessionIdleTtlMinutes = Math.min(
    normalizeTtlMinutes(
      rawRemoteAccess.sessionIdleTtlMinutes,
      15,
      43200,
      defaults.settings.remoteAccess.sessionIdleTtlMinutes,
    ),
    remoteSessionAbsoluteTtlMinutes,
  );
  const rawTaskDefaults = rawSettings.taskDefaults || {};
  const rawGit = rawSettings.git || {};
  const rawExternalPathOpener = rawSettings.externalPathOpener || {};
  const rawLogLevel = rawSettings.logLevel;
  const rawNotifications = rawSettings.notifications || {};
  const rawExternalEditor = rawSettings.externalEditor;

  const sshStoragePolicyMigration = "ssh-secure-storage-v1";
  const needsSshStoragePolicyMigration = !rawAppliedMigrations.includes(sshStoragePolicyMigration);
  const forwardKindsMigrationPending = !rawAppliedMigrations.includes(TELEGRAM_QUESTION_FORWARD_MIGRATION);
  const appliedMigrations = [
    ...rawAppliedMigrations,
    ...(addDefaultTemplates ? [templatesMigration] : []),
    ...(forwardKindsMigrationPending ? [TELEGRAM_QUESTION_FORWARD_MIGRATION] : []),
    ...(needsSshStoragePolicyMigration ? [sshStoragePolicyMigration] : []),
  ];

  /**
   * Telegram `forwardKinds` migration for the split of `waiting` into
   * `waiting` (idle_prompt) and `question` (permission prompt / elicitation /
   * agent needs input).
   *
   * A user who explicitly listed `waiting` used to receive permission prompts
   * through it; after the split those arrive as `question` and their filter
   * would silently stop delivering the most important alert they had. So any
   * non-empty filter mentioning `waiting` gains `question` as well. An empty
   * filter already means "everything" and is left alone, as is a filter that
   * never asked for `waiting`.
   *
   * Runs EXACTLY ONCE, gated on the `appliedMigrations` marker. `normalizeState`
   * is re-run after every mutation, so an ungated version would re-add
   * `question` the instant the user removed it — leaving them permanently
   * unable to choose `waiting` on its own. Being idempotent is not the same
   * property as being one-shot, and only the second one is a migration.
   */
  function migrateForwardKinds(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const kinds = [...raw];
    if (forwardKindsMigrationPending && kinds.length > 0 && kinds.includes("waiting") && !kinds.includes("question")) {
      kinds.push("question");
    }
    return kinds;
  }

  // Shared by the three provider connection lists below — each raw connection
  // list normalizes identically (map with a per-provider field-mapper, default
  // to []), only the mapper itself differs per provider.
  function normalizeConnections<T>(
    raw: { connections?: unknown },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state, no schema yet
    mapFn: (connection: any, index: number) => T,
  ): T[] {
    return Array.isArray(raw.connections) ? raw.connections.map(mapFn) : [];
  }

  /**
   * A persisted GitLab connection, rebuilt field by field. Nothing is spread from the raw record, so a
   * stray `pat`, a string `token` or any unknown key never reaches the state file; `token` survives only
   * as the scope metadata object (never a secret), and `tokenRef` is always re-derived from the id.
   * `hostUrl` is validated, `apiBaseUrl` is recomputed from it and a stored value is never trusted.
   * A host URL that does not validate leaves the connection disabled with no host, never silently on
   * gitlab.com, where its token would otherwise be sent; that result is stable across normalization rounds.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state, no schema yet
  function normalizeGitLabConnection(connection: any, index: number): GitLabConnection {
    const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
    const id = text(connection?.id) || `gl-${index + 1}`;
    // Only an absent host means gitlab.com. A host that is present but empty or invalid stays empty: it is what a
    // previous round left for an invalid value, and defaulting it now would turn it into gitlab.com on the next
    // load (disabled, but one re-enable away from sending its token there).
    const host = parseGitLabHostUrl(connection?.hostUrl == null ? GITLAB_DEFAULT_HOST_URL : connection.hostUrl);
    const filters = Array.isArray(connection?.projectFilters)
      ? [...new Set<string>(connection.projectFilters.map(text).filter(Boolean))]
      : [];
    const server =
      connection?.server && typeof connection.server === "object" && typeof connection.server.version === "string"
        ? {
            version: connection.server.version,
            ...(typeof connection.server.revision === "string" ? { revision: connection.server.revision } : {}),
            ...(typeof connection.server.enterprise === "boolean" ? { enterprise: connection.server.enterprise } : {}),
            ...(typeof connection.server.plan === "string" ? { plan: connection.server.plan } : {}),
            checkedAt: text(connection.server.checkedAt),
          }
        : undefined;
    const tokenMeta =
      connection?.token && typeof connection.token === "object" && Array.isArray(connection.token.scopes)
        ? {
            scopes: connection.token.scopes.filter((scope: unknown): scope is string => typeof scope === "string"),
            expiresAt: typeof connection.token.expiresAt === "string" ? connection.token.expiresAt : null,
            granular: connection.token.granular === true,
            checkedAt: text(connection.token.checkedAt),
          }
        : undefined;
    const capabilities = connection?.capabilities;
    const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
      allowed.includes(value as T) ? (value as T) : null;
    const validCapabilities =
      capabilities &&
      typeof capabilities === "object" &&
      oneOf(capabilities.requestChanges, ["yes", "no", "unknown"]) &&
      oneOf(capabilities.autoMergeParam, ["auto_merge", "merge_when_pipeline_succeeds"]) &&
      oneOf(capabilities.cancelAutoMerge, ["cancel_auto_merge", "legacy"]) &&
      oneOf(capabilities.approvalState, ["yes", "no", "unknown"])
        ? {
            requestChanges: capabilities.requestChanges,
            autoMergeParam: capabilities.autoMergeParam,
            cancelAutoMerge: capabilities.cancelAutoMerge,
            approvalState: capabilities.approvalState,
          }
        : undefined;
    return {
      id,
      label: text(connection?.label) || id || `GitLab ${index + 1}`,
      enabled: connection?.enabled !== false && host !== null,
      profileId: text(connection?.profileId),
      hostUrl: host?.hostUrl ?? "",
      apiBaseUrl: host?.apiBaseUrl ?? "",
      // The secret ref is derived from the id; a stored (or remotely written) value is never followed.
      tokenRef: text(connection?.tokenRef) ? connectionSecretRef(id) : "",
      ...(text(connection?.sshHost) ? { sshHost: text(connection.sshHost) } : {}),
      ...(text(connection?.currentUserId) ? { currentUserId: text(connection.currentUserId) } : {}),
      currentUserLogin: text(connection?.currentUserLogin),
      ...(text(connection?.currentUserName) ? { currentUserName: text(connection.currentUserName) } : {}),
      ...(connection?.isBot === true ? { isBot: true } : {}),
      projectFilters: filters,
      pollSeconds: Number(connection?.pollSeconds) || defaults.settings.integrations.gitlab.defaultPollSeconds,
      reviewRoot: text(connection?.reviewRoot) || defaults.settings.integrations.gitlab.reviewRoot,
      ...(server ? { server } : {}),
      ...(tokenMeta ? { token: tokenMeta } : {}),
      ...(validCapabilities ? { capabilities: validCapabilities } : {}),
    };
  }

  /** The closed platform set a persisted device record may hold — see Platform. */
  const KNOWN_PLATFORMS = new Set<string>(["android", "ios"]);

  /** The closed capability set a persisted device record may hold — see MobileCapability. */
  const KNOWN_CAPABILITIES = new Set<string>([
    "notifications",
    "status.read",
    "task.control",
    "task.destructive",
    "review.start",
    "remote.request",
    "remote.webSession",
  ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state, no schema yet
  function normalizeMobileDevice(device: any): MobileDeviceRecord {
    const rawFilter = device?.notificationFilter || {};
    const validPriority =
      rawFilter.minPriority === "high" || rawFilter.minPriority === "normal" ? rawFilter.minPriority : "low";
    return {
      deviceId: String(device?.deviceId || ""),
      uid: String(device?.uid || ""),
      pairId: String(device?.pairId || ""),
      // Backfill for state persisted before review 3's pairing state machine. The empty strings are
      // honest: this desktop genuinely does not know which invitation an old record came from, and it
      // cannot recompute a grant commitment for grants it no longer has the invitation for. What
      // matters is `state`, and the backfill is deliberately PERMISSIVE — an already-paired device
      // stays `active` — because it was adopted and verified under the previous rules, and forcing
      // every existing pairing through a fresh QR flow on upgrade would be a worse answer than
      // accepting a record the user themselves paired. Every NEW record goes through the full
      // claim -> keyProven -> active sequence.
      pairingId: String(device?.pairingId || ""),
      grantCommitment: String(device?.grantCommitment || ""),
      keyProof: String(device?.keyProof || ""),
      state: normalizeMobileDeviceState(device),
      // Either platform the type allows is kept verbatim. The previous `=== "ios" ? "ios" : "android"`
      // made Android the silent default for anything else — and since every path that stores a
      // platform validates it against PlatformSchema first, "anything else" is only hand-edited or
      // truncated state. The fallback still has to name one of the two, but it is now the unreachable
      // arm rather than the rule.
      platform: KNOWN_PLATFORMS.has(device?.platform) ? device.platform : "android",
      label: String(device?.label || ""),
      fingerprint: String(device?.fingerprint || ""),
      publicKey: String(device?.publicKey || ""),
      // Backfilled to 1 for state persisted before key versions existed. That is the generation
      // every already-paired device is on, so nothing is invalidated by the migration; a later
      // rotation increments it and the desktop's session-key cache follows.
      sessionKeyVersion:
        Number.isInteger(device?.sessionKeyVersion) && device.sessionKeyVersion >= 1 ? device.sessionKeyVersion : 1,
      // Unknown capability strings are DROPPED rather than carried through as-is. Persisted state
      // from before review 2 holds the old per-command-type labels ("task.pause") and the old
      // coarse ones ("remote.request"), and the former never authorized anything — they were
      // compared against a `requiredCapability` the mobile wrote, which no longer exists. Keeping a
      // string that matches nothing in COMMAND_POLICY would only look like a grant; dropping it
      // means the device is visibly missing capabilities in Settings and the user re-grants what
      // they meant, which is the direction to be wrong in.
      capabilities: Array.isArray(device?.capabilities)
        ? device.capabilities.map(String).filter((c: string): c is MobileCapability => KNOWN_CAPABILITIES.has(c))
        : [],
      profileAllowlist: Array.isArray(device?.profileAllowlist) ? device.profileAllowlist.map(String) : [],
      createdAt: Number(device?.createdAt) || 0,
      lastSeenAt: Number(device?.lastSeenAt) || 0,
      revoked: device?.revoked === true,
      revokedAt: typeof device?.revokedAt === "number" ? device.revokedAt : null,
      remoteUiPaused: device?.remoteUiPaused === true,
      notificationFilter: {
        minPriority: validPriority,
        mutedKinds: Array.isArray(rawFilter.mutedKinds) ? rawFilter.mutedKinds.map(String) : [],
      },
      notificationFeatures: Array.isArray(device?.notificationFeatures)
        ? device.notificationFeatures.includes("review-comment-target-v1")
          ? ["review-comment-target-v1"]
          : []
        : [],
      verifiedAt: typeof device?.verifiedAt === "number" ? device.verifiedAt : null,
      // `activatedAt` is when a human approved this device. For a record that predates the state
      // machine, the honest answer is "we do not know" — so it carries the verification timestamp when
      // there is one, and null otherwise. Nothing reads it for authorization (`state` does); it is what
      // Settings shows next to a device, so an approximate-but-truthful value beats a fabricated one.
      activatedAt:
        typeof device?.activatedAt === "number"
          ? device.activatedAt
          : typeof device?.verifiedAt === "number"
            ? device.verifiedAt
            : null,
      pendingCloudRevoke: normalizeMobilePendingCloudRevoke(device?.pendingCloudRevoke),
      // Copied through or it is dropped: this function rebuilds the record on every normalize, and a
      // latch that normalize erased would never hold. Absent stays absent.
      ...(typeof device?.relayE2eSeenAt === "number" ? { relayE2eSeenAt: device.relayE2eSeenAt } : {}),
    };
  }

  /**
   * Backfills/validates the outbox entry for a cloud revocation this desktop still owes.
   *
   * Dropped here silently used to mean dropped forever: `normalizeState()` runs after every
   * `store.mutate()` (including the one `markCloudRevokePending` just wrote), and rebuilding a device
   * record without copying this field made `MobileManager.flushCloudRevoke` read back `pending:
   * undefined` on the very same tick it was set — so the desktop's own revocation never reached the
   * Cloud Function and a revoked device kept getting fresh relay grants.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state, no schema yet
  function normalizeMobilePendingCloudRevoke(raw: any): MobileDeviceRecord["pendingCloudRevoke"] {
    if (!raw || typeof raw !== "object") return undefined;
    if (raw.kind !== "revoke" && raw.kind !== "reject") return undefined;
    if (typeof raw.requestedAt !== "number") return undefined;
    return {
      kind: raw.kind,
      ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
      requestedAt: raw.requestedAt,
      attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
      ...(typeof raw.lastAttemptAt === "number" ? { lastAttemptAt: raw.lastAttemptAt } : {}),
      ...(typeof raw.lastErrorCode === "string" ? { lastErrorCode: raw.lastErrorCode } : {}),
    };
  }

  /**
   * The persisted device's pairing state, or a backfill for state written before review 3.
   *
   * The backfill maps the old two-value world (`verifiedAt` set or not) onto the new five: a verified
   * device becomes `active`, a revoked one `revoked`, and an unverified one `claimed` — which is the
   * conservative reading, since it never completed the old round trip either and so was already
   * receiving nothing.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state
  function normalizeMobileDeviceState(device: any): MobileDeviceState {
    const raw = device?.state;
    if (raw === "claimed" || raw === "keyProven" || raw === "userApproved" || raw === "active" || raw === "revoked") {
      // A record whose `state` and `revoked` disagree is read in the safe direction.
      return device?.revoked === true ? "revoked" : raw;
    }
    if (device?.revoked === true) return "revoked";
    return typeof device?.verifiedAt === "number" ? "active" : "claimed";
  }

  const normalizedSettings = {
    ...defaults.settings,
    ...rawSettings,
    automations: { paused: rawSettings.automations?.paused === true },
    logLevel: VALID_LOG_LEVELS.includes(rawLogLevel) ? rawLogLevel : defaults.settings.logLevel,
    externalEditor: typeof rawExternalEditor === "string" ? rawExternalEditor : defaults.settings.externalEditor,
    notifications: {
      programStatus:
        typeof rawNotifications.programStatus === "boolean"
          ? rawNotifications.programStatus
          : defaults.settings.notifications.programStatus,
      agentTopic:
        typeof rawNotifications.agentTopic === "boolean"
          ? rawNotifications.agentTopic
          : defaults.settings.notifications.agentTopic,
      notifyOnActivity: rawNotifications.notifyOnActivity === true,
      promptQuietMs:
        Number(rawNotifications.promptQuietMs) > 0
          ? Number(rawNotifications.promptQuietMs)
          : defaults.settings.notifications.promptQuietMs,
      agentQuietMs:
        Number(rawNotifications.agentQuietMs) > 0
          ? Number(rawNotifications.agentQuietMs)
          : defaults.settings.notifications.agentQuietMs,
      agentQuietFastMs:
        Number(rawNotifications.agentQuietFastMs) > 0
          ? Number(rawNotifications.agentQuietFastMs)
          : defaults.settings.notifications.agentQuietFastMs,
      alertCooldownMs:
        Number(rawNotifications.alertCooldownMs) >= 0
          ? Number(rawNotifications.alertCooldownMs)
          : defaults.settings.notifications.alertCooldownMs,
      userInteractionGraceMs:
        Number(rawNotifications.userInteractionGraceMs) >= 0
          ? Number(rawNotifications.userInteractionGraceMs)
          : defaults.settings.notifications.userInteractionGraceMs,
      shellIntegration:
        typeof rawNotifications.shellIntegration === "boolean"
          ? rawNotifications.shellIntegration
          : defaults.settings.notifications.shellIntegration,
      agentHook:
        typeof rawNotifications.agentHook === "boolean"
          ? rawNotifications.agentHook
          : defaults.settings.notifications.agentHook,
      debug:
        typeof rawNotifications.debug === "boolean" ? rawNotifications.debug : defaults.settings.notifications.debug,
      agentsOnly:
        typeof rawNotifications.agentsOnly === "boolean"
          ? rawNotifications.agentsOnly
          : defaults.settings.notifications.agentsOnly,
      subagentCompletion:
        typeof rawNotifications.subagentCompletion === "boolean"
          ? rawNotifications.subagentCompletion
          : defaults.settings.notifications.subagentCompletion,
      autoApprovePermissions:
        typeof rawNotifications.autoApprovePermissions === "boolean"
          ? rawNotifications.autoApprovePermissions
          : defaults.settings.notifications.autoApprovePermissions,
    },
    remoteAccess: {
      ...defaults.settings.remoteAccess,
      ...rawRemoteAccess,
      paused: rawRemoteAccess.paused === true,
      sessionIdleTtlMinutes: remoteSessionIdleTtlMinutes,
      sessionAbsoluteTtlMinutes: remoteSessionAbsoluteTtlMinutes,
      host: rawRemoteAccess.host || defaults.settings.remoteAccess.host,
      // A plain default backfill, not a migration: a missing key gets `true` (today's behaviour), a
      // stored `false` is never overwritten.
      networkAccess:
        typeof rawRemoteAccess.networkAccess === "boolean"
          ? rawRemoteAccess.networkAccess
          : defaults.settings.remoteAccess.networkAccess,
      // A persisted string is kept as-is, including "": the state file carries a blank token once
      // the secret lives in the credential store, and inventing a random one here on every load
      // would make "stored elsewhere" indistinguishable from "legacy value" for the runtime.
      // Only a missing / non-string value gets the generated default.
      token: typeof rawRemoteAccess.token === "string" ? rawRemoteAccess.token : defaults.settings.remoteAccess.token,
    },
    integrations: {
      ...defaults.settings.integrations,
      ...rawIntegrations,
      azureDevops: {
        ...defaults.settings.integrations.azureDevops,
        ...rawAzureDevops,
        connections: normalizeConnections(rawAzureDevops, (connection, index) => ({
          id: connection.id || `ado-${index + 1}`,
          label: connection.label || connection.id || `Azure ${index + 1}`,
          orgUrl: connection.orgUrl || "",
          login: connection.login || "",
          tokenRef: connection.tokenRef || "",
          enabled: connection.enabled !== false,
          profileId: connection.profileId || "",
          projectFilters: Array.isArray(connection.projectFilters) ? [...connection.projectFilters] : [],
          repositoryFilters: Array.isArray(connection.repositoryFilters) ? [...connection.repositoryFilters] : [],
          pollSeconds: Number(connection.pollSeconds) || defaults.settings.integrations.azureDevops.defaultPollSeconds,
          reviewRoot: connection.reviewRoot || defaults.settings.integrations.azureDevops.reviewRoot,
        })),
      },
      github: {
        ...defaults.settings.integrations.github,
        ...rawGithub,
        connections: normalizeConnections(rawGithub, (connection, index) => ({
          id: connection.id || `gh-${index + 1}`,
          label: connection.label || connection.id || `GitHub ${index + 1}`,
          hostUrl: connection.hostUrl || "https://github.com",
          apiBaseUrl: connection.apiBaseUrl || "",
          currentUserLogin: connection.currentUserLogin || "",
          tokenRef: connection.tokenRef || "",
          enabled: connection.enabled !== false,
          profileId: connection.profileId || "",
          ownerFilters: Array.isArray(connection.ownerFilters) ? [...connection.ownerFilters] : [],
          repositoryFilters: Array.isArray(connection.repositoryFilters) ? [...connection.repositoryFilters] : [],
          pollSeconds: Number(connection.pollSeconds) || defaults.settings.integrations.github.defaultPollSeconds,
          ...(Array.isArray(connection.projects) && { projects: connection.projects }),
          reviewRoot: connection.reviewRoot || defaults.settings.integrations.github.reviewRoot,
        })),
      },
      gitlab: {
        ...defaults.settings.integrations.gitlab,
        ...rawGitlab,
        connections: normalizeConnections(rawGitlab, (connection, index) =>
          normalizeGitLabConnection(connection, index),
        ),
      },
      gitea: {
        enabled: rawGitea.enabled !== false,
        reviewRoot:
          (typeof rawGitea.reviewRoot === "string" && rawGitea.reviewRoot.trim()) ||
          defaults.settings.integrations.gitea.reviewRoot,
        defaultPollSeconds: Math.max(30, Number(rawGitea.defaultPollSeconds) || 120),
        connections: normalizeConnections(rawGitea, (connection, index) => {
          const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
          const id = text(connection.id) || `gitea-${index + 1}`;
          return {
            id,
            label: text(connection.label) || id,
            enabled: connection.enabled !== false,
            profileId: text(connection.profileId) || "default",
            hostUrl: parseGiteaHost(connection.hostUrl)?.hostUrl ?? "",
            tokenRef: connectionSecretRef(id),
            currentUserId: text(connection.currentUserId),
            currentUserLogin: text(connection.currentUserLogin),
            currentUserName: text(connection.currentUserName),
            version: text(connection.version),
            repositoryFilters: normalizeGiteaRepositoryFilters(connection.repositoryFilters),
            pollSeconds: Math.max(30, Number(connection.pollSeconds) || 120),
            reviewRoot: text(connection.reviewRoot),
          };
        }),
      },
      jira: {
        ...defaults.settings.integrations.jira,
        ...rawJira,
        commentAttribution: normalizeJiraCommentAttribution(rawJira.commentAttribution),
        agentAttachments: normalizeJiraAgentAttachmentLimits(rawJira.agentAttachments),
        ...(!rawAppliedMigrations.includes(JIRA_POLLING_STATE_FILE_MIGRATION) &&
        sanitizeJiraPollingState(rawJiraPollingState)
          ? { pollingState: sanitizeJiraPollingState(rawJiraPollingState) }
          : {}),
        repoBindings: Array.isArray(rawJira.repoBindings)
          ? rawJira.repoBindings
              .filter((item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
              .filter(
                (item: Record<string, unknown>) =>
                  typeof item.profileId === "string" &&
                  typeof item.jiraConnectionId === "string" &&
                  typeof item.projectKey === "string" &&
                  providerFromWorkspaceKind(item.provider) !== null &&
                  typeof item.connectionId === "string" &&
                  typeof item.repoId === "string" &&
                  typeof item.repoName === "string" &&
                  typeof item.remoteUrl === "string" &&
                  typeof item.baseBranch === "string",
              )
              .slice(-500)
          : [],
        queries: Array.isArray(rawJira.queries)
          ? rawJira.queries
              .filter(
                (query: unknown): query is Record<string, unknown> =>
                  Boolean(query) &&
                  typeof query === "object" &&
                  typeof (query as Record<string, unknown>).id === "string" &&
                  typeof (query as Record<string, unknown>).connectionId === "string" &&
                  typeof (query as Record<string, unknown>).profileId === "string" &&
                  typeof (query as Record<string, unknown>).name === "string" &&
                  typeof (query as Record<string, unknown>).jql === "string",
              )
              .slice(0, 200)
              .map((query: Record<string, unknown>) => ({
                ...query,
                notificationsEnabled: query.notificationsEnabled === true,
              }))
          : [],
        connections: normalizeConnections(
          {
            connections: Array.isArray(rawJira.connections)
              ? rawJira.connections.filter(
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw persisted state, no schema yet
                  (connection: any) => !connection?.auth || JIRA_AUTH_KINDS.has(connection.auth.kind),
                )
              : [],
          },
          (connection, index) => ({
            id: connection.id || `jira-${index + 1}`,
            profileId: connection.profileId || "default",
            issueKeyPrefixes: Array.isArray(connection.issueKeyPrefixes)
              ? [
                  ...new Set(
                    connection.issueKeyPrefixes
                      .filter((item: unknown): item is string => typeof item === "string")
                      .map((item: string) => item.trim().toUpperCase())
                      .filter((item: string) => /^[A-Z][A-Z0-9_]{0,19}$/.test(item)),
                  ),
                ].slice(0, 50)
              : [],
            defaultJql: typeof connection.defaultJql === "string" ? connection.defaultJql.slice(0, 2000) : "",
            projectKeys: Array.isArray(connection.projectKeys)
              ? [
                  ...new Set(
                    connection.projectKeys
                      .filter((item: unknown): item is string => typeof item === "string")
                      .map((item: string) => item.trim().toUpperCase())
                      .filter((item: string) => /^[A-Z][A-Z0-9_]{0,19}$/.test(item)),
                  ),
                ].slice(0, 100)
              : [],
            pollSeconds: clampJiraPollSeconds(connection.pollSeconds),
            label: String(connection.label || connection.id || `Jira ${index + 1}`).slice(0, 80),
            enabled: connection.enabled !== false,
            deployment: connection.deployment === "cloud" ? "cloud" : "data-center",
            webUrl: connection.webUrl || "",
            apiBaseUrl: connection.apiBaseUrl || "",
            ...(typeof connection.subscriptionHeaderName === "string"
              ? { subscriptionHeaderName: connection.subscriptionHeaderName }
              : {}),
            ...(typeof connection.clientCertificatePath === "string"
              ? { clientCertificatePath: connection.clientCertificatePath }
              : {}),
            ...(connection.cloudId ? { cloudId: connection.cloudId } : {}),
            auth:
              connection.auth && typeof connection.auth === "object"
                ? {
                    kind: connection.auth.kind,
                    ...(typeof connection.auth.secretRef === "string" ? { secretRef: connection.auth.secretRef } : {}),
                    ...(typeof connection.auth.passphraseRef === "string"
                      ? { passphraseRef: connection.auth.passphraseRef }
                      : {}),
                    ...(typeof connection.auth.email === "string" ? { email: connection.auth.email } : {}),
                  }
                : { kind: "dc-pat", secretRef: "" },
            accountPurpose: connection.accountPurpose === "technical" ? "technical" : "personal",
            ...(connection.verifiedIdentity ? { verifiedIdentity: connection.verifiedIdentity } : {}),
            ...(connection.ownIdentity ? { ownIdentity: connection.ownIdentity } : {}),
            ...(connection.status === "connected" ||
            connection.status === "needs-login" ||
            connection.status === "unavailable"
              ? { status: connection.status }
              : {}),
            ...(connection.health &&
            typeof connection.health === "object" &&
            JIRA_CONNECTION_HEALTH_STATES.includes(connection.health.state) &&
            typeof connection.health.checkedAt === "string"
              ? {
                  health: {
                    state: connection.health.state,
                    checkedAt: connection.health.checkedAt.slice(0, 64),
                    ...(Number.isInteger(connection.health.retryAfterMs) &&
                    connection.health.retryAfterMs >= 0 &&
                    connection.health.retryAfterMs <= 300_000
                      ? { retryAfterMs: connection.health.retryAfterMs }
                      : {}),
                  },
                }
              : {}),
          }),
        ),
      },
      telegram: {
        ...defaults.settings.integrations.telegram,
        ...rawTelegram,
        connections: normalizeConnections(rawTelegram, (connection, index) => ({
          id: connection.id || `tg-${index + 1}`,
          label: connection.label || connection.id || `Telegram ${index + 1}`,
          botTokenRef: connection.botTokenRef || "",
          chatId: connection.chatId || "",
          enabled: connection.enabled !== false,
          notificationsEnabled: connection.notificationsEnabled !== false,
          pollSeconds: Number(connection.pollSeconds) || defaults.settings.integrations.telegram.defaultPollSeconds,
          profileId: typeof connection.profileId === "string" ? connection.profileId : "",
          forwardKinds: migrateForwardKinds(connection.forwardKinds),
        })),
      },
      registry: {
        connections: normalizeRegistryConnections(rawIntegrations.registry?.connections),
      },
      peers: normalizePeerSettings(rawIntegrations.peers),
      mobile: {
        ...defaults.settings.integrations.mobile,
        ...rawMobile,
        enabled:
          typeof rawMobile.enabled === "boolean" ? rawMobile.enabled : defaults.settings.integrations.mobile.enabled,
        devices: Array.isArray(rawMobile.devices) ? rawMobile.devices.map(normalizeMobileDevice) : [],
        // Every persisted state that predates the relay backfills to off: an upgrade must not
        // silently acquire a new outbound connection.
        relay: {
          enabled: typeof rawMobile.relay?.enabled === "boolean" ? rawMobile.relay.enabled : false,
          // Backfills to TRUE, the opposite direction from `enabled`, and deliberately: an install that
          // predates this field gets the guarantee, not the downgrade. A missing value is not a choice
          // anyone made, and the relay was always meant to be end-to-end encrypted — the only sessions
          // this refuses are ones from a phone app that does not offer it. The user can untick it, and
          // an explicit false survives every later normalize because only a NON-boolean is replaced.
          requireE2e: typeof rawMobile.relay?.requireE2e === "boolean" ? rawMobile.relay.requireE2e : true,
        },
      },
    },
    taskDefaults: {
      ...defaults.settings.taskDefaults,
      ...rawTaskDefaults,
      workerProvider: {
        ...defaults.settings.taskDefaults.workerProvider,
        ...(rawTaskDefaults.workerProvider || {}),
      },
      judgeProvider: {
        ...defaults.settings.taskDefaults.judgeProvider,
        ...(rawTaskDefaults.judgeProvider || {}),
      },
    },
    git: {
      ui: {
        showAllActions:
          typeof rawGit.ui?.showAllActions === "boolean"
            ? rawGit.ui.showAllActions
            : defaults.settings.git.ui.showAllActions,
        // Backfilled to "rebase" for state that predates the setting — the
        // value the split button already defaulted to, so an existing install
        // sees no change in what the button offers.
        updateStrategy:
          rawGit.ui?.updateStrategy === "merge" || rawGit.ui?.updateStrategy === "rebase"
            ? rawGit.ui.updateStrategy
            : defaults.settings.git.ui.updateStrategy,
      },
    },
    externalPathOpener: {
      mode:
        rawExternalPathOpener.mode === "command" || rawExternalPathOpener.mode === "internal"
          ? rawExternalPathOpener.mode
          : defaults.settings.externalPathOpener.mode,
      command:
        typeof rawExternalPathOpener.command === "string"
          ? rawExternalPathOpener.command
          : defaults.settings.externalPathOpener.command,
    },
    terminalFontSizeLocal: (() => {
      const raw = rawSettings.terminalFontSizeLocal;
      return typeof raw === "number" && isFinite(raw) ? Math.min(32, Math.max(8, Math.round(raw))) : 13;
    })(),
    terminalFontSizeRemote: (() => {
      const raw = rawSettings.terminalFontSizeRemote;
      return typeof raw === "number" && isFinite(raw) ? Math.min(32, Math.max(8, Math.round(raw))) : 13;
    })(),
    agentUsage: (() => {
      const raw = rawSettings.agentUsage ?? {};
      const fallback = DEFAULT_AGENT_USAGE_SETTINGS;
      return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
        intervalMinutes: (USAGE_INTERVAL_OPTIONS as readonly unknown[]).includes(raw.intervalMinutes)
          ? (raw.intervalMinutes as number)
          : fallback.intervalMinutes,
        recordHistory: typeof raw.recordHistory === "boolean" ? raw.recordHistory : fallback.recordHistory,
        limitWarnings: typeof raw.limitWarnings === "boolean" ? raw.limitWarnings : fallback.limitWarnings,
        warnAtPercent: (USAGE_WARN_PERCENT_OPTIONS as readonly unknown[]).includes(raw.warnAtPercent)
          ? (raw.warnAtPercent as number)
          : fallback.warnAtPercent,
        autoSnapshot: typeof raw.autoSnapshot === "boolean" ? raw.autoSnapshot : fallback.autoSnapshot,
      };
    })(),
    isolateNewWorkspaces: rawSettings.isolateNewWorkspaces === true,
    clipboardImagePasteEnabled: (() => {
      const raw = rawSettings.clipboardImagePasteEnabled;
      return typeof raw === "boolean" ? raw : true;
    })(),
    clipboardImagePasteDir: (() => {
      const raw = rawSettings.clipboardImagePasteDir;
      return typeof raw === "string" ? raw : "";
    })(),
    ssh: {
      defaultLaunchVia: (["ssh2", "system-ssh", "wsl"].includes(rawSettings.ssh?.defaultLaunchVia)
        ? rawSettings.ssh.defaultLaunchVia
        : defaults.settings.ssh.defaultLaunchVia) as "ssh2" | "system-ssh" | "wsl",
      systemSshPath:
        typeof rawSettings.ssh?.systemSshPath === "string"
          ? rawSettings.ssh.systemSshPath
          : defaults.settings.ssh.systemSshPath,
      wslDefaultDistro:
        typeof rawSettings.ssh?.wslDefaultDistro === "string"
          ? rawSettings.ssh.wslDefaultDistro
          : defaults.settings.ssh.wslDefaultDistro,
      wslSshExec:
        typeof rawSettings.ssh?.wslSshExec === "string" ? rawSettings.ssh.wslSshExec : defaults.settings.ssh.wslSshExec,
      agentPath:
        typeof rawSettings.ssh?.agentPath === "string" ? rawSettings.ssh.agentPath : defaults.settings.ssh.agentPath,
      defaultAgentMode: ["auto", "socket", "pageant", "pipe", "off"].includes(
        rawSettings.ssh?.defaultAgentMode || rawState.ssh?.settings?.defaultAgentMode,
      )
        ? rawSettings.ssh?.defaultAgentMode || rawState.ssh?.settings?.defaultAgentMode
        : defaults.settings.ssh.defaultAgentMode,
      requireEncryptedStorage:
        rawSettings.ssh?.requireEncryptedStorage === false && needsSshStoragePolicyMigration
          ? true
          : typeof rawSettings.ssh?.requireEncryptedStorage === "boolean"
            ? rawSettings.ssh.requireEncryptedStorage
            : defaults.settings.ssh.requireEncryptedStorage,
      storagePolicyMigrationNotice:
        rawSettings.ssh?.storagePolicyMigrationNotice === true ||
        (rawSettings.ssh?.requireEncryptedStorage === false && needsSshStoragePolicyMigration),
    },
    appliedMigrations,
  };
  // Reassign workspaces whose profileId points at a deleted profile to a
  // surviving one (active profile, then "default", then first available).
  // Without this, an orphan-profileId workspace is invisible to every
  // profile filter and just sits in state taking up space — and worse,
  // any UI/IPC path that compares (ws.profileId || "default") === "default"
  // would silently accept it as a "default" workspace.
  const validProfileIds = new Set(profiles.map((p) => p.id));
  const orphanFallbackProfileId =
    (validProfileIds.has(activeProfileId) ? activeProfileId : null) ||
    (validProfileIds.has("default") ? "default" : null) ||
    profiles[0]?.id ||
    "default";
  const normalizedWorkspaces =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: raw JSON from disk has unknown workspace shape
    (rawWorkspaces as any[])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: same raw JSON workspace
      .map((workspace: any, index: number) => normalizeWorkspace(workspace, index))
      .map((workspace) => {
        // Repair orphan profileId. Preserve legitimate ones.
        if (!validProfileIds.has(workspace.profileId || "default")) {
          console.warn("[default-state] workspace references unknown profile, reattaching", {
            workspaceId: workspace.id,
            from: workspace.profileId,
            to: orphanFallbackProfileId,
          });
          workspace = { ...workspace, profileId: orphanFallbackProfileId };
        }
        const inboxProvider = providerFromWorkspaceKind(workspace.kind);
        if (inboxProvider && !String(workspace.cwd || "").trim()) {
          const key = reviewProviderInfo(inboxProvider)!.settingsKey;
          return {
            ...workspace,
            // eslint-disable-next-line security/detect-object-injection -- settingsKey is a registry constant
            cwd: normalizedSettings.integrations[key].reviewRoot || defaults.settings.integrations[key].reviewRoot,
          };
        }
        return workspace;
      });
  const workspaceById = new Map(normalizedWorkspaces.map((workspace) => [workspace.id, workspace]));
  const pinnedBoardKeys = new Set<string>();
  const validatedWorkspaces = normalizedWorkspaces
    .map((workspace) => {
      if (workspace.kind !== "jira-board" || !workspace.jiraBoard) return workspace;
      const parent = workspaceById.get(workspace.jiraBoard.parentWorkspaceId);
      if (parent?.kind === "jira" && (parent.profileId || "default") === (workspace.profileId || "default")) {
        return workspace;
      }
      // Keep the saved board usable as an orphan root if its inbox was removed,
      // but clear stale/foreign hierarchy links before they reach persisted state.
      return { ...workspace, jiraBoard: { ...workspace.jiraBoard, parentWorkspaceId: "" } };
    })
    .filter((workspace) => {
      if (workspace.kind !== "jira-board" || !workspace.jiraBoard) return true;
      const key = [
        workspace.profileId || "default",
        workspace.jiraBoard.parentWorkspaceId,
        workspace.jiraBoard.connectionId,
        workspace.jiraBoard.boardId,
      ].join("\u0000");
      if (pinnedBoardKeys.has(key)) return false;
      pinnedBoardKeys.add(key);
      return true;
    });
  const workspaces = groupChildWorkspaces(
    validatedWorkspaces.map((workspace) => {
      if (!workspace.groupId) return workspace;
      const group = workspaceById.get(workspace.groupId);
      if (
        group?.kind === "group" &&
        (group.profileId || "default") === (workspace.profileId || "default") &&
        !hasKindSpecificParent(workspace)
      )
        return workspace;
      const { groupId: _staleGroupId, ...ungrouped } = workspace;
      return ungrouped;
    }),
  );

  // Validate activeWorkspaceId against workspaces in the active profile
  const profileWorkspaces = workspaces.filter((workspace) => (workspace.profileId || "default") === activeProfileId);
  const requestedActiveWorkspaceId = rawState.activeWorkspaceId || rawState.activeProjectId;
  const activeWorkspaceId = profileWorkspaces.some(
    (workspace) => workspace.id === requestedActiveWorkspaceId && workspace.kind !== "group",
  )
    ? requestedActiveWorkspaceId
    : profileWorkspaces.find((workspace) => workspace.kind !== "group")?.id || "";

  // Migration: legacy provider connections saved without a profileId inherit
  // the profile of their provider's inbox workspace when that is UNAMBIGUOUS
  // (exactly one profile has an inbox of that kind). With several inbox
  // profiles, picking "the first azure workspace" would be arbitrary —
  // leave the connection unassigned; every read site treats "" as the
  // default profile, and the next save/edit pins the caller viewer's profile.
  const migrateConnectionProfiles = (connections: Array<{ profileId?: string }>, inboxKind: string) => {
    if (!connections.some((connection) => !connection.profileId)) return;
    const inboxProfiles = new Set(
      workspaces.filter((ws) => ws.kind === inboxKind).map((ws) => ws.profileId || "default"),
    );
    if (inboxProfiles.size !== 1) return;
    const [inboxProfileId] = inboxProfiles;
    for (const connection of connections) {
      if (!connection.profileId) connection.profileId = inboxProfileId;
    }
  };
  migrateConnectionProfiles(normalizedSettings.integrations.azureDevops.connections, "azure");
  migrateConnectionProfiles(normalizedSettings.integrations.github.connections, "github");
  migrateConnectionProfiles(normalizedSettings.integrations.gitlab.connections, "gitlab");

  const sshClientDefaultMigration = "ssh-client-default-v1";
  const sshPortOverrideMigration = "ssh-port-override-v1";
  const rawSshHosts: Record<string, unknown>[] = Array.isArray(rawState.ssh?.hosts) ? rawState.ssh.hosts : [];
  const sshHosts = rawSshHosts.map((host) => {
    const priorAdvanced =
      host.advanced && typeof host.advanced === "object" ? (host.advanced as Record<string, unknown>) : {};
    const advanced = { ...priorAdvanced };
    let changed = false;
    if (!appliedMigrations.includes(sshClientDefaultMigration) && !advanced.launchVia) {
      advanced.launchVia = "ssh2";
      changed = true;
    }
    if (
      !appliedMigrations.includes(sshPortOverrideMigration) &&
      advanced.portOverride === undefined &&
      Number(host.port) > 0
    ) {
      // Before the override flag existed, System SSH omitted the default 22 but
      // passed non-default ports. Preserve that behavior for existing hosts.
      advanced.portOverride = Number(host.port) !== 22;
      changed = true;
    }
    return changed ? { ...host, advanced } : host;
  });
  if (!appliedMigrations.includes(sshClientDefaultMigration)) appliedMigrations.push(sshClientDefaultMigration);
  if (!appliedMigrations.includes(sshPortOverrideMigration)) appliedMigrations.push(sshPortOverrideMigration);

  const ssh = {
    ...defaults.ssh,
    ...(rawState.ssh || {}),
    hosts: sshHosts,
    settings: {
      importedSshConfig: Boolean(rawState.ssh?.settings?.importedSshConfig),
    },
  };

  // Validate profile last-active restore ids against the normalised workspace list.
  // Rules: lastActiveWorkspaceId must belong to the profile; lastActiveSessionId
  // must parse as workspaceId:panelId where both workspace and panel exist in this
  // profile. Clear any id that fails validation.
  const profilesValidated: Profile[] = profiles.map((profile) => {
    const profileWorkspaces = workspaces.filter((w) => (w.profileId || "default") === profile.id);
    const profileWsIds = new Set(profileWorkspaces.map((w) => w.id));

    // Validate lastActiveWorkspaceId
    let lastWsId = profile.lastActiveWorkspaceId;
    if (lastWsId && !profileWsIds.has(lastWsId)) lastWsId = undefined;

    // Validate lastActiveSessionId: must be "workspaceId:panelId" for a panel in this profile.
    // If valid, it becomes the restore authority and the workspace id follows it.
    let lastSessionId = profile.lastActiveSessionId;
    if (lastSessionId) {
      const colonIdx = lastSessionId.indexOf(":");
      if (colonIdx < 0) {
        lastSessionId = undefined;
      } else {
        const sessionWsId = lastSessionId.slice(0, colonIdx);
        const sessionPanelId = lastSessionId.slice(colonIdx + 1);
        const sessionWs = profileWorkspaces.find((w) => w.id === sessionWsId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const panelExists = sessionWs && (sessionWs as any).panels?.some((p: any) => p.id === sessionPanelId);
        if (panelExists) {
          lastWsId = sessionWsId;
        } else {
          lastSessionId = undefined;
        }
      }
    }

    // Migration seed: if no lastActiveWorkspaceId was saved, try to seed from the
    // matching WindowSlot in rawState (covers old state pre-dating per-profile restore ids).
    if (!lastWsId && seedRestoreIdsFromSlots) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawSlots = (rawState as Record<string, unknown>).windowSlots as any[] | undefined;
      if (Array.isArray(rawSlots)) {
        const slot = rawSlots.find((s) => String((s as Record<string, unknown>)?.profileId || "") === profile.id);
        if (slot) {
          const slotWsId = String((slot as Record<string, unknown>).activeWorkspaceId || "");
          if (slotWsId && profileWsIds.has(slotWsId)) {
            lastWsId = slotWsId;
            const slotSessionId = String((slot as Record<string, unknown>).activeSessionId || "");
            if (slotSessionId && !lastSessionId) {
              const seedColonIdx = slotSessionId.indexOf(":");
              if (seedColonIdx >= 0) {
                const seedWsId = slotSessionId.slice(0, seedColonIdx);
                const seedPanelId = slotSessionId.slice(seedColonIdx + 1);
                const seedWs = profileWorkspaces.find((w) => w.id === seedWsId);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const seedPanelExists = seedWs && (seedWs as any).panels?.some((p: any) => p.id === seedPanelId);
                if (seedPanelExists) lastSessionId = slotSessionId;
              }
            }
          }
        }
      }
    }

    const result = { ...profile };
    if (lastWsId !== undefined) result.lastActiveWorkspaceId = lastWsId;
    else delete result.lastActiveWorkspaceId;
    if (lastSessionId !== undefined) result.lastActiveSessionId = lastSessionId;
    else delete result.lastActiveSessionId;
    return result;
  });

  // Per-profile workspace grids.
  // Migration: if profiles don't have workspaceGrid yet, move the global
  // workspaceGrid to the active profile so it is preserved.
  const profilesWithGrid: Profile[] = profilesValidated.map((profile) => {
    if (profile.workspaceGrid !== undefined) {
      // Already migrated — just re-normalize the grid cells.
      return {
        ...profile,
        workspaceGrid: normalizeWorkspaceGrid(profile.workspaceGrid, workspaces, profile.id),
      };
    }
    if (profile.id === activeProfileId && rawState.workspaceGrid) {
      // First-time migration: move the global grid under the active profile.
      return {
        ...profile,
        workspaceGrid: normalizeWorkspaceGrid(rawState.workspaceGrid, workspaces, profile.id),
      };
    }
    return { ...profile, workspaceGrid: null };
  });

  // Keep the deprecated global workspaceGrid for downgrade compatibility (the
  // old version reads it from the top level if windowSlots don't exist).
  const activeProfile = profilesWithGrid.find((p) => p.id === activeProfileId);
  const workspaceGrid = activeProfile?.workspaceGrid ?? null;

  let windowSlots = normalizeWindowSlots(
    (rawState as Record<string, unknown>).windowSlots,
    profilesWithGrid,
    activeProfileId,
    workspaces,
  );

  const peerWindows = normalizePeerWindows((rawState as Record<string, unknown>).peerWindows, {
    hostIds: new Set(normalizedSettings.integrations.peers.hosts.map((host: { id: string }) => host.id)),
    windowSlotIds: new Set(windowSlots.map((slot) => slot.id)),
    defaultBounds: DEFAULT_BOUNDS,
  });

  // A state whose every window is attached to another desktop is valid; only a state with no window at all gets one.
  if (windowSlots.length === 0 && peerWindows.length === 0) {
    windowSlots = [createMigrationWindowSlot(profilesWithGrid, activeProfileId, activeWorkspaceId, workspaces)];
  }

  // Drop activeProfileId from rawState so it is not re-serialized into the persisted file.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { activeProfileId: _activeProfileIdDropped, ...rawStateWithoutProfileId } = rawState as Record<string, unknown>;
  const sidebarNotes = normalizeSidebarNotes(rawState.sidebarNotes, profilesWithGrid, workspaces);
  const normalized = {
    ...defaults,
    ...rawStateWithoutProfileId,
    ssh,
    activeWorkspaceId,
    settings: normalizedSettings,
    tabTemplates,
    profiles: profilesWithGrid,
    workspaces,
    sidebarNotes,
    scratchpads: Array.isArray((rawState as Record<string, unknown>).scratchpads)
      ? ((rawState as Record<string, unknown>).scratchpads as unknown[])
          .filter(
            (
              record,
            ): record is {
              workspaceId: string;
              path: string;
              profileId?: unknown;
              name?: unknown;
              createdAt?: unknown;
            } => {
              if (!record || typeof record !== "object") return false;
              const candidate = record as Record<string, unknown>;
              return typeof candidate.workspaceId === "string" && typeof candidate.path === "string";
            },
          )
          .map(
            (record) =>
              ({
                workspaceId: record.workspaceId,
                profileId: typeof record.profileId === "string" ? record.profileId : "default",
                name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : "Scratchpad",
                path: path.resolve(record.path),
                createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
              }) as ScratchpadRecord,
          )
      : [],
    workspaceGrid,
    windowSlots,
    peerWindows,
  };

  return {
    ...normalized,
    activeProjectId: normalized.activeWorkspaceId,
    profiles: (normalized.profiles as Profile[]).map((profile) => ({
      ...profile,
      projectIds: [...profile.workspaceIds],
    })),
    projects: normalized.workspaces as WorkspaceState[],
  };
}

export function createSessionId(workspaceId: string, panelId: string): string {
  return `${workspaceId}:${panelId}`;
}

export function parseSessionId(sessionId: string): { workspaceId: string; panelId: string } | null {
  const [workspaceId, panelId] = String(sessionId || "").split(":");
  if (!workspaceId || !panelId) {
    return null;
  }

  return { workspaceId, panelId };
}
