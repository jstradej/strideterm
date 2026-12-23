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

export function readWorkspaceTemplates(
  storage: Pick<Storage, "getItem">,
  profileId: string,
  hostId: string,
): WorkspaceTemplate[] {
  try {
    const raw = storage.getItem(workspaceTemplateStorageKey(profileId, hostId));
    if (!raw) return [];
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values.slice(0, 100).flatMap((value) => {
      try {
        return [parseWorkspaceTemplate(value)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

export function writeWorkspaceTemplates(
  storage: Pick<Storage, "setItem">,
  profileId: string,
  hostId: string,
  templates: WorkspaceTemplate[],
): void {
  if (templates.length > 100) throw new Error("Delete a template before saving another one. The limit is 100.");
  storage.setItem(
    workspaceTemplateStorageKey(profileId, hostId),
    JSON.stringify(templates.map(parseWorkspaceTemplate)),
  );
}

const omitted = {
  cwd: "Starting directory (choose one when creating the workspace)",
  panel: "Tab starting directories",
  env: "Environment variables",
  connection: "Remote connection",
  special: "SSH, hosted or custom launch settings",
  command: "Private or unsupported commands (re-enter them if needed)",
  layout: "Unsupported split layout",
};
const layouts = new Map([
  ["cols", 2],
  ["rows", 2],
  ["grid", 4],
  ["left-split", 3],
  ["top-split", 3],
]);
const sensitive =
  /(?:password|passwd|token|secret|private[-_ ]?key|api[-_ ]?key|credentials?|authorization|bearer\s|cookie\s*[:=]|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)|-----BEGIN|[a-z]+:\/\/[^\s/]*@)/i;
function label(value: unknown, fallback: string) {
  if (typeof value !== "string" || sensitive.test(value)) return fallback;
  return (
    value
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
      .trim()
      .slice(0, 120) || fallback
  );
}

/** Omit a risky command in full. Partial replacement can turn it into a different shell command. */
export function sanitizeTemplateCommand(value: unknown): string {
  if (typeof value !== "string" || value.length > 4000 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)) return "";
  const command = value.trim();
  if (
    !command ||
    sensitive.test(command) ||
    /(?:^|\s)(?:ssh|scp|sftp|sshpass|curl|wget|env|export|set|setx|login|--resume|resume|--auth|--user|-[up])(?:\s|=|$)/i.test(
      command,
    ) ||
    /(?:^|\s)[\w.-]+=|(?:^|\s)(?:~?\/|[a-z]:\\)|[?&#]|[\w.-]+@[\w.-]+:|\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/i.test(
      command,
    )
  )
    return "";
  if (command.startsWith("__") && command !== "__files__") return "";
  if (/^https?:\/\//i.test(command)) {
    try {
      const url = new URL(command);
      if (url.username || url.password || url.search || url.hash) return "";
    } catch {
      return "";
    }
  }
  return command;
}

function cleanTemplate(record: Record<string, unknown>, portable: boolean): WorkspaceTemplate {
  if (!Array.isArray(record.panels) || record.panels.length > 32)
    throw new Error("Unsupported workspace template format");
  const warnings = new Set<string>();
  if (portable && Array.isArray(record.unsupported))
    for (const item of Object.values(omitted)) if (record.unsupported.includes(item)) warnings.add(item);
  if (record.cwd) warnings.add(omitted.cwd);
  if (record.connectionId) warnings.add(omitted.connection);
  if (record.environment || record.env) warnings.add(omitted.env);
  const references = new Map<string, string>();
  const panels = record.panels.map((raw: unknown, index: number) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid template tab.");
    const panel = raw as Record<string, unknown>;
    if (typeof panel.command !== "string") throw new Error("Invalid template tab command.");
    if (panel.cwd) warnings.add(omitted.panel);
    const special = panel.launch || panel.sftp || panel.hostedBy;
    if (special) warnings.add(omitted.special);
    const command = special ? "" : sanitizeTemplateCommand(panel.command);
    if (panel.command && !command) warnings.add(omitted.command);
    const ref = "tab:" + index;
    if (portable) references.set(ref, ref);
    else if (typeof panel.id === "string") {
      const prefix = command === "__files__" ? "files" : /^https?:\/\//i.test(command) ? "browser" : record.id;
      references.set(prefix + ":" + panel.id, ref);
    }
    return {
      title: label(panel.title, "Terminal"),
      command,
      ...(typeof panel.shell === "boolean" ? { shell: panel.shell } : {}),
      ...(panel.startup === "default" || panel.startup === "manual" ? { startup: panel.startup } : {}),
    };
  });
  const split = Array.isArray(record.splitViewIds)
    ? [...new Set(record.splitViewIds.flatMap((id) => references.get(id) ?? []))]
    : [];
  const layout =
    typeof record.splitLayout === "string" && layouts.get(record.splitLayout) === split.length
      ? record.splitLayout
      : null;
  if (record.splitLayout && !layout) warnings.add(omitted.layout);
  return {
    version: WORKSPACE_TEMPLATE_VERSION,
    name: label(record.name, "Workspace template"),
    icon: label(record.icon, "").slice(0, 16),
    color: typeof record.color === "string" && /^#[\da-f]{6}$/i.test(record.color) ? record.color : "#6b7280",
    panels,
    splitLayout: layout,
    splitViewIds: layout ? split : [],
    unsupported: [...warnings],
  };
}

export function createWorkspaceTemplate(workspace: Record<string, unknown>, name = ""): WorkspaceTemplate {
  return cleanTemplate({ ...workspace, name: name || workspace.name }, false);
}

export function parseWorkspaceTemplate(input: unknown): WorkspaceTemplate {
  const value = typeof input === "string" ? JSON.parse(input) : input;
  if (!value || typeof value !== "object" || value.version !== WORKSPACE_TEMPLATE_VERSION)
    throw new Error("Unsupported workspace template format");
  return cleanTemplate(value, true);
}
