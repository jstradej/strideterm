import { PROVIDER_CHOICES, isValidModelId } from "../../electron/shared/agent-provider-catalog.js";
import { parseAgentCommand } from "../../electron/shared/agent-ssh.js";
import type { StartIssueDevelopmentInput } from "../../electron/shared/issue-development.js";
import type { JiraDevelopmentAgent, JiraDevelopmentMode } from "../../electron/shared/jira-development.js";
import type { MetaState } from "../../electron/shared/types/state.js";

type DevelopmentProvider = StartIssueDevelopmentInput["source"]["provider"];
type AgentChoice = JiraDevelopmentAgent | "";
export interface IssueDevelopmentTemplate {
  command?: string;
  title?: string;
  launch?: unknown;
  sshMcpEnabled?: boolean;
}

export interface IssueDevelopmentChoices {
  agent: AgentChoice;
  mode: JiraDevelopmentMode;
  model: string;
  effort: NonNullable<StartIssueDevelopmentInput["effort"]> | "";
  judge: AgentChoice;
  task: string;
}

type DevelopmentApi = {
  isRemote?: boolean;
  startIssueDevelopment?: unknown;
  developmentBatch?: unknown;
  githubQuickFixCreate?: unknown;
  gitlabQuickFixCreate?: unknown;
  gitlabQuickFixListRepos?: unknown;
  giteaRequest?: unknown;
};
type DevelopmentState = { meta?: Pick<MetaState, "capabilities"> } | null | undefined;

export function supportsIssueDevelopment(api: DevelopmentApi | null | undefined, state: DevelopmentState): boolean {
  return (
    typeof api?.startIssueDevelopment === "function" &&
    (!api.isRemote || state?.meta?.capabilities?.issueDevelopment === true)
  );
}

export function supportsDevelopmentBatch(api: DevelopmentApi | null | undefined, state: DevelopmentState): boolean {
  return (
    typeof api?.developmentBatch === "function" &&
    (!api.isRemote || state?.meta?.capabilities?.issueDevelopment === true)
  );
}

export function canStartProviderIssueDevelopment(
  provider: DevelopmentProvider,
  api: DevelopmentApi | null | undefined,
  state: DevelopmentState,
): boolean {
  if (supportsIssueDevelopment(api, state)) return true;
  if (!api || api.isRemote) return false;
  switch (provider) {
    case "github":
      return typeof api.githubQuickFixCreate === "function";
    case "gitlab":
      return typeof api.gitlabQuickFixCreate === "function" && typeof api.gitlabQuickFixListRepos === "function";
    case "gitea":
      return typeof api.giteaRequest === "function";
  }
}

export function issueDevelopmentAgentOptions(templates: readonly IssueDevelopmentTemplate[] = []) {
  const providers: JiraDevelopmentAgent[] = ["claude", "codex", "copilot", "opencode"];
  return providers.flatMap((provider) => {
    const template = templates.find(
      (item) => !item.launch && item.sshMcpEnabled !== true && parseAgentCommand(item.command)?.provider === provider,
    );
    return template ? [{ value: provider, label: template.title || provider }] : [];
  });
}

export function loadIssueDevelopmentChoices(
  key: string,
  templates?: readonly IssueDevelopmentTemplate[],
  fallback?: Partial<IssueDevelopmentChoices>,
) {
  const agents = issueDevelopmentAgentOptions(templates);
  let saved: Partial<IssueDevelopmentChoices> | null = null;
  if (key) {
    try {
      saved = JSON.parse(localStorage.getItem(`strideterm.issue-development.${key}`) || "null");
    } catch {
      // Preferences are optional.
    }
  }
  saved ??= fallback ?? null;
  const agent =
    saved?.agent === "" ? "" : (agents.find(({ value }) => value === saved?.agent) ?? agents[0])?.value || "";
  const provider = PROVIDER_CHOICES.find(({ id }) => id === agent);
  const model =
    saved?.agent === agent && typeof saved?.model === "string" && isValidModelId(saved.model) ? saved.model : "";
  const effort =
    saved?.agent === agent && saved?.effort && provider?.effortLevels.includes(saved.effort) ? saved.effort : "";
  const choices: IssueDevelopmentChoices = {
    agent,
    mode: saved?.mode === "implement" ? "implement" : "analyze",
    model,
    effort,
    judge: agents.find(({ value }) => value === saved?.judge)?.value || "",
    task: "",
  };
  return choices;
}

export function saveIssueDevelopmentChoices(
  key: string,
  { agent, mode, model, effort, judge }: IssueDevelopmentChoices,
) {
  if (!key) return;
  try {
    localStorage.setItem(`strideterm.issue-development.${key}`, JSON.stringify({ agent, mode, model, effort, judge }));
  } catch {
    // The operation can run when storage is unavailable.
  }
}

export function issueDevelopmentAgentInput({ agent, mode, model, effort, judge, task }: IssueDevelopmentChoices) {
  return {
    agent: agent || null,
    ...(agent && { mode }),
    ...(agent && model.trim() && { model: model.trim() }),
    ...(agent && effort && { effort }),
    ...(agent && judge && mode === "implement" && { judge }),
    ...(agent && task.trim() && { task: task.trim() }),
  };
}

export function issueDevelopmentBranchSuffix(number: number, title: string) {
  return [`issue-${number}`, ...(title.toLowerCase().match(/[a-z0-9]+/g) || [])]
    .join("-")
    .slice(0, 64)
    .replace(/-+$/u, "");
}
