import type { AgentCliProvider } from "./agent-ssh.js";
import { detectSandboxAgent } from "./sandbox-eligibility.js";
import type { WorkspaceState, PanelState } from "./types/state.js";

export function panelAgentProvider(workspace: WorkspaceState, panel?: PanelState, topicAgent?: string) {
  const task = workspace.task;
  const role =
    panel && task && panel.id === task.workerPanelId
      ? task.workerProviderConfig
      : panel && task && panel.id === task.judgePanelId
        ? task.judgeProviderConfig
        : undefined;
  const executor = workspace.automation?.executor;
  return (
    role?.providerId ||
    topicAgent ||
    (executor?.type === "agent" && panel?.command !== "__automation-dashboard__" && executor.agent.providerId) ||
    detectSandboxAgent(panel?.launch?.command) ||
    detectSandboxAgent(panel?.command)
  );
}

/** A closed vocabulary for both the native bridge and encrypted desktop hints.
 * Never include a command line, model arguments, title or terminal contents here. */
export interface MobileSessionInfo {
  kind: "terminal" | "ssh" | "agent" | "automation" | "worker" | "judge" | "companion" | "task" | "review";
  provider?: AgentCliProvider;
}

export function mobileSessionInfo(
  workspace: WorkspaceState,
  panel: PanelState,
  signal?: { topicAgent?: string; agentLike?: boolean },
): MobileSessionInfo {
  const agent = panelAgentProvider(workspace, panel, signal?.topicAgent);
  const provider =
    agent === "codex" || agent === "claude" || agent === "copilot" || agent === "gemini" || agent === "opencode"
      ? agent
      : undefined;
  const task = workspace.task;
  function kind(): MobileSessionInfo["kind"] {
    if (task && panel.id === task.workerPanelId) return "worker";
    if (task && panel.id === task.judgePanelId) return task.mode === "attached" ? "companion" : "judge";
    if (workspace.kind === "automation" || workspace.review?.automationRun) return "automation";
    if (panel.launch?.kind === "ssh") return "ssh";
    if (provider || signal?.agentLike) return "agent";
    if (workspace.kind === "task") return "task";
    if (workspace.review) return "review";
    return "terminal";
  }
  return { kind: kind(), ...(provider ? { provider } : {}) };
}
