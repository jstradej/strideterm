/// <reference types="node" />
import { giteaIssueLinkSchema } from "../shared/gitea-requests.js";
import os from "node:os";
import { automationStateSchema } from "../shared/automation.js";
import type { AutomationState } from "../shared/automation.js";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { githubWorkItemRepository, githubWorkItemLimit, gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { gitHubProjectDraftIdentitySchema } from "../shared/github-project.js";
import { gitHubDevelopmentPullRequestSchema, gitHubWorkspacePullRequestSchema } from "../shared/github-workspace-pr.js";
import { APP_CONFIG } from "../../config/app-config.js";
import type { WorkspaceState, WorkspaceGridState, WorkspaceGridLayout } from "../shared/types/state.js";
import { isCompanionPrimaryViewId, parseCompanionPrimaryViewId } from "../shared/companion-primary.js";
import { isFullSha } from "../shared/review-source-identity.js";
import { isProviderInboxKind, reviewProviderInfo } from "../shared/review-providers.js";
import { normalizeRemoteCwd } from "../shared/ssh-remote-cwd.js";
import { expandWorkspaceHome } from "./workspace-path.js";
import { normalizeSshTmuxTarget } from "../shared/ssh-tmux.js";
import { normalizeSandboxDomains, normalizeSandboxHostCommands } from "../shared/sandbox.js";

const UTF8_DECODER = (() => {
  try {
    return new TextDecoder("utf-8", { fatal: true });
  } catch {
    return null;
  }
})();

export function normalizeTtlMinutes(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const WINDOWS_1250_ENCODER_MAP = (() => {
  try {
    const decoder = new TextDecoder("windows-1250");
    const bytes = Uint8Array.from({ length: 256 }, (_value, index) => index);
    const decoded = decoder.decode(bytes);
    const map = new Map<string, number>();
    for (let index = 0; index < decoded.length; index += 1) {
      if (!map.has(decoded[index])) {
        map.set(decoded[index], index);
      }
    }
    return map;
  } catch {
    return null;
  }
})();

const MOJIBAKE_MARKER_RE = /[ĂÂÄÅĹâđź]/u;

function defaultCwd(): string {
  return os.homedir();
}

/** Valid ISO timestamp string, or undefined — used to normalize `lastWorkedAt` without fabricating history. */
function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

/**
 * Returns the strIDEterm user-data directory, honoring the STRIDETERM_DATA_DIR
 * env var used by dev.ps1 and --data-dir. Centralized here so every module
 * that falls back to a "default" path under strIDEterm's data dir picks up the
 * override consistently — otherwise dev instances bleed into ~/.strideterm.
 */
export function strideDataDir(): string {
  return process.env.STRIDETERM_DATA_DIR
    ? path.resolve(process.env.STRIDETERM_DATA_DIR)
    : path.join(os.homedir(), ".strideterm");
}

export function defaultAzureReviewRoot(): string {
  return path.join(strideDataDir(), "azure-pr");
}

export function defaultGitHubReviewRoot(): string {
  return path.join(strideDataDir(), "github-pr");
}

export function defaultGitLabReviewRoot(): string {
  return path.join(strideDataDir(), "gitlab-mr");
}

export function createAccessToken(): string {
  // 32 bytes = 256 bits of entropy. The remote-access token guards an
  // HTTP/WS surface that exposes terminal sessions, file CRUD and git
  // operations to the LAN / Cloudflare tunnel — at this blast radius
  // we want the OAuth-grade 256-bit standard, not the previous 144 bits.
  return randomBytes(32).toString("base64url");
}

function decodeUtf8Mojibake(value: string): string {
  if (!value || !UTF8_DECODER || !WINDOWS_1250_ENCODER_MAP || !MOJIBAKE_MARKER_RE.test(value)) {
    return value;
  }

  const bytes = [];
  for (const character of value) {
    const nextByte = WINDOWS_1250_ENCODER_MAP.get(character);
    if (nextByte == null) {
      return value;
    }
    bytes.push(nextByte);
  }

  try {
    return UTF8_DECODER.decode(Uint8Array.from(bytes));
  } catch {
    return value;
  }
}

export function repairVisibleText(value: unknown, fallback = ""): string {
  let current = String(value ?? fallback);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const repaired = decodeUtf8Mojibake(current);
    if (repaired === current) {
      break;
    }
    current = repaired;
  }
  return current;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeLaunch(launch: any): Record<string, unknown> | null {
  if (!launch) return null;
  // SSH launch: carries either a reference to a saved host or an inline ad-hoc
  // definition. We preserve both shapes faithfully so the panel survives
  // reload. Private material is NEVER stored here — only refs into the
  // credential store.
  if (launch.kind === "ssh") {
    const normalized: Record<string, unknown> = { kind: "ssh" };
    if (launch.sshHostId) normalized.sshHostId = String(launch.sshHostId);
    const remoteCwd = normalizeRemoteCwd(launch.remoteCwd);
    if (remoteCwd) normalized.remoteCwd = remoteCwd;
    if (launch.tmux !== undefined) {
      // Keep the launch intent so a damaged target cannot open a login shell on restore.
      normalized.tmux = normalizeSshTmuxTarget(launch.tmux) ?? { name: "" };
    }
    if (launch.sshInline && typeof launch.sshInline === "object") {
      const inline = launch.sshInline;
      const auth = inline.auth || {};
      normalized.sshInline = {
        host: String(inline.host || ""),
        port: Number(inline.port) > 0 ? Number(inline.port) : undefined,
        username: String(inline.username || ""),
        hostKeyPolicy: ["strict", "warn", "accept-new"].includes(inline.hostKeyPolicy) ? inline.hostKeyPolicy : "warn",
        jump: Array.isArray(inline.jump) ? [...inline.jump] : [],
        auth: {
          ...auth,
          methods: Array.isArray(auth.methods) && auth.methods.length ? [...auth.methods] : ["publickey"],
          keyRef: auth.keyRef || "",
          certRef: auth.certRef || "",
          passwordRef: auth.passwordRef || "",
          passphraseRef: auth.passphraseRef || "",
          agent: ["auto", "socket", "pageant", "pipe", "off"].includes(auth.agent) ? auth.agent : undefined,
        },
        advanced: {
          ...(inline.advanced && typeof inline.advanced === "object" ? inline.advanced : {}),
          launchVia: ["ssh2", "system-ssh", "wsl", "default"].includes(inline.advanced?.launchVia)
            ? inline.advanced.launchVia
            : "ssh2",
          command: inline.advanced?.command || "",
          agentForward: Boolean(inline.advanced?.agentForward),
          portOverride:
            typeof inline.advanced?.portOverride === "boolean"
              ? inline.advanced.portOverride
              : Number(inline.port) > 0 && Number(inline.port) !== 22,
          sshPath: inline.advanced?.sshPath,
          keepaliveIntervalMs: inline.advanced?.keepaliveIntervalMs,
          keepaliveCountMax: inline.advanced?.keepaliveCountMax,
          compression: inline.advanced?.compression,
          env: inline.advanced?.env && typeof inline.advanced.env === "object" ? { ...inline.advanced.env } : {},
          wsl: inline.advanced?.wsl && typeof inline.advanced.wsl === "object" ? { ...inline.advanced.wsl } : undefined,
        },
      };
    }
    return normalized;
  }
  // Classic PTY launch (file + args).
  return {
    file: launch.file || "",
    args: [...(launch.args || [])],
  };
}

/** The persisted state of an SFTP browser tab: which SSH tab / host it browses and where it was last. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeSftp(sftp: any): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  if (!sftp || typeof sftp !== "object") return normalized;
  if (typeof sftp.sourcePanelId === "string" && sftp.sourcePanelId)
    normalized.sourcePanelId = sftp.sourcePanelId.slice(0, 200);
  if (typeof sftp.sshHostId === "string" && sftp.sshHostId) normalized.sshHostId = sftp.sshHostId.slice(0, 200);
  if (sftp.sshInline && typeof sftp.sshInline === "object") {
    const inline = (normalizeLaunch({ kind: "ssh", sshInline: sftp.sshInline }) as { sshInline?: unknown } | null)
      ?.sshInline;
    if (inline) normalized.sshInline = inline;
  }
  if (
    typeof sftp.path === "string" &&
    sftp.path.startsWith("/") &&
    sftp.path.length <= 4096 &&
    !sftp.path.includes("\0")
  ) {
    normalized.path = sftp.path;
  }
  return normalized;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizePanel(panel: any, panelIndex = 0): any {
  return {
    id: panel.id || `panel-${panelIndex + 1}`,
    title: repairVisibleText(panel.title || `Panel ${panelIndex + 1}`),
    command: panel.command || "",
    launch: normalizeLaunch(panel.launch),
    shell: panel.shell !== false,
    startup: panel.startup || (panelIndex === 0 ? APP_CONFIG.ui.defaultPanelStartup : APP_CONFIG.ui.manualPanelStartup),
    cwd: expandWorkspaceHome(panel.cwd || ""),
    alertsForceOn: panel.alertsForceOn === true,
    sshMcpEnabled: panel.sshMcpEnabled === true,
    ...(panel.sandboxShell === true ? { sandboxShell: true } : {}),
    notes: typeof panel.notes === "string" ? panel.notes : "",
    hostedBy: typeof panel.hostedBy === "string" ? panel.hostedBy : "",
    ...(panel.isolatedBrowserSession === true && /^https?:\/\//i.test(panel.command || "")
      ? { isolatedBrowserSession: true }
      : {}),
    ...(panel.command === "__sftp__" ? { sftp: normalizeSftp(panel.sftp) } : {}),
  };
}

const KNOWN_VIEW_PREFIXES = [
  "git:",
  "docker:",
  "azure:",
  "github:",
  "gitlab:",
  "gitea:",
  "review:",
  "files:",
  "sftp:",
  "browser:",
  "task-dashboard:",
  "automation-dashboard:",
];
export const JIRA_AUTH_KINDS = new Set(["cloud-api-token", "dc-pat", "dc-apim"]);
const VALID_SPLIT_LAYOUTS = new Set(["cols", "rows", "top-split", "left-split", "grid"]);

/**
 * Id of the one-shot migration that widened a Telegram connection's
 * `forwardKinds` from `waiting` to `waiting` + `question`.
 *
 * Recorded in `settings.appliedMigrations` the first time `normalizeState`
 * runs against a state file. Everything after that leaves `forwardKinds`
 * alone, so a user who then wants `waiting` on its own can have it.
 */
export const TELEGRAM_QUESTION_FORWARD_MIGRATION = "telegram-forward-kinds-question-v1";

/**
 * Jira polling membership moved from `settings.integrations.jira.pollingState` to its own file. Until the runtime
 * has copied it across and recorded this id, a valid legacy value is carried through normalizeState; afterwards the
 * key is never kept in the main state again.
 */
export const JIRA_POLLING_STATE_FILE_MIGRATION = "jira-polling-state-file-v1";

function isKnownPrefixViewId(viewId: unknown): boolean {
  return typeof viewId === "string" && KNOWN_VIEW_PREFIXES.some((prefix) => viewId.startsWith(prefix));
}

function isValidWorkspaceViewId(viewId: unknown, workspaceId: string, panels: Array<{ id: string }>): boolean {
  if (typeof viewId !== "string" || !viewId) return false;
  // A companion loop's borrowed Primary is drawn under a virtual view id that
  // names the task workspace hosting it (electron/shared/companion-primary.ts).
  // It deliberately matches no panel of this workspace, so it has to be
  // recognised here: normalizeState runs on EVERY store.mutate, and dropping
  // the alias left the task workspace persisting a three-slot layout holding
  // two panes — the split fell apart on the next activation.
  if (isCompanionPrimaryViewId(viewId)) return parseCompanionPrimaryViewId(viewId) === workspaceId;
  if (isKnownPrefixViewId(viewId)) return true;
  const sessionPrefix = `${workspaceId}:`;
  if (!viewId.startsWith(sessionPrefix)) return false;
  const panelId = viewId.slice(sessionPrefix.length);
  return panels.some((panel) => panel.id === panelId);
}

function panelViewId(panel: { id: string; command?: string } | null | undefined, workspaceId: string): string | null {
  if (!panel) return null;
  if (panel.command === "__task-dashboard__") return `task-dashboard:${panel.id}`;
  if (panel.command === "__automation-dashboard__") return `automation-dashboard:${panel.id}`;
  if (panel.command === "__files__") return `files:${panel.id}`;
  if (panel.command === "__sftp__") return `sftp:${panel.id}`;
  if (/^https?:\/\//i.test(panel.command || "")) return `browser:${panel.id}`;
  return `${workspaceId}:${panel.id}`;
}

// Rewrites a session-style viewId (`${workspaceId}:${panelId}`) to its canonical
// form when it points to a non-terminal panel (dashboard/files/browser). Older
// state files persisted the session-style id for dashboard panels, which then
// failed to match splitGroup.viewIds and collapsed the layout to solo.
function canonicalizeViewId(
  viewId: string,
  workspaceId: string,
  panels: Array<{ id: string; command?: string }>,
): string {
  if (typeof viewId !== "string" || !viewId) return viewId;
  if (isKnownPrefixViewId(viewId)) return viewId;
  const sessionPrefix = `${workspaceId}:`;
  if (!viewId.startsWith(sessionPrefix)) return viewId;
  const panelId = viewId.slice(sessionPrefix.length);
  const panel = panels.find((p) => p.id === panelId);
  if (!panel) return viewId;
  return panelViewId(panel, workspaceId) ?? viewId;
}

function normalizeWorkspaceUIState(
  workspace: any, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: legacy raw state JSON, typed migration pending
  workspaceId: string,
  panels: Array<{ id: string; command?: string }>,
  activePanelId: string | null,
): {
  activeViewId: string | null;
  splitLayout: string | null;
  splitViewIds: string[];
  activeRootPath: string;
  gitViewPreferences: Record<string, "history" | "changes" | "review">;
} {
  const activePanel = activePanelId ? panels.find((p) => p.id === activePanelId) : null;
  const fallbackViewId = panelViewId(activePanel, workspaceId);
  const rawViewId = typeof workspace.activeViewId === "string" ? workspace.activeViewId : "";
  const canonicalRaw = canonicalizeViewId(rawViewId, workspaceId, panels);
  const activeViewId = isValidWorkspaceViewId(canonicalRaw, workspaceId, panels) ? canonicalRaw : fallbackViewId;
  const rawGitViewPreferences =
    workspace.gitViewPreferences && typeof workspace.gitViewPreferences === "object"
      ? (workspace.gitViewPreferences as Record<string, unknown>)
      : {};
  const gitViewPreferences = Object.fromEntries(
    Object.entries(rawGitViewPreferences).filter(
      ([key, view]) => key.length <= 2048 && (view === "history" || view === "changes" || view === "review"),
    ),
  ) as Record<string, "history" | "changes" | "review">;

  const rawLayout = workspace.splitLayout;
  const rawSplitIds: string[] = Array.isArray(workspace.splitViewIds) ? (workspace.splitViewIds as string[]) : [];
  const canonicalSplitIds = rawSplitIds
    .map((id) => canonicalizeViewId(id, workspaceId, panels))
    .filter((id) => isValidWorkspaceViewId(id, workspaceId, panels));
  if (!VALID_SPLIT_LAYOUTS.has(rawLayout) || canonicalSplitIds.length < 2) {
    return {
      activeViewId,
      splitLayout: null,
      splitViewIds: [],
      activeRootPath: workspace.activeRootPath || "",
      gitViewPreferences,
    };
  }
  return {
    activeViewId,
    splitLayout: rawLayout,
    splitViewIds: canonicalSplitIds,
    activeRootPath: workspace.activeRootPath || "",
    gitViewPreferences,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hasTaskWorkspaceEvidence(task: any): boolean {
  if (!task || typeof task !== "object") return false;
  return Boolean(
    task.taskId ||
    task.description ||
    task.parentWorkspaceId ||
    task.worktreeBase ||
    task.worktreeBranch ||
    task.workerPanelId ||
    task.judgePanelId ||
    task.workerWorkspaceId ||
    task.companionRole ||
    task.mode === "attached" ||
    (task.state && task.state !== "idle") ||
    Number(task.currentRound) > 0 ||
    (Array.isArray(task.rounds) && task.rounds.length > 0) ||
    task.startedAt ||
    task.finishedAt,
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeReviewSourceRepository(value: any): import("../shared/types/state.js").ReviewSourceRepository | null {
  if (!value || typeof value !== "object") return null;
  return {
    id: String(value.id || ""),
    name: String(value.name || ""),
    fullName: String(value.fullName || ""),
    remoteUrl: String(value.remoteUrl || ""),
    sameAsTarget: value.sameAsTarget === true,
    canPush: typeof value.canPush === "boolean" ? value.canPush : null,
  };
}

function normalizeSourceBaselineSha(value: unknown): string | undefined {
  const sha = String(value || "")
    .trim()
    .toLowerCase();
  return isFullSha(sha) ? sha : undefined;
}

/** The Jira issues a workspace is linked to (ref + display text only); malformed entries are dropped. */
function normalizeWorkItems(value: unknown): WorkspaceState["workItems"] | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = (item: unknown, max: number) => (typeof item === "string" ? item.slice(0, max) : "");
  const items = value
    .filter(
      (item) =>
        item?.ref &&
        typeof item.ref.connectionId === "string" &&
        typeof item.ref.issueId === "string" &&
        typeof item.ref.issueKey === "string" &&
        item.ref.connectionId &&
        item.ref.issueId &&
        item.ref.issueKey,
    )
    .slice(0, 20)
    .map((item) => ({
      ref: {
        provider: "jira" as const,
        connectionId: item.ref.connectionId,
        issueId: item.ref.issueId,
        issueKey: item.ref.issueKey,
      },
      summary: text(item.summary, 500),
      status: text(item.status, 200),
    }));
  return items.length ? items : undefined;
}

function normalizeGitHubWorkItems(value: unknown): WorkspaceState["githubWorkItems"] {
  if (!Array.isArray(value)) return undefined;
  const items = new Map<string, NonNullable<WorkspaceState["githubWorkItems"]>[number]>();
  for (const entry of value) {
    const ref = entry?.ref;
    const origin = gitHubWorkItemOrigin(ref?.origin);
    if (
      !origin ||
      (ref.origin !== origin && ref.origin !== `${origin}/`) ||
      typeof ref.connectionId !== "string" ||
      !ref.connectionId.trim() ||
      ref.connectionId.length > 200 ||
      typeof ref.issueId !== "string" ||
      !/^[1-9]\d{0,15}$/.test(ref.issueId) ||
      typeof ref.repository !== "string" ||
      ref.repository.length > 200 ||
      !githubWorkItemRepository.test(ref.repository) ||
      !Number.isSafeInteger(ref.number) ||
      ref.number < 1 ||
      (entry.status !== "open" && entry.status !== "closed")
    )
      continue;
    const key = JSON.stringify([origin, ref.connectionId, ref.issueId]);
    items.set(key, {
      ref: {
        origin,
        connectionId: ref.connectionId,
        issueId: ref.issueId,
        repository: ref.repository,
        number: ref.number,
      },
      status: entry.status,
      summary: typeof entry.summary === "string" ? entry.summary.slice(0, 500) : "",
    });
    if (items.size >= githubWorkItemLimit) break;
  }
  return items.size ? [...items.values()] : undefined;
}

function normalizeGitLabIssueSource(value: unknown): WorkspaceState["gitlabIssueSource"] {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const connectionId = typeof source.connectionId === "string" ? source.connectionId.trim() : "";
  const projectPath = typeof source.projectPath === "string" ? source.projectPath.trim() : "";
  const projectPathParts = projectPath.split("/");
  const origin = typeof source.origin === "string" ? source.origin.trim().replace(/\/+$/u, "") : "";
  const webUrl = typeof source.webUrl === "string" ? source.webUrl.trim() : "";
  const title = typeof source.title === "string" ? source.title.trim() : "";
  const projectId = source.projectId;
  const iid = source.iid;
  const accountFingerprint = typeof source.accountFingerprint === "string" ? source.accountFingerprint.trim() : "";
  const accountIdentity = typeof source.accountIdentity === "string" ? source.accountIdentity.trim() : "";
  if (
    !connectionId ||
    connectionId.length > 200 ||
    !Number.isSafeInteger(projectId) ||
    Number(projectId) < 1 ||
    projectPathParts.length > 50 ||
    projectPathParts.some((part) => !/^[\w.-]{1,200}$/u.test(part)) ||
    projectPath.length > 500 ||
    !Number.isSafeInteger(iid) ||
    Number(iid) < 1 ||
    !/^[a-f0-9]{64}$/iu.test(accountFingerprint) ||
    !/^(?:id:[^\s:]{1,200}|login:[^\s:]{1,200})$/iu.test(accountIdentity) ||
    !title ||
    title.length > 1000
  )
    return undefined;
  try {
    const instance = new URL(origin);
    const issue = new URL(webUrl);
    const prefix = instance.pathname.replace(/\/+$/u, "");
    if (
      !["http:", "https:"].includes(instance.protocol) ||
      instance.username ||
      instance.password ||
      instance.search ||
      instance.hash ||
      !["http:", "https:"].includes(issue.protocol) ||
      issue.origin !== instance.origin ||
      issue.username ||
      issue.password ||
      issue.search ||
      issue.hash ||
      (prefix && !issue.pathname.startsWith(`${prefix}/`)) ||
      ![
        `${prefix}/${projectPath}/-/issues/${iid}`,
        `${prefix}/${projectPath}/-/issues/${iid}/`,
        `${prefix}/${projectPath}/-/work_items/${iid}`,
        `${prefix}/${projectPath}/-/work_items/${iid}/`,
      ].includes(decodeURIComponent(issue.pathname))
    )
      return undefined;
  } catch {
    return undefined;
  }
  return {
    connectionId,
    projectId: Number(projectId),
    projectPath,
    iid: Number(iid),
    origin,
    accountFingerprint,
    accountIdentity,
    webUrl,
    title,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeWorkspace(workspace: any, index = 0): WorkspaceState {
  const isDockerWorkspace = (workspace.id || "") === "docker" || workspace.kind === "docker";
  // A provider inbox workspace (`azure`, `github`, `gitlab`, … from the registry).
  const isProviderInboxWorkspace = isProviderInboxKind(workspace.kind);
  const isTaskWorkspace = workspace.kind === "task";
  const isAutomationWorkspace = workspace.kind === "automation";
  const parsedAutomation = isAutomationWorkspace ? automationStateSchema.safeParse(workspace.automation) : null;
  const automation = isAutomationWorkspace
    ? parsedAutomation?.success
      ? parsedAutomation.data
      : ({
          ...(workspace.automation && typeof workspace.automation === "object" ? workspace.automation : {}),
          enabled: false,
          disabledReason: "invalid-definition",
        } as AutomationState)
    : undefined;
  const isJiraBoardWorkspace = workspace.kind === "jira-board";
  const isGroupWorkspace = workspace.kind === "group";
  const rawJiraBoardProjectKeys: unknown = workspace.jiraBoard?.projectKeys;
  const jiraBoardProjectKeys =
    Array.isArray(rawJiraBoardProjectKeys) && rawJiraBoardProjectKeys.length <= 50
      ? [
          ...new Set(
            rawJiraBoardProjectKeys
              .filter((key: unknown): key is string => typeof key === "string")
              .map((key) => key.trim().toUpperCase())
              .filter((key) => /^[A-Z][A-Z0-9_]{0,19}$/.test(key)),
          ),
        ].sort()
      : undefined;
  const jiraBoard =
    isJiraBoardWorkspace &&
    workspace.jiraBoard &&
    String(workspace.jiraBoard.connectionId || "").trim() &&
    String(workspace.jiraBoard.boardId || "").trim()
      ? {
          parentWorkspaceId: String(workspace.jiraBoard.parentWorkspaceId || "").trim(),
          connectionId: String(workspace.jiraBoard.connectionId).trim(),
          boardId: String(workspace.jiraBoard.boardId).trim(),
          boardName: repairVisibleText(workspace.jiraBoard.boardName || workspace.name || "Jira board"),
          ...(jiraBoardProjectKeys !== undefined ? { projectKeys: jiraBoardProjectKeys } : {}),
        }
      : undefined;
  // WorkspaceDialog historically attached an all-empty task draft to every
  // ordinary workspace. Keep real task evidence as a fail-safe when a damaged
  // state lost `kind`, but remove that inert marker so it cannot disable
  // ordinary-terminal auto-approve forever.
  const preserveTask = isTaskWorkspace || hasTaskWorkspaceEvidence(workspace.task);
  const shouldNormalizeTask = Boolean(workspace.task && preserveTask);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawPanels: any[] =
    isJiraBoardWorkspace || isGroupWorkspace
      ? []
      : isDockerWorkspace
        ? (workspace.panels || []).filter(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (panel: any) => !(panel.id === "lazydocker" && panel.command === "lazydocker" && !panel.launch),
          )
        : // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (workspace.panels || []).filter((panel: any) => !(panel.id === "git" && !panel.command && !panel.launch));
  const panels = rawPanels.map((panel, panelIndex) => normalizePanel(panel, panelIndex));
  const fallbackPanelId = panels[0]?.id || null;
  const activePanelId = panels.some((panel) => panel.id === workspace.activePanelId)
    ? workspace.activePanelId
    : fallbackPanelId;
  const workspaceId = workspace.id || `workspace-${index + 1}`;
  const { activeViewId, splitLayout, splitViewIds, activeRootPath, gitViewPreferences } = normalizeWorkspaceUIState(
    workspace,
    workspaceId,
    panels,
    activePanelId,
  );

  const workItems = normalizeWorkItems(workspace.workItems);
  const githubWorkItems = normalizeGitHubWorkItems(workspace.githubWorkItems);
  const gitlabIssueSource = normalizeGitLabIssueSource(
    workspace.gitlabIssueSource || workspace.quickfix?.gitlabIssueSource,
  );
  const githubPullRequestLinks = new Map<string, NonNullable<WorkspaceState["githubPullRequestLinks"]>[number]>();
  for (const entry of Array.isArray(workspace.githubPullRequestLinks) ? workspace.githubPullRequestLinks : []) {
    const parsed = gitHubWorkspacePullRequestSchema.safeParse(entry);
    if (parsed.success) githubPullRequestLinks.set(parsed.data.rootPath, parsed.data);
  }
  return {
    id: workspaceId,
    name: repairVisibleText(workspace.name || `Workspace ${index + 1}`),
    icon: repairVisibleText(workspace.icon || APP_CONFIG.ui.defaultProjectIcon),
    color: workspace.color || APP_CONFIG.ui.defaultProjectColor,
    kind: isDockerWorkspace
      ? "docker"
      : isProviderInboxWorkspace
        ? workspace.kind
        : isTaskWorkspace
          ? "task"
          : isJiraBoardWorkspace && jiraBoard
            ? "jira-board"
            : workspace.kind || APP_CONFIG.ui.defaultProjectKind,
    source: workspace.source === "plugin" ? "plugin" : "manual",
    pluginId: workspace.pluginId || "",
    cwd:
      isJiraBoardWorkspace || isGroupWorkspace
        ? ""
        : expandWorkspaceHome(workspace.cwd || (isProviderInboxWorkspace ? "" : defaultCwd())),
    gitRoots: (function () {
      // Don't allow gitRoots on review workspaces or task workspaces that run in a worktree
      if (isProviderInboxWorkspace || isJiraBoardWorkspace || isGroupWorkspace) return [];
      if (isTaskWorkspace && workspace.task?.worktreeBranch) return [];
      const roots: unknown[] = Array.isArray(workspace.gitRoots)
        ? (workspace.gitRoots as unknown[]).filter(Boolean)
        : [];
      return roots
        .map((r) => expandWorkspaceHome(String(r)).replace(/\\/g, "/").replace(/\/+$/, ""))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "accent" }));
    })(),
    activeRootPath: expandWorkspaceHome(activeRootPath || ""),
    gitViewPreferences,
    notes: repairVisibleText(workspace.notes || ""),
    profileId: workspace.profileId || "default",
    connectionId:
      workspace.connectionId ||
      jiraBoard?.connectionId ||
      workspace.quickfix?.connectionId ||
      workspace.review?.connectionId ||
      "",
    activePanelId,
    activeViewId,
    splitLayout,
    splitViewIds,
    panels,
    review: workspace.review
      ? {
          provider: workspace.review.provider || "",
          prKey: workspace.review.prKey || "",
          connectionId: workspace.review.connectionId || "",
          orgUrl: workspace.review.orgUrl || "",
          parentWorkspaceId: workspace.review.parentWorkspaceId || "",
          project: workspace.review.project
            ? {
                id: workspace.review.project.id || "",
                name: workspace.review.project.name || "",
              }
            : null,
          repository: workspace.review.repository
            ? {
                id: workspace.review.repository.id || "",
                name: workspace.review.repository.name || "",
                ...(workspace.review.repository.fullName && { fullName: workspace.review.repository.fullName }),
                remoteUrl: workspace.review.repository.remoteUrl || "",
              }
            : null,
          pullRequest: workspace.review.pullRequest
            ? {
                id: workspace.review.pullRequest.id || workspace.review.pullRequest.number || 0,
                number: workspace.review.pullRequest.number || workspace.review.pullRequest.id || 0,
                title: workspace.review.pullRequest.title || "",
                status: workspace.review.pullRequest.status || workspace.review.pullRequest.state || "",
                mergeStatus:
                  workspace.review.pullRequest.mergeStatus || workspace.review.pullRequest.mergeableState || "",
                url: workspace.review.pullRequest.url || "",
                webUrl: workspace.review.pullRequest.webUrl || "",
                ...(workspace.review.provider === "github" &&
                  typeof workspace.review.pullRequest.nodeId === "string" &&
                  workspace.review.pullRequest.nodeId.length > 0 &&
                  workspace.review.pullRequest.nodeId.length <= 500 && { nodeId: workspace.review.pullRequest.nodeId }),
                ...(typeof workspace.review.pullRequest.restId === "number" &&
                  Number.isSafeInteger(workspace.review.pullRequest.restId) &&
                  workspace.review.pullRequest.restId > 0 && { restId: workspace.review.pullRequest.restId }),
                sourceRefName:
                  workspace.review.pullRequest.sourceRefName || workspace.review.pullRequest.sourceBranch || "",
                targetRefName:
                  workspace.review.pullRequest.targetRefName || workspace.review.pullRequest.targetBranch || "",
              }
            : null,
          role: workspace.review.role || "",
          sourceRepository: normalizeReviewSourceRepository(workspace.review.sourceRepository),
          sourceBaselineSha: normalizeSourceBaselineSha(workspace.review.sourceBaselineSha),
          ...(typeof workspace.review.automationRun?.workspaceId === "string" &&
          typeof workspace.review.automationRun?.runId === "string"
            ? {
                automationRun: {
                  workspaceId: workspace.review.automationRun.workspaceId,
                  runId: workspace.review.automationRun.runId,
                },
              }
            : {}),
          checkout: workspace.review.checkout
            ? {
                mode: workspace.review.checkout.mode || "",
                rootPath: workspace.review.checkout.rootPath || "",
                cacheRepoPath: workspace.review.checkout.cacheRepoPath || "",
              }
            : null,
        }
      : null,
    ...(gitlabIssueSource ? { gitlabIssueSource } : {}),
    ...(workspace.giteaIssue && { giteaIssue: giteaIssueLinkSchema.safeParse(workspace.giteaIssue).data }),
    quickfix: workspace.quickfix
      ? {
          connectionId: workspace.quickfix.connectionId || "",
          projectName: workspace.quickfix.projectName || "",
          repositoryId: workspace.quickfix.repositoryId || "",
          repositoryName: workspace.quickfix.repositoryName || "",
          remoteUrl: workspace.quickfix.remoteUrl || "",
          baseBranch: workspace.quickfix.baseBranch || "",
          parentWorkspaceId: workspace.quickfix.parentWorkspaceId || "",
          branchName: String(workspace.quickfix.branchName || "").trim(),
          sourceBaselineSha: normalizeSourceBaselineSha(workspace.quickfix.sourceBaselineSha),
          ...(workspace.quickfix.hasGitHubIssueContext === true && { hasGitHubIssueContext: true as const }),
          ...(workspace.quickfix.initialCommit === true && { initialCommit: true as const }),
          githubProjectDraftSource: gitHubProjectDraftIdentitySchema.safeParse(
            workspace.quickfix.githubProjectDraftSource,
          ).data,
          githubPullRequestSource: gitHubDevelopmentPullRequestSchema.safeParse(
            workspace.quickfix.githubPullRequestSource,
          ).data,
          gitlabIssueSource: normalizeGitLabIssueSource(workspace.quickfix.gitlabIssueSource),
        }
      : null,
    starred: Boolean(workspace.starred),
    ...(automation ? { automation } : {}),
    // Never on a task workspace: the Worker/Judge pair must not inherit the right to create tasks.
    internalMcpEnabled:
      workspace.kind !== "task" &&
      !isAutomationWorkspace &&
      !isJiraBoardWorkspace &&
      !isGroupWorkspace &&
      workspace.internalMcpEnabled === true,
    sshMcpEnabled:
      workspace.kind !== "task" && !isJiraBoardWorkspace && !isGroupWorkspace && workspace.sshMcpEnabled === true,
    // A task workspace carries it: its Worker and Judge run inside the sandbox of the workspace it came from.
    sandboxEnabled: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.sandboxEnabled === true,
    sandboxKeychainRead: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.sandboxKeychainRead === true,
    sandboxHostCommands:
      isJiraBoardWorkspace || isGroupWorkspace ? [] : normalizeSandboxHostCommands(workspace.sandboxHostCommands),
    sandboxAllowedDomains:
      isJiraBoardWorkspace || isGroupWorkspace ? [] : normalizeSandboxDomains(workspace.sandboxAllowedDomains),
    // A destination cannot be both: the allowed list wins, because it is what a running tab was started with.
    sandboxBlockedDomains:
      isJiraBoardWorkspace || isGroupWorkspace
        ? []
        : normalizeSandboxDomains(workspace.sandboxBlockedDomains).filter(
            (domain) => !normalizeSandboxDomains(workspace.sandboxAllowedDomains).includes(domain),
          ),
    jiraMcpEnabled: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.jiraMcpEnabled === true,
    githubMcpEnabled: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.githubMcpEnabled === true,
    gitlabMcpEnabled: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.gitlabMcpEnabled === true,
    giteaMcpEnabled: !isJiraBoardWorkspace && !isGroupWorkspace && workspace.giteaMcpEnabled === true,
    jiraMcpCommentDrafts:
      !isJiraBoardWorkspace && !isGroupWorkspace && Array.isArray(workspace.jiraMcpCommentDrafts)
        ? workspace.jiraMcpCommentDrafts.slice(-100)
        : [],
    jiraBoard,
    ...(!isGroupWorkspace && typeof workspace.groupId === "string" && workspace.groupId.trim()
      ? { groupId: workspace.groupId.trim() }
      : {}),
    ...(workItems ? { workItems } : {}),
    ...(githubWorkItems ? { githubWorkItems } : {}),
    ...(githubPullRequestLinks.size ? { githubPullRequestLinks: [...githubPullRequestLinks.values()] } : {}),
    task: shouldNormalizeTask
      ? {
          // Spread first: preserves runtime-only properties (promptSent,
          // pausedFromState, showerResumePrompt, etc.) that the task runner
          // sets directly on the object during execution.  Without this,
          // store.mutate() → normalizeState would strip them, causing bugs
          // like duplicate prompt injection on workspace switch.
          ...workspace.task,
          // Normalize/default all persisted properties (overrides spread)
          taskId: workspace.task.taskId || "",
          description: workspace.task.description || "",
          parentWorkspaceId: workspace.task.parentWorkspaceId || "",
          worktreeBase: workspace.task.worktreeBase || "",
          worktreeBranch: workspace.task.worktreeBranch || "",
          workerPanelId: workspace.task.workerPanelId || "",
          judgePanelId: workspace.task.judgePanelId || "",
          maxRounds: workspace.task.maxRounds || 10,
          showerInterval: workspace.task.showerInterval ?? 5,
          state: workspace.task.state || "idle",
          currentRound: workspace.task.currentRound || 0,
          rounds: Array.isArray(workspace.task.rounds) ? workspace.task.rounds : [],
          lastShowerRound: workspace.task.lastShowerRound || 0,
          lastJudgeInstructions: workspace.task.lastJudgeInstructions || "",
          // Provider configs — migrated from panel command strings if absent
          workerProviderConfig: workspace.task.workerProviderConfig || null,
          judgeProviderConfig: workspace.task.judgeProviderConfig || null,
          // Defaults for runtime-only properties (needed when loading from disk
          // where these don't exist; during runtime the spread above preserves them)
          promptSent: workspace.task.promptSent ?? false,
          pausedFromState: workspace.task.pausedFromState ?? "",
          showerResumePrompt: workspace.task.showerResumePrompt ?? "",
          startedAt: workspace.task.startedAt || null,
          totalPausedMs: workspace.task.totalPausedMs || 0,
          pausedAt: workspace.task.pausedAt || null,
          finishedAt: workspace.task.finishedAt || null,
          rateLimitedUntil: workspace.task.rateLimitedUntil || null,
          // Attached mode (Companion loop) — absent means "standard", never
          // heuristically migrated from old tasks (plan §6.1).
          mode: workspace.task.mode === "attached" ? "attached" : "standard",
          workerWorkspaceId: workspace.task.workerWorkspaceId || "",
          companionRole: workspace.task.companionRole || undefined,
          companionFocus: workspace.task.companionFocus || "",
          contextApprovedAt: workspace.task.contextApprovedAt || undefined,
          autoStartAfterCapture: workspace.task.autoStartAfterCapture || undefined,
        }
      : null,
    // `lastWorkedAt` only — the legacy `lastUsedAt` is deliberately dropped
    // here rather than migrated: it recorded mere navigation as well as work,
    // and the two cannot be told apart after the fact. Carrying it over would
    // show up to 24 hours of false "recently worked" entries after an upgrade
    // (V2 plan, "Datový kontrakt lastWorkedAt"). Normalising drops it from the
    // next state write, so it disappears on its own.
    ...(normalizeIsoTimestamp(workspace.lastWorkedAt)
      ? { lastWorkedAt: normalizeIsoTimestamp(workspace.lastWorkedAt) }
      : {}),
  };
}

/**
 * Ensure child workspaces are positioned right after their parent workspace.
 */
export function groupChildWorkspaces(workspaces: WorkspaceState[]): WorkspaceState[] {
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const children = new Map<string, WorkspaceState[]>(); // parentId -> [child workspaces]
  const roots: WorkspaceState[] = [];

  // Index workspaces by cwd for fast parent lookup via directory path.
  // When multiple workspaces share the same cwd, prefer a same-profile match,
  // so build a Map<cwd, workspace[]> and resolve per-child below.
  const byCwd = new Map<string, WorkspaceState[]>();
  for (const workspace of workspaces) {
    if (!workspace.cwd) continue;
    const norm = workspace.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!byCwd.has(norm)) byCwd.set(norm, []);
    byCwd.get(norm)!.push(workspace);
  }

  // Also index each workspace's gitRoots so worktree children of multi-repo parents can find their parent
  for (const workspace of workspaces) {
    if (!Array.isArray(workspace.gitRoots)) continue;
    for (const root of workspace.gitRoots) {
      if (!root) continue;
      const norm = root.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!byCwd.has(norm)) byCwd.set(norm, []);
      const entry = byCwd.get(norm)!;
      if (!entry.includes(workspace)) entry.push(workspace);
    }
  }

  function findParentByCwd(workspace: WorkspaceState): WorkspaceState | null {
    const cwd = (workspace.cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const marker = "/.strideterm/tree/";
    const idx = cwd.lastIndexOf(marker);
    if (idx < 0) return null;
    const parentCwd = cwd.slice(0, idx);
    const candidates = byCwd.get(parentCwd);
    if (!candidates) return null;
    const childProfile = workspace.profileId || "default";
    // Exclude task workspaces and other worktree children — only real root workspaces can be parents.
    const isEligibleParent = (c: WorkspaceState) =>
      c.id !== workspace.id &&
      c.kind !== "task" &&
      c.kind !== "automation" &&
      !(c.notes || "").startsWith("Worktree of ");
    return (
      candidates.find((c) => isEligibleParent(c) && (c.profileId || "default") === childProfile) ||
      candidates.find((c) => isEligibleParent(c)) ||
      null
    );
  }

  function addChild(parentId: string, workspace: WorkspaceState): void {
    if (!parentId) {
      roots.push(workspace);
      return;
    }
    if (!children.has(parentId)) {
      children.set(parentId, []);
    }
    children.get(parentId)!.push(workspace);
  }

  for (const workspace of workspaces) {
    if (workspace.kind === "jira-board" && workspace.jiraBoard) {
      const parent = byId.get(workspace.jiraBoard.parentWorkspaceId);
      const validParent =
        parent?.kind === "jira" && (parent.profileId || "default") === (workspace.profileId || "default");
      addChild(validParent ? parent!.id : "", workspace);
      continue;
    }

    if ((workspace.notes || "").startsWith("Worktree of ")) {
      const parentName = workspace.name.split(" / ")[0];
      const childProfile = workspace.profileId || "default";
      const parent =
        findParentByCwd(workspace) ||
        workspaces.find(
          (candidate) =>
            candidate.kind !== "group" &&
            candidate.name === parentName &&
            candidate.id !== workspace.id &&
            (candidate.profileId || "default") === childProfile,
        ) ||
        workspaces.find(
          (candidate) => candidate.kind !== "group" && candidate.name === parentName && candidate.id !== workspace.id,
        ) ||
        null;
      addChild(parent?.id || "", workspace);
      continue;
    }

    const reviewProvider = reviewProviderInfo(workspace.review?.provider);
    if (reviewProvider && workspace.review?.checkout?.mode === "managed-worktree") {
      const explicitParent =
        workspace.review.parentWorkspaceId && byId.has(workspace.review.parentWorkspaceId)
          ? workspace.review.parentWorkspaceId
          : "";
      const fallbackParent =
        explicitParent ||
        workspaces.find(
          (candidate) =>
            candidate.kind === reviewProvider.workspaceKind &&
            candidate.id !== workspace.id &&
            (candidate.profileId || "default") === (workspace.profileId || "default"),
        )?.id ||
        "";
      addChild(fallbackParent, workspace);
      continue;
    }

    if (workspace.quickfix?.parentWorkspaceId) {
      // The fallback inbox is the quick fix's own provider's; an unknown provider has none (it used to be Azure DevOps).
      const quickfixInboxKind = reviewProviderInfo(workspace.review?.provider)?.workspaceKind;
      const parentId = byId.has(workspace.quickfix.parentWorkspaceId)
        ? workspace.quickfix.parentWorkspaceId
        : workspaces.find(
            (candidate) =>
              !!quickfixInboxKind &&
              candidate.kind === quickfixInboxKind &&
              candidate.id !== workspace.id &&
              (candidate.profileId || "default") === (workspace.profileId || "default"),
          )?.id || "";
      addChild(parentId, workspace);
      continue;
    }

    if (workspace.task?.parentWorkspaceId) {
      const parentId = byId.has(workspace.task.parentWorkspaceId) ? workspace.task.parentWorkspaceId : "";
      addChild(parentId, workspace);
      continue;
    }

    if (workspace.kind !== "group" && workspace.groupId) {
      const group = byId.get(workspace.groupId);
      if (group?.kind === "group" && (group.profileId || "default") === (workspace.profileId || "default")) {
        addChild(group.id, workspace);
        continue;
      }
    }

    roots.push(workspace);
  }

  const result: WorkspaceState[] = [];
  const appendChildren = (parentId: string): void => {
    const kids = children.get(parentId);
    if (!kids) {
      return;
    }
    for (const child of kids) {
      result.push(child);
      appendChildren(child.id);
    }
    children.delete(parentId);
  };

  for (const workspace of roots) {
    result.push(workspace);
    appendChildren(workspace.id);
  }

  for (const kids of children.values()) {
    result.push(...kids);
  }
  return result;
}

export const GRID_LAYOUT_SLOTS: Record<string, number> = {
  cols: 2,
  rows: 2,
  "top-split": 3,
  "left-split": 3,
  grid: 4,
};
const VALID_GRID_LAYOUTS = new Set(Object.keys(GRID_LAYOUT_SLOTS));

/**
 * Validate and normalise a raw workspaceGrid value.
 * Returns null when the grid is empty, invalid, or all cells are empty.
 * Clears any cell whose workspace no longer exists in the active profile.
 */
export function normalizeWorkspaceGrid(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  grid: any,
  workspaces: WorkspaceState[],
  activeProfileId: string,
): WorkspaceGridState | null {
  if (!grid || typeof grid !== "object") return null;

  const layout = grid.layout as string;
  if (!VALID_GRID_LAYOUTS.has(layout)) return null;

  const slots = GRID_LAYOUT_SLOTS[layout];
  const rawIds: unknown[] = Array.isArray(grid.cellWorkspaceIds) ? grid.cellWorkspaceIds : [];

  const activeProfileWsIds = new Set(
    workspaces.filter((ws) => (ws.profileId || "default") === activeProfileId).map((ws) => ws.id),
  );

  const seen = new Set<string>();
  const cellWorkspaceIds: (string | null)[] = [];

  for (let i = 0; i < slots; i++) {
    const raw = i < rawIds.length ? rawIds[i] : null;
    if (typeof raw === "string" && raw && activeProfileWsIds.has(raw) && !seen.has(raw)) {
      cellWorkspaceIds.push(raw);
      seen.add(raw);
    } else {
      cellWorkspaceIds.push(null);
    }
  }

  if (cellWorkspaceIds.every((id) => id === null)) return null;

  return { layout: layout as WorkspaceGridLayout, cellWorkspaceIds };
}
