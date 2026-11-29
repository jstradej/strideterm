import { getProvider, getProviderChoices } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import type { PanelState } from "../shared/types/state.js";
import type { TaskState } from "../shared/types/task.js";

export type TaskAgentRole = "worker" | "judge";

type ProviderConfigWithExtra = ParsedProviderConfig & { extra?: Record<string, unknown> };

/**
 * Points a task's Worker or Judge at another agent: the stored provider config and the panel's command, title
 * and launch. Running processes are untouched, so a session started earlier keeps the old agent until it is
 * restarted. Mutates `workspace` in place, so call it on a `store.mutate` draft.
 */
export function swapTaskAgent(
  workspace: { panels: PanelState[]; task: TaskState | null },
  role: TaskAgentRole,
  config: ProviderConfigWithExtra,
): void {
  const task = workspace.task;
  const panel = workspace.panels.find(
    (item) => item.id === (role === "worker" ? task?.workerPanelId : task?.judgePanelId),
  );
  if (!task || !panel) throw new Error("The task panels are unavailable");
  const provider = getProvider(config.providerId);
  const stored = structuredClone(config) as TaskState["workerProviderConfig"];
  if (role === "worker") task.workerProviderConfig = stored;
  else task.judgeProviderConfig = stored;
  panel.command = provider.buildCommand({
    ...config,
    role,
    skipPermissions:
      config.skipPermissions ??
      (provider.constructor as unknown as { defaultSkipPermissions?: boolean }).defaultSkipPermissions ??
      false,
  });
  panel.launch = null;
  panel.shell = true;
  const name = getProviderChoices().find((choice) => choice.id === config.providerId)?.name || config.providerId;
  panel.title = `${role === "worker" ? "Worker" : "Judge"} (${name} ${config.model})`;
}
