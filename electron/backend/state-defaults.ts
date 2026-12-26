import path from "node:path";
import { randomUUID } from "node:crypto";
import { APP_CONFIG } from "../../config/app-config.js";
import type { AppState, WorkspaceState, Profile, TabTemplate, WindowSlot } from "../shared/types/state.js";
import { DEFAULT_JUDGE_PROVIDER, DEFAULT_WORKER_PROVIDER } from "../shared/agent-provider-catalog.js";
import { defaultPeerSettings } from "../shared/peers.js";
import { DEFAULT_JIRA_COMMENT_ATTRIBUTION } from "../shared/jira-comment-attribution.js";
import { DEFAULT_JIRA_AGENT_ATTACHMENT_LIMITS } from "../shared/jira-agent-attachments.js";
import { JIRA_POLL_DEFAULT_SECONDS } from "../shared/jira-poll-interval.js";
import { DEFAULT_AGENT_USAGE_SETTINGS } from "../shared/agent-usage.js";
import {
  createAccessToken,
  defaultAzureReviewRoot,
  defaultGitHubReviewRoot,
  defaultGitLabReviewRoot,
  strideDataDir,
  normalizeWorkspaceGrid,
} from "./state-normalize-workspace.js";

export function normalizeTtlMinutes(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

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
        workerProvider: { ...DEFAULT_WORKER_PROVIDER },
        judgeProvider: { ...DEFAULT_JUDGE_PROVIDER },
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
export function normalizeProfiles(rawProfiles: any, defaults: { profiles: Profile[] }): Profile[] {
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

export const DEFAULT_BOUNDS = { x: 100, y: 100, width: 1280, height: 800 };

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

export function createMigrationWindowSlot(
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
export function normalizeWindowSlots(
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
export function addMissingTabTemplates(tabTemplates: TabTemplate[]): void {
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
