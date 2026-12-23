/** Portable, credential-free templates for ordinary terminal workspaces. */
export const WORKSPACE_TEMPLATE_VERSION = 1;

export interface WorkspaceTemplatePanel {
  title: string;
  command: string;
  shell?: boolean;
  startup?: string;
}

export interface WorkspaceTemplate {
  version: 1;
  name: string;
  icon: string;
  color: string;
  panels: WorkspaceTemplatePanel[];
  splitLayout: string | null;
  splitViewIds: string[];
  unsupported: string[];
}

export function workspaceTemplateStorageKey(profileId: string, hostId: string): string {
  return `strideterm.workspaceTemplates.v1.${encodeURIComponent(hostId)}.${encodeURIComponent(profileId || "default")}`;
}

export function readWorkspaceTemplates(storage: Pick<Storage, "getItem">, profileId: string, hostId: string): WorkspaceTemplate[] {
  const raw = storage.getItem(workspaceTemplateStorageKey(profileId, hostId));
  if (!raw) return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values.slice(0, 100).flatMap((value) => {
      try { return [parseWorkspaceTemplate(value)]; } catch { return []; }
    });
  } catch { return []; }
}

export function writeWorkspaceTemplates(
  storage: Pick<Storage, "setItem">,
  profileId: string,
  hostId: string,
  templates: WorkspaceTemplate[],
): void {
  storage.setItem(workspaceTemplateStorageKey(profileId, hostId), JSON.stringify(templates.slice(0, 100).map(parseWorkspaceTemplate)));
}

const SECRET_ASSIGNMENT = /\b((?:export\s+)?(?:[A-Z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const URL_CREDENTIALS = /(https?:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi;
const SSH_PATH = /(?:^|\s)(?:ssh|scp|sftp)\s+(?:-[^\s]+\s+)*[^\s]+@[^\s]+/gi;
const SECRET_FLAG = /((?:--?)(?:token|password|passwd|secret|api[-_]?key|private[-_]?key|credential)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const SECRET_QUERY = /([?&](?:access_token|refresh_token|api_key|token|password|secret)=)[^&#\s]+/gi;

/** Redacts common inline credentials while preserving the command for editing. */
export function sanitizeTemplateCommand(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(SECRET_ASSIGNMENT, "$1=<EDIT_ME>")
    .replace(SECRET_FLAG, "$1<EDIT_ME>")
    .replace(SECRET_QUERY, "$1<EDIT_ME>")
    .replace(URL_CREDENTIALS, "$1<EDIT_ME>@")
    .replace(SSH_PATH, "<EDIT_ME>")
    .slice(0, 4000);
}

/** Pick safe, ordinary terminal settings only; never carry cwd, env, URLs or account IDs. */
export function createWorkspaceTemplate(workspace: Record<string, unknown>, name = ""): WorkspaceTemplate {
  const panels = Array.isArray(workspace.panels) ? workspace.panels : [];
  const supportedPanels = panels.filter((panel): panel is Record<string, unknown> => !!panel && typeof panel === "object");
  const unsupported: string[] = [];
  if (workspace.kind !== "terminal" && workspace.kind !== "manual") unsupported.push("Workspace type");
  if (workspace.cwd) unsupported.push("Starting directory (choose one when creating the workspace)");
  if (workspace.connectionId) unsupported.push("Remote connection");
  if (workspace.environment || workspace.env) unsupported.push("Environment variables");
  if (supportedPanels.some((panel) => panel.cwd)) unsupported.push("Tab starting directories");
  if (supportedPanels.some((panel) => panel.launch || panel.sftp)) unsupported.push("Special tab settings");
  if (supportedPanels.some((panel) => typeof panel.command === "string" && /\b(?:ssh|scp|sftp)\s+.*@/i.test(panel.command))) {
    unsupported.push("SSH commands (edit after import)");
  }
  return {
    version: WORKSPACE_TEMPLATE_VERSION,
    name: (name || (typeof workspace.name === "string" ? workspace.name : "Workspace template")).slice(0, 120),
    icon: typeof workspace.icon === "string" ? workspace.icon.slice(0, 16) : "",
    color: typeof workspace.color === "string" && /^#[\da-f]{6}$/i.test(workspace.color) ? workspace.color : "#6b7280",
    panels: supportedPanels.map((panel) => ({
      title: (typeof panel.title === "string" ? panel.title : "Terminal").slice(0, 120),
      command: sanitizeTemplateCommand(panel.command),
      ...(typeof panel.shell === "boolean" ? { shell: panel.shell } : {}),
      ...(typeof panel.startup === "string" ? { startup: sanitizeTemplateCommand(panel.startup) } : {}),
    })),
    splitLayout: typeof workspace.splitLayout === "string" ? workspace.splitLayout : null,
    splitViewIds: Array.isArray(workspace.splitViewIds)
      ? workspace.splitViewIds.flatMap((id) => {
          if (typeof id !== "string") return [];
          const panelIndex = supportedPanels.findIndex((panel) => id.endsWith(`:${String(panel.id)}`));
          return panelIndex < 0 ? [] : [`tab:${panelIndex}`];
        }).slice(0, 8)
      : [],
    unsupported,
  };
}

/** Reject malformed imports and re-run the credential scrubber at the trust boundary. */
export function parseWorkspaceTemplate(input: unknown): WorkspaceTemplate {
  const value = typeof input === "string" ? JSON.parse(input) : input;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace template");
  const record = value as Record<string, unknown>;
  if (record.version !== WORKSPACE_TEMPLATE_VERSION || !Array.isArray(record.panels) || record.panels.length > 32) {
    throw new Error("Unsupported workspace template format");
  }
  const safe = createWorkspaceTemplate({
    name: record.name,
    icon: record.icon,
    color: record.color,
    panels: record.panels,
    splitLayout: record.splitLayout,
    splitViewIds: record.splitViewIds,
  });
  return { ...safe, unsupported: Array.isArray(record.unsupported) ? record.unsupported.filter((item): item is string => typeof item === "string").slice(0, 20) : [] };
}
