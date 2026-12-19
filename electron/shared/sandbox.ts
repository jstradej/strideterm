// Dependency-free pieces of the agent sandbox shared by the runtime and the renderer.

/** The `@anthropic-ai/sandbox-runtime` release strIDEterm was built and checked against. */
export const SANDBOX_SRT_VERSION = "0.0.83";

/** Hostname the sandbox uses for the strIDEterm gateway; the sandbox proxy routes it to the host. */
export const SANDBOX_GATEWAY_HOST = "gateway.strideterm.internal";

export type SandboxPrerequisiteId = "wsl" | "node" | "srt" | "bubblewrap" | "socat" | "ripgrep" | "seatbelt";

export interface SandboxPrerequisite {
  id: SandboxPrerequisiteId;
  label: string;
  ok: boolean;
  /** strIDEterm can install it after the user confirms. */
  installable: boolean;
  detail?: string;
}

/** Agent CLIs strIDEterm can run in isolation; the probe looks for each of them where the sandbox runs. */
export const SANDBOX_AGENT_IDS = ["claude", "codex", "copilot", "opencode", "gemini"] as const;

export interface SandboxAgentStatus {
  id: string;
  /** The CLI is installed where the sandbox runs (on Windows: inside WSL, not just on Windows). */
  ok: boolean;
  /** Windows: only the Windows install was found (a shim under /mnt), which the sandbox cannot run. */
  windowsOnly?: boolean;
  detail?: string;
}

export interface SandboxStatus {
  platform: "linux" | "darwin" | "win32";
  /** Every prerequisite is present, so a sandboxed tab can start. */
  ready: boolean;
  prerequisites: SandboxPrerequisite[];
  /** Plain statements the UI shows next to the switch (what is and is not protected, platform limits). */
  notes: string[];
  /** Whether MCP tools, hooks and registries can reach the host gateway from the sandbox. */
  gateway: "available" | "unavailable";
  gatewayDetail?: string;
  /** Agent CLIs found where the sandbox runs. Informational: they never affect `ready`. Empty when the host is not reachable. */
  agents: SandboxAgentStatus[];
  /** Windows: the distro's home folder as Windows reaches it (`\\wsl.localhost\<distro>\home\<user>`). */
  wslHome?: string;
}

export interface SandboxDeniedRequest {
  id: string;
  workspaceId: string;
  sessionId: string;
  host: string;
  port: number | null;
  /** Epoch milliseconds of the first request. */
  at: number;
  /** Time the launcher stops waiting for this decision, in epoch milliseconds. */
  deadlineAt?: number;
  /** pending: the sandbox is still waiting for an answer. */
  state: "pending" | "allowed" | "denied" | "expired";
}

export const SANDBOX_MAX_WORKSPACE_DOMAINS = 100;

/** A destination as the allow and block lists spell it: the port only when it is not the scheme's default. */
export function sandboxDestination(request: Pick<SandboxDeniedRequest, "host" | "port">): string {
  return request.port && request.port !== 443 && request.port !== 80 ? `${request.host}:${request.port}` : request.host;
}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN_RE = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})+(?::[0-9]{1,5})?$`);

/**
 * One allowed destination as `host`, `*.host` or either with `:port`. A bare `*`, a single label
 * and IP literals are refused: the allowlist names services, never "everything" or a machine.
 */
export function normalizeSandboxDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 253 || !DOMAIN_RE.test(value)) return null;
  const hostPart = value.replace(/:[0-9]+$/u, "");
  if (/^[0-9.]+$/u.test(hostPart)) return null;
  if (hostPart.startsWith("*.") && hostPart.slice(2).split(".").length < 2) return null;
  const port = /:([0-9]+)$/u.exec(value)?.[1];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return value;
}

export function normalizeSandboxDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const domain = normalizeSandboxDomain(item);
    if (domain && !out.includes(domain)) out.push(domain);
    if (out.length >= SANDBOX_MAX_WORKSPACE_DOMAINS) break;
  }
  return out;
}

/**
 * A command an isolated workspace may run OUTSIDE its sandbox, on the host (see `host-commands.ts`): the agent types
 * `name`, the host runs `program` with `fixedArgs` first and the agent's arguments after, and the agent gets only what
 * it prints. Desktop-only configuration; tasks and automations of the workspace carry the same list.
 */
export interface SandboxHostCommand {
  /** What the agent types inside the sandbox. */
  name: string;
  /** An absolute host path, or a bare name resolved on the host's PATH. */
  program: string;
  /** Arguments always placed before the agent's own (a script path for an interpreter). */
  fixedArgs: string[];
  /** Each entry is a space-separated token sequence; a run is refused when it appears in the agent's arguments. */
  blockedArgs: string[];
}

export const SANDBOX_MAX_HOST_COMMANDS = 20;
export const SANDBOX_HOST_COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
/** `node` is taken by the WSL shim in the same folder; the rest would make the sandbox meaningless if shadowed. */
export const SANDBOX_HOST_COMMAND_RESERVED_NAMES: readonly string[] = [
  "node",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "env",
  "sudo",
  "su",
  "git",
  "ssh",
  "scp",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "osascript",
  "pwsh",
  "powershell",
  "cmd",
];
/** Programs that start other programs: whatever fixed arguments they get, the agent's arguments decide what runs. */
const LAUNCHER_RE =
  /^(?:env|xargs|sudo|su|doas|runas|cmd|start|wsl|wscript|cscript|nohup|timeout|nice|ionice|stdbuf|chroot|setsid|script|watch|open|osascript|powershell|pwsh|bash|sh|zsh|fish|dash|ksh|csh|tcsh)$/u;
/** Programs that run a script they are given: they need a fixed script, or an agent could run anything on the host. */
const INTERPRETER_RE =
  /^(?:node|nodejs|python[0-9.]*|py|pythonw|ruby|perl|php|bun|deno|lua|awk|gawk|rscript|tclsh|java|npx)$/u;
const MAX_HOST_COMMAND_ARGS = 50;
const MAX_HOST_COMMAND_ARG_LENGTH = 4096;
const MAX_HOST_COMMAND_PROGRAM_LENGTH = 1024;

interface SandboxTreeNode {
  id: string;
  kind?: string;
  profileId?: string;
  task?: { parentWorkspaceId?: string } | null;
  automation?: { parentWorkspaceId?: string } | null;
  review?: { parentWorkspaceId?: string } | null;
  quickfix?: { parentWorkspaceId?: string } | null;
}

/** The saved workspace a task, automation (and with `reviews` a review or new-branch workspace) came from. */
export function sandboxParentId(workspace: SandboxTreeNode, reviews: boolean): string | undefined {
  if (workspace.kind === "task") return workspace.task?.parentWorkspaceId || undefined;
  if (workspace.kind === "automation") return workspace.automation?.parentWorkspaceId || undefined;
  if (!reviews) return undefined;
  return workspace.review?.parentWorkspaceId || workspace.quickfix?.parentWorkspaceId || undefined;
}

/**
 * Every workspace below `rootId`, transitively. A child counts only when it is on the same profile as the parent it
 * names: profiles share one state file, and a lookup by parent filters by profile first.
 */
export function sandboxDescendants<T extends SandboxTreeNode>(
  workspaces: readonly T[],
  rootId: string,
  options: { reviews: boolean },
): T[] {
  const byId = new Map(workspaces.map((item) => [item.id, item] as const));
  const below = new Set<string>([rootId]);
  const out: T[] = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const child of workspaces) {
      if (below.has(child.id)) continue;
      const parentId = sandboxParentId(child, options.reviews);
      if (!parentId || !below.has(parentId)) continue;
      const parent = byId.get(parentId);
      if ((parent?.profileId || "default") !== (child.profileId || "default")) continue;
      below.add(child.id);
      out.push(child);
      grew = true;
    }
  }
  return out;
}

/** The program's file name, lower case, without `.exe`: what decides whether it is an interpreter. */
export function hostProgramName(program: string): string {
  return (program.split(/[\\/]/u).pop() || "").toLowerCase().replace(/\.exe$/u, "");
}

/** True when the program runs a script it is given (the first fixed argument must then be that script). */
export function isHostInterpreter(program: string): boolean {
  return INTERPRETER_RE.test(hostProgramName(program.trim()));
}

/** `config   show ` → `config show`; empty when nothing is left. */
export function normalizeBlockedSequence(raw: string): string {
  return raw.trim().split(/\s+/u).filter(Boolean).join(" ");
}

/** True when the token sequence appears contiguously anywhere in `args`. */
export function containsArgSequence(args: readonly string[], sequence: string): boolean {
  const tokens = sequence.split(" ").filter(Boolean);
  if (!tokens.length || tokens.length > args.length) return false;
  for (let start = 0; start + tokens.length <= args.length; start += 1) {
    if (tokens.every((token, offset) => args[start + offset] === token)) return true;
  }
  return false;
}

/** The first blocked sequence the arguments contain, or null. */
export function findBlockedArgs(args: readonly string[], blocked: readonly string[]): string | null {
  return blocked.find((sequence) => containsArgSequence(args, sequence)) ?? null;
}

/**
 * Why one host command cannot be saved, or null. With `platform` set the checks that depend on it run too (Windows
 * cannot start a `.cmd` or `.bat` without a shell, and the arguments are the agent's); without it only the checks
 * every platform shares do, which is what loading state uses.
 */
export function validateSandboxHostCommand(entry: unknown, platform?: string): string | null {
  if (!entry || typeof entry !== "object") return "A host command is malformed.";
  const { name, program, fixedArgs, blockedArgs } = entry as Record<string, unknown>;
  if (typeof name !== "string" || !SANDBOX_HOST_COMMAND_NAME_RE.test(name)) {
    return "A host command name starts with a letter or digit and uses only letters, digits, dot, dash and underscore (64 at most).";
  }
  if (SANDBOX_HOST_COMMAND_RESERVED_NAMES.includes(name.toLowerCase())) {
    return `"${name}" cannot be a host command name: it would shadow a tool the isolated agent relies on. Pick another name.`;
  }
  const label = `Host command "${name}"`;
  if (typeof program !== "string" || !program.trim() || /[\0\r\n]/u.test(program)) {
    return `${label} needs a program: an absolute path, or a name on your PATH.`;
  }
  if (program.length > MAX_HOST_COMMAND_PROGRAM_LENGTH) return `${label}: the program path is too long.`;
  if (!Array.isArray(fixedArgs) || !Array.isArray(blockedArgs)) return `${label} is malformed.`;
  if (fixedArgs.length > MAX_HOST_COMMAND_ARGS || blockedArgs.length > MAX_HOST_COMMAND_ARGS) {
    return `${label}: at most ${MAX_HOST_COMMAND_ARGS} fixed and ${MAX_HOST_COMMAND_ARGS} blocked arguments.`;
  }
  for (const arg of fixedArgs) {
    if (typeof arg !== "string" || arg.length > MAX_HOST_COMMAND_ARG_LENGTH || arg.includes("\0")) {
      return `${label}: a fixed argument is not valid text.`;
    }
  }
  for (const blocked of blockedArgs) {
    if (
      typeof blocked !== "string" ||
      blocked.length > 256 ||
      blocked.includes("\0") ||
      !normalizeBlockedSequence(blocked)
    ) {
      return `${label}: a blocked argument is empty or not valid text.`;
    }
  }
  const trimmed = program.trim();
  const programName = hostProgramName(trimmed);
  if (LAUNCHER_RE.test(programName)) {
    return `${label}: ${programName} starts other programs, so the agent's arguments would decide what runs on this machine. Point it at a wrapper executable of your own instead.`;
  }
  if (isHostInterpreter(trimmed)) {
    const first = (fixedArgs as string[])[0];
    if (!first?.trim() || first.startsWith("-") || (platform === "win32" && first.startsWith("/"))) {
      return `${label} runs an interpreter (${programName}): the first fixed argument must be the path of a script, not an option. Otherwise the agent could run anything on this machine. For java -jar, point at a wrapper executable instead.`;
    }
  }
  // A blocked sequence inside the fixed arguments alone would refuse every run.
  for (const blocked of blockedArgs as string[]) {
    if (containsArgSequence(fixedArgs as string[], normalizeBlockedSequence(blocked))) {
      return `${label}: the blocked arguments "${normalizeBlockedSequence(blocked)}" are already among its fixed arguments, so every run would be refused.`;
    }
  }
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(trimmed)) {
    return `${label}: Windows cannot start a .cmd or .bat file without a shell, and the arguments come from the agent. Point it at the real .exe instead (for example node.exe with the script path as a fixed argument).`;
  }
  return null;
}

/** Why a whole list cannot be saved (an entry, a duplicate name, too many), or null. */
export function validateSandboxHostCommands(list: unknown, platform?: string): string | null {
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) return "The host commands are malformed.";
  if (list.length > SANDBOX_MAX_HOST_COMMANDS) {
    return `A workspace can have at most ${SANDBOX_MAX_HOST_COMMANDS} host commands.`;
  }
  const seen = new Set<string>();
  for (const entry of list) {
    const problem = validateSandboxHostCommand(entry, platform);
    if (problem) return problem;
    const name = (entry as SandboxHostCommand).name;
    if (seen.has(name)) return `Host command "${name}" is listed twice.`;
    seen.add(name);
  }
  return null;
}

/** A row the user added and left empty: it is dropped when saving, not reported. */
export function isBlankSandboxHostCommand(entry: SandboxHostCommand): boolean {
  return !entry.name.trim() && !entry.program.trim() && !entry.fixedArgs.length && !entry.blockedArgs.length;
}

/** An independent copy, for a task, automation or worktree that carries its workspace's list. */
export function cloneSandboxHostCommands(list: readonly SandboxHostCommand[] | undefined): SandboxHostCommand[] {
  return (list ?? []).map((item) => ({
    ...item,
    fixedArgs: [...item.fixedArgs],
    blockedArgs: [...item.blockedArgs],
  }));
}

/** The valid entries of stored data, normalized and de-duplicated by name. Never invents an entry. */
export function normalizeSandboxHostCommands(raw: unknown): SandboxHostCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: SandboxHostCommand[] = [];
  for (const item of raw) {
    if (validateSandboxHostCommand(item)) continue;
    const entry = item as SandboxHostCommand;
    if (out.some((existing) => existing.name === entry.name)) continue;
    out.push({
      name: entry.name,
      program: entry.program.trim(),
      fixedArgs: [...entry.fixedArgs],
      blockedArgs: entry.blockedArgs.map(normalizeBlockedSequence),
    });
    if (out.length >= SANDBOX_MAX_HOST_COMMANDS) break;
  }
  return out;
}

/** Text the UI uses everywhere a tab or workspace is described as isolated. It never says "safe". */
export const SANDBOX_LABEL = "isolated";

export const SANDBOX_NOT_PROTECTED = [
  "The workspace contents: the agent can read and change them and sends them to its model.",
  "The agent's own sign-in to its model: it is shared with the host and the agent can read it.",
  "Traffic to the model: it is an allowed channel out.",
  "The system kernel: this is process isolation, not a virtual machine.",
] as const;

/** Shown beside `SANDBOX_NOT_PROTECTED` when the workspace lists at least one host command. */
export const SANDBOX_HOST_COMMANDS_NOT_PROTECTED = "Host commands: they run outside isolation with your full rights.";

export interface SandboxInstallResult {
  status: SandboxStatus;
  /** What strIDEterm ran and what it printed, for the user to read. */
  log: string[];
  /** Commands the user must run by hand when a step needed a password or failed. */
  manual: string[];
  failed: boolean;
}

export interface SandboxDecisionPayload {
  requestId: string;
  allow: boolean;
  /** Keep the answer for the workspace: the destination joins its allowed list (`allow`) or its blocked list. */
  remember?: boolean;
}

/** What a workspace does with a destination: let it through, refuse it without asking, or ask each time. */
export type SandboxDestinationRule = "allow" | "block" | "ask";

export interface SandboxDestinationEntry {
  destination: string;
  rule: SandboxDestinationRule;
  /** Times an isolated tab asked about it since the app started; null when it never did (an allowed host never asks). */
  count: number | null;
  lastAt: number | null;
  /** A tab is waiting for the user's answer. */
  pending: boolean;
}

export interface SandboxDestinationRuleRequest {
  workspaceId: string;
  destination: string;
  rule: SandboxDestinationRule;
}

export interface SandboxDecisionResult {
  ok: boolean;
  /** The allowlist entry that was added, or empty. */
  remembered: string;
}
