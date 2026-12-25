import type { StartReviewAgentPreparation } from "../../../electron/backend/ipc-schemas.js";
import type { SandboxHostCommand } from "../../../electron/shared/sandbox.js";
import type { PanelLaunch } from "../../../electron/shared/types/state.js";
import type { ProviderConfig } from "../../lib/agent-providers.js";

export interface TaskConfig {
  description?: string;
  maxRounds?: number;
  workerPanelId?: string;
  judgePanelId?: string;
}

export interface PanelEntry {
  id: string;
  title: string;
  command: string;
  shell: boolean;
  startup: string;
  launch?: PanelLaunch | null;
  cwd?: string;
}

export interface GitRootEntry {
  childRepos?: string[];
  truncated?: boolean;
}

export type ReviewAgentPreparationSelection = StartReviewAgentPreparation extends infer Request
  ? Request extends object
    ? Omit<Request, "parentWorkspaceId" | "idempotencyKey">
    : never
  : never;

export interface PreparationConnection {
  id: string;
  label?: string;
  enabled?: boolean;
  profileId?: string;
}

export interface WorkspaceDraft {
  id: string;
  name: string;
  icon: string;
  color: string;
  kind: string;
  source: string;
  pluginId: string;
  cwd: string;
  notes: string;
  activePanelId: string;
  panels: PanelEntry[];
  // task-specific
  useWorktree?: boolean;
  worktreeBranch?: string;
  repositoryForWorktree?: string;
  task: TaskConfig;
  workerProvider: ProviderConfig;
  judgeProvider: ProviderConfig;
  workerCommandOverride: boolean;
  judgeCommandOverride: boolean;
  // internal MCP and SSH tools opt-ins (workspace level, desktop-only to change)
  internalMcpEnabled?: boolean;
  sshMcpEnabled?: boolean;
  // Jira issue access is a separate per-workspace grant.
  jiraMcpEnabled?: boolean;
  // GitHub read and write access for agents is another one.
  githubMcpEnabled?: boolean;
  gitlabMcpEnabled?: boolean;
  giteaMcpEnabled?: boolean;
  // Agent isolation (workspace level, desktop-only to change). Its destination rules are not part of the draft:
  // they change through their own handlers, and a saved copy never writes them.
  sandboxEnabled?: boolean;
  sandboxKeychainRead?: boolean;
  sandboxHostCommands?: SandboxHostCommand[];
  sandboxAllowedDomains?: string[];
  sandboxBlockedDomains?: string[];
  // multi-repo
  gitRoots?: string[];
  // review workspace
  review?: { prKey?: string };
  // parent workspace reference (set during submit for task workspaces)
  parentWorkspaceId?: string;
  // index for dynamic property access in backward-compat code
  [key: string]: unknown;
}

export interface ProbeResult {
  isGitRepo?: boolean;
  childRepos?: string[];
  truncated?: boolean;
  prKey?: string;
  [key: string]: unknown;
}

export type PreparationRepository = { key: string; label: string; id?: string; owner?: string; repo?: string };
