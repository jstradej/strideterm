import { computed, getCurrentScope, nextTick, onScopeDispose, ref, watch } from "vue";
import { PROVIDER_CHOICES, isValidModelId } from "../../../../../electron/shared/agent-provider-catalog.js";
import {
  JIRA_DEVELOPMENT_DEFAULT_MODE,
  OPERATION_KIND_JIRA_DEVELOPMENT,
  jiraDevelopmentTask,
  type JiraDevelopmentMode,
  jiraIssueFilePath,
  type JiraDevelopmentAgent,
  type StartJiraDevelopmentInput,
} from "../../../../../electron/shared/jira-development.js";
import { MAX_BATCH_SIZE } from "../../../../../electron/shared/issue-development.js";
import {
  REVIEW_PROVIDERS,
  assertNever,
  providerFromWorkspaceKind,
  type ReviewWorkspaceKind,
} from "../../../../../electron/shared/review-providers.js";
import type { OperationFinished } from "../../../../../electron/shared/operation-events.js";
import { openPathInFilesTab } from "../../../../app/open-in-files-tab.js";
import { userFacingMessage } from "../../../../lib/error-message.js";
import {
  issueDevelopmentAgentOptions,
  loadIssueDevelopmentChoices,
  saveIssueDevelopmentChoices,
  type IssueDevelopmentChoices,
} from "../../../../lib/issue-development.js";
import { useNotificationStore } from "../../../../stores/notifications.js";
import { type TaskRepo, type TaskProject, type TaskConnection, type JiraIssue } from "./jira-pane-types.js";
import type { JiraPaneContext } from "./jira-pane-context.js";
import { jiraBranchName, jiraIssueProjectKey } from "../jira-branch-name.js";

const TARGET_KEY_PREFIX = "strideterm.jira.branchTarget.";
const AGENT_KEY = "strideterm.jira.developmentAgent";
const AGENT_MODEL_KEY_PREFIX = "strideterm.jira.developmentModel.";
const AGENT_PROVIDERS: readonly JiraDevelopmentAgent[] = ["claude", "codex", "copilot", "opencode"];

/** Workspace-kind vocabulary (`azure`); a new review provider kind fails typecheck at every switch below. */
type BranchProvider = ReviewWorkspaceKind;

/** Registry entry of a branch provider (workspace-kind vocabulary); an unknown kind is an error, never Azure. */
function registryInfoOf(kind: BranchProvider) {
  const id = providerFromWorkspaceKind(kind);
  if (!id) throw new Error(`Unknown review provider: ${String(kind)}`);
  return REVIEW_PROVIDERS[id];
}

type BranchTarget = {
  connectionKey: string;
  projectId?: string;
  repoId: string;
  baseBranch: string;
};

// Workspace-kind vocabulary (`azure`), so the label comes from the registry entry of the matching provider.
const PROVIDER_LABEL: Record<BranchProvider, string> = {
  azure: REVIEW_PROVIDERS["azure-devops"].label,
  github: REVIEW_PROVIDERS.github.label,
  gitlab: REVIEW_PROVIDERS.gitlab.label,
  gitea: REVIEW_PROVIDERS.gitea.label,
};

/** The start-development target of the picked repository; each provider names its repository differently. */
function buildStartTarget(
  connection: { provider: BranchProvider; id: string },
  repo: TaskRepo,
  fields: { baseBranch: string; newBranchName: string; projectName: string; repoId: string; initialCommit?: true },
): StartJiraDevelopmentInput["target"] {
  const { baseBranch, newBranchName } = fields;
  const first = fields.initialCommit ? { initialCommit: true as const } : {};
  switch (connection.provider) {
    case "azure":
      return {
        provider: "azure",
        connectionId: connection.id,
        projectName: fields.projectName,
        repositoryId: fields.repoId,
        repositoryName: repo.name,
        remoteUrl: repo.remoteUrl || "",
        baseBranch,
        newBranchName,
        ...first,
      };
    case "gitea":
      return {
        provider: "gitea",
        connectionId: connection.id,
        repository: repo.fullName || repo.name,
        remoteUrl: repo.remoteUrl || "",
        baseBranch,
        newBranchName,
        ...first,
      };
    case "gitlab":
      return {
        provider: "gitlab",
        connectionId: connection.id,
        projectId: String(fields.repoId),
        projectPath: repo.fullName || repo.name,
        remoteUrl: repo.remoteUrl || "",
        baseBranch,
        newBranchName,
        ...first,
      };
    case "github":
      return {
        provider: "github",
        connectionId: connection.id,
        owner: repo.owner || "",
        repo: repo.name,
        remoteUrl: repo.remoteUrl || "",
        baseBranch,
        newBranchName,
        ...first,
      };
    default:
      return assertNever(connection.provider, "Unhandled review provider");
  }
}

function targetStorageKey(jiraConnectionId: string, projectKey: string) {
  return `${TARGET_KEY_PREFIX}${jiraConnectionId}.${projectKey.toUpperCase()}`;
}

function rememberedTarget(jiraConnectionId: string, projectKey: string): BranchTarget | null {
  try {
    const raw = window.localStorage.getItem(targetStorageKey(jiraConnectionId, projectKey));
    const value = raw ? (JSON.parse(raw) as Partial<BranchTarget>) : null;
    return value?.connectionKey && value.repoId && value.baseBranch ? (value as BranchTarget) : null;
  } catch {
    return null;
  }
}

function rememberedAgent(): JiraDevelopmentAgent | "" | null {
  try {
    const value = window.localStorage.getItem(AGENT_KEY);
    return value === "" || (AGENT_PROVIDERS as readonly string[]).includes(value || "")
      ? (value as JiraDevelopmentAgent | "")
      : null;
  } catch {
    return null;
  }
}

function rememberAgent(agent: JiraDevelopmentAgent | "") {
  try {
    window.localStorage.setItem(AGENT_KEY, agent);
  } catch {
    // The agent choice is a convenience; the dialog falls back to the first installed agent.
  }
}

type AgentModelChoice = { model: string; effort: string };

function rememberedModel(agent: JiraDevelopmentAgent): AgentModelChoice {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(`${AGENT_MODEL_KEY_PREFIX}${agent}`) || "null",
    ) as Partial<AgentModelChoice> | null;
    return { model: String(value?.model || ""), effort: String(value?.effort || "") };
  } catch {
    return { model: "", effort: "" };
  }
}

function rememberModel(agent: JiraDevelopmentAgent, choice: AgentModelChoice) {
  try {
    window.localStorage.setItem(`${AGENT_MODEL_KEY_PREFIX}${agent}`, JSON.stringify(choice));
  } catch {
    // Like the agent choice: a convenience, the dialog falls back to the template's own model.
  }
}

function rememberTarget(jiraConnectionId: string, projectKey: string, target: BranchTarget) {
  try {
    window.localStorage.setItem(targetStorageKey(jiraConnectionId, projectKey), JSON.stringify(target));
  } catch {
    // Remembering the last target is a convenience; the branch workspace is created either way.
  }
}

export function useJiraBranchStart(ctx: JiraPaneContext) {
  const { beginBusy, dynamicApi, isBusy, reportFailure, savedRepoBinding, selected, store, branchDialogOpen } = ctx;
  const branchConnectionKey = ref("");
  const branchProjectId = ref("");
  const branchProjectName = ref("");
  const branchRepoId = ref("");
  const branchRepos = ref<TaskRepo[]>([]);
  const branchProjects = ref<TaskProject[]>([]);
  const branchBases = ref<string[]>([]);
  const branchBase = ref("");
  const branchName = ref("");
  /** The branch list of the picked repository loaded without error; a failed load is never read as "empty". */
  const branchesLoaded = ref(false);
  /** Name of the first branch of an empty repository; it is both the base and the new branch. */
  const initialBranch = ref("");
  let branchNameDefault = "";
  const branchError = ref("");
  const repoPreferenceNotice = ref("");
  const branchProjectsLoading = ref(false);
  const branchReposLoading = ref(false);
  const branchReposPartial = ref(false);
  const branchRepoSearch = ref("");
  const branchBasesLoading = ref(false);
  const branchAgent = ref<JiraDevelopmentAgent | "">("");
  const branchJudge = ref<JiraDevelopmentAgent | "">("");
  const branchBatchIssues = ref<JiraIssue[]>([]);
  const branchBatchTask = ref("");
  const branchBatchSubmitting = ref(false);
  const branchModel = ref("");
  const branchEffort = ref("");
  const branchAgentChoice = computed(() => PROVIDER_CHOICES.find((choice) => choice.id === branchAgent.value));
  /** "" keeps whatever the agent's tab template sets; the list is a suggestion, any model id can be typed. */
  const branchModelChoices = computed(() =>
    (branchAgentChoice.value?.models || []).filter((model) => model.id && model.id !== "default"),
  );
  const branchEffortOptions = computed(() =>
    branchAgentChoice.value?.effortLevels.length
      ? [
          { value: "", label: "Template default" },
          ...branchAgentChoice.value.effortLevels.map((level) => ({ value: level, label: level })),
        ]
      : [],
  );
  watch(
    branchAgent,
    (agent) => {
      const remembered = agent ? rememberedModel(agent) : { model: "", effort: "" };
      branchModel.value = remembered.model;
      branchEffort.value = branchEffortOptions.value.some((option) => option.value === remembered.effort)
        ? remembered.effort
        : "";
    },
    { immediate: true, flush: "sync" },
  );
  const branchMode = ref<JiraDevelopmentMode>(JIRA_DEVELOPMENT_DEFAULT_MODE);
  // One text per mode, so switching tabs keeps what the user wrote in the other.
  const branchTasks = ref<Record<JiraDevelopmentMode, string>>({ analyze: "", implement: "" });
  const branchTaskDefaults: Record<JiraDevelopmentMode, string> = { analyze: "", implement: "" };
  const branchTask = computed({
    get: () => branchTasks.value[branchMode.value],
    set: (value: string) => {
      branchTasks.value[branchMode.value] = value;
    },
  });
  let projectsRequest = 0;
  let reposRequest = 0;
  let basesRequest = 0;

  const branchConnections = computed(() => {
    const integrations = (
      store.payload as
        | {
            appState?: {
              settings?: {
                integrations?: {
                  azureDevops?: { connections?: TaskConnection[] };
                  github?: { connections?: TaskConnection[] };
                  gitlab?: { connections?: TaskConnection[] };
                  gitea?: { connections?: TaskConnection[] };
                };
              };
            };
          }
        | undefined
    )?.appState?.settings?.integrations;
    const own = (list: TaskConnection[] | undefined, provider: BranchProvider) =>
      (list || [])
        .filter((item) => item.enabled !== false && (item.profileId || "default") === store.myActiveProfileId)
        .map((item) => ({ key: `${provider}:${item.id}`, provider, id: item.id, label: item.label }));
    return [
      ...own(integrations?.azureDevops?.connections, "azure"),
      ...own(integrations?.github?.connections, "github"),
      ...own(integrations?.gitlab?.connections, "gitlab"),
      ...own(integrations?.gitea?.connections, "gitea"),
    ];
  });
  const hasBranchConnections = computed(() => branchConnections.value.length > 0);
  const branchConnectionOptions = computed(() =>
    branchConnections.value.map((item) => ({
      value: item.key,
      label: `${PROVIDER_LABEL[item.provider]} · ${item.label}`,
    })),
  );
  const activeConnection = computed(() =>
    branchConnections.value.find((item) => item.key === branchConnectionKey.value),
  );
  const branchProvider = computed<BranchProvider | null>(() => activeConnection.value?.provider ?? null);
  /** What the active connection's provider offers; the dialog reads these instead of comparing provider names. */
  const branchProviderFacts = computed(() => {
    const kind = branchProvider.value;
    if (!kind) return null;
    const info = registryInfoOf(kind);
    const plural = { repository: "repositories", project: "projects" } as const;
    return {
      ...info.capabilities,
      label: info.label,
      repoNoun: info.repoNoun,
      repoNounPlural: plural[info.repoNoun],
      repoNounTitle: info.repoNoun.charAt(0).toUpperCase() + info.repoNoun.slice(1),
    };
  });
  const branchProjectOptions = computed(() =>
    branchProjects.value.map((project) => ({ value: project.id, label: project.name })),
  );
  const branchRepoOptions = computed(() =>
    branchRepos.value.map((repo) => ({
      value: repoKey(repo),
      label: repo.fullName || repo.name,
    })),
  );
  /** Loaded fine and has no branch at all: the workspace starts the repository's first commit instead. */
  const emptyRepository = computed(
    () => Boolean(branchRepoId.value) && branchesLoaded.value && !branchBasesLoading.value && !branchBases.value.length,
  );
  const branchToCreate = computed(() => (emptyRepository.value ? initialBranch.value.trim() : branchName.value.trim()));
  const baseForCreate = computed(() => (emptyRepository.value ? branchToCreate.value : branchBase.value));
  const branchRepoName = computed(() => {
    const repo = currentRepo();
    return repo ? repo.fullName || repo.name : "";
  });
  const branchBaseOptions = computed(() => branchBases.value.map((branch) => ({ value: branch, label: branch })));
  /** One entry per agent CLI that has a plain tab template, labelled with the template's own title. */
  const agentTemplates = computed(() => store.payload?.appState?.tabTemplates);
  const agents = computed(() => issueDevelopmentAgentOptions(agentTemplates.value));
  const branchAgentOptions = computed(() => [
    ...agents.value,
    { value: "" as const, label: "No agent — only the branch and the issue files" },
  ]);
  const branchJudgeOptions = computed(() => [{ value: "" as const, label: "No judge" }, ...agents.value]);
  const issueProjectKey = computed(() => jiraIssueProjectKey(selected.value));
  const issuePreferencesKey = computed(() =>
    JSON.stringify(["jira", selected.value?.ref?.connectionId || "", issueProjectKey.value]),
  );
  const branchTaskFacts = computed(() => {
    const issue = selected.value;
    const repo = currentRepo();
    return issue?.ref
      ? {
          issueKey: issue.ref.issueKey,
          summary: issue.summary || issue.title || "",
          branch: branchToCreate.value || "(new branch)",
          baseBranch: baseForCreate.value || "(base branch)",
          repository: repo ? repo.fullName || repo.name : "(repository)",
        }
      : null;
  });
  /** Instructions the user edited are theirs; the default follows the branch, base and repository chosen above. */
  const branchTaskEdited = (mode: JiraDevelopmentMode) =>
    Boolean(branchTasks.value[mode].trim()) && branchTasks.value[mode] !== branchTaskDefaults[mode];
  function applyDefaultTask(mode: JiraDevelopmentMode) {
    branchTaskDefaults[mode] = branchTaskFacts.value ? jiraDevelopmentTask(branchTaskFacts.value, mode) : "";
    branchTasks.value[mode] = branchTaskDefaults[mode];
  }
  watch(
    branchTaskFacts,
    (facts) => {
      if (!facts) return;
      for (const mode of ["analyze", "implement"] as const) if (!branchTaskEdited(mode)) applyDefaultTask(mode);
    },
    { immediate: true },
  );
  function resetBranchTask() {
    applyDefaultTask(branchMode.value);
  }
  function applyDevelopmentDefaults() {
    const agent = rememberedAgent() ?? agents.value[0]?.value ?? "";
    const savedModel = agent ? rememberedModel(agent) : null;
    const preferences = loadIssueDevelopmentChoices(issuePreferencesKey.value, agentTemplates.value, {
      agent,
      model: savedModel?.model,
      effort: savedModel?.effort as IssueDevelopmentChoices["effort"] | undefined,
    });
    branchAgent.value = preferences.agent;
    branchModel.value = preferences.model;
    branchEffort.value = preferences.effort;
    branchMode.value = preferences.mode;
    branchJudge.value = preferences.judge;
  }
  const canStartBranch = computed(() =>
    Boolean(
      selected.value?.ref &&
      activeConnection.value &&
      branchRepoId.value &&
      baseForCreate.value &&
      branchToCreate.value &&
      (!branchAgent.value || isValidModelId(branchModel.value.trim())),
    ),
  );
  const startBranchDisabledReason = computed(() => {
    if (!hasBranchConnections.value) return "Add an Azure DevOps, GitHub or GitLab connection first.";
    if (!activeConnection.value) return "Choose a connection first.";
    if (branchProvider.value === "azure" && !branchProjectId.value) return "Choose a project first.";
    if (!branchRepoId.value) return "Choose a repository first.";
    if (!baseForCreate.value)
      return emptyRepository.value ? "Enter the first branch first." : "Choose a base branch first.";
    if (!branchToCreate.value) return "Enter a name for the new branch first.";
    return "";
  });

  function repoKey(repo: TaskRepo) {
    // GitLab answers a numeric project id; every other key is already a string.
    return String(repo.id || repo.fullName || repo.name);
  }
  function currentRepo() {
    return branchRepos.value.find((item) => repoKey(item) === branchRepoId.value);
  }
  /** A branch name the user typed is theirs; only an empty or still-default name is regenerated for the open issue. */
  function applyDefaultBranchName() {
    const issue = selected.value;
    if (!issue?.ref) return;
    if (branchName.value.trim() && branchName.value !== branchNameDefault) return;
    branchNameDefault = jiraBranchName(issue.ref.issueKey, issue.summary || issue.title || "");
    branchName.value = branchNameDefault;
  }
  function resetBranchTarget() {
    branchConnectionKey.value = "";
    branchProjectId.value = "";
    branchProjectName.value = "";
    branchRepoId.value = "";
    branchRepos.value = [];
    branchProjects.value = [];
    branchBases.value = [];
    branchBase.value = "";
    branchesLoaded.value = false;
    projectsRequest++;
    reposRequest++;
    basesRequest++;
    branchProjectsLoading.value = false;
    branchReposLoading.value = false;
    branchBasesLoading.value = false;
  }
  async function loadBranchProjects() {
    const connection = activeConnection.value;
    if (!connection) return;
    const requestedKey = connection.key;
    const isStale = () => requestedKey !== branchConnectionKey.value;
    branchError.value = "";
    const request = ++projectsRequest;
    reposRequest++;
    basesRequest++;
    branchReposLoading.value = false;
    branchBasesLoading.value = false;
    // GitHub and GitLab have no project level: their repositories load straight after the connection.
    const hasProjectLevel = registryInfoOf(connection.provider).capabilities.hasProjectLevel;
    const loadingFlag = hasProjectLevel ? branchProjectsLoading : branchReposLoading;
    loadingFlag.value = true;
    try {
      branchRepos.value = [];
      branchBases.value = [];
      branchProjects.value = [];
      branchProjectId.value = "";
      branchProjectName.value = "";
      branchRepoId.value = "";
      branchBase.value = "";
      branchReposPartial.value = false;
      branchRepoSearch.value = "";
      if (!hasProjectLevel) {
        let result: { repositories?: TaskRepo[]; partial?: boolean } | undefined;
        switch (connection.provider) {
          case "gitea":
            result = await store.giteaRequest({ operation: "repositories", connectionId: connection.id });
            break;
          case "gitlab":
            result = await dynamicApi.gitlabQuickFixListRepos?.({ connectionId: connection.id });
            break;
          case "github":
            result = await dynamicApi.githubQuickFixListRepos?.({ connectionId: connection.id });
            break;
          case "azure":
            throw new Error(`${PROVIDER_LABEL.azure} lists projects first.`);
          default:
            return assertNever(connection.provider, "Unhandled review provider");
        }
        if (isStale()) return;
        branchRepos.value = result?.repositories || [];
        branchReposPartial.value = (result as { partial?: unknown } | undefined)?.partial === true;
        if (branchRepos.value.length === 1) {
          branchRepoId.value = repoKey(branchRepos.value[0]);
          await selectBranchRepo();
        }
      } else {
        const result = await dynamicApi.azureQuickFixListProjects?.({ connectionId: connection.id });
        if (isStale()) return;
        branchProjects.value = result?.projects || [];
        if (branchProjects.value.length === 1) {
          branchProjectId.value = branchProjects.value[0].id;
          await loadBranchRepos();
        }
      }
    } catch (cause) {
      if (!isStale()) reportFailure("Could not load repository projects", cause, branchError);
    } finally {
      if (request === projectsRequest) loadingFlag.value = false;
    }
  }
  // GitLab lists can be huge and the first pages are all that is read: the server searches by name or path. The chosen
  // project stays in the list so a search never drops the current selection.
  let repoSearchTimer: ReturnType<typeof setTimeout> | null = null;
  function searchBranchRepos() {
    if (repoSearchTimer) clearTimeout(repoSearchTimer);
    repoSearchTimer = setTimeout(() => {
      repoSearchTimer = null;
      void runBranchRepoSearch();
    }, 300);
  }
  async function runBranchRepoSearch() {
    const connection = activeConnection.value;
    if (!connection || !registryInfoOf(connection.provider).capabilities.hasServerRepoSearch) return;
    const requestedKey = connection.key;
    const query = branchRepoSearch.value.trim();
    const request = ++reposRequest;
    try {
      const result = await dynamicApi.gitlabQuickFixListRepos?.({
        connectionId: connection.id,
        ...(query ? { search: query } : {}),
      });
      if (request !== reposRequest || requestedKey !== branchConnectionKey.value) return;
      const found = result?.repositories || [];
      const selected = currentRepo();
      branchRepos.value =
        selected && !found.some((repo) => repoKey(repo) === repoKey(selected)) ? [selected, ...found] : found;
      branchReposPartial.value = (result as { partial?: unknown } | undefined)?.partial === true;
      branchError.value = "";
    } catch (cause) {
      if (request === reposRequest) reportFailure("Could not search projects", cause, branchError);
    }
  }
  async function loadBranchRepos() {
    const connection = activeConnection.value;
    if (!connection || !registryInfoOf(connection.provider).capabilities.hasProjectLevel || !branchProjectId.value)
      return;
    const project = branchProjects.value.find((item) => item.id === branchProjectId.value);
    if (!project) return;
    branchProjectName.value = project.name;
    const requestedProjectId = branchProjectId.value;
    const requestedKey = connection.key;
    const isStale = () => requestedProjectId !== branchProjectId.value || requestedKey !== branchConnectionKey.value;
    branchError.value = "";
    const request = ++reposRequest;
    basesRequest++;
    branchBasesLoading.value = false;
    branchReposLoading.value = true;
    try {
      branchRepos.value = [];
      branchBases.value = [];
      branchRepoId.value = "";
      branchBase.value = "";
      const result = await dynamicApi.azureQuickFixListRepositories?.({
        connectionId: connection.id,
        projectName: project.name,
      });
      if (isStale()) return;
      branchRepos.value = result?.repositories || [];
      if (branchRepos.value.length === 1) {
        branchRepoId.value = repoKey(branchRepos.value[0]);
        await selectBranchRepo();
      }
    } catch (cause) {
      if (!isStale()) reportFailure("Could not load repositories", cause, branchError);
    } finally {
      if (request === reposRequest) branchReposLoading.value = false;
    }
  }
  async function selectBranchRepo() {
    const connection = activeConnection.value;
    const repo = currentRepo();
    if (!connection || !repo) return;
    const requestedRepoId = branchRepoId.value;
    const isStale = () => requestedRepoId !== branchRepoId.value;
    branchError.value = "";
    const request = ++basesRequest;
    branchBasesLoading.value = true;
    branchesLoaded.value = false;
    try {
      let result: { branches?: string[] } | undefined;
      switch (connection.provider) {
        case "azure":
          result = await dynamicApi.azureQuickFixListBranches?.({
            connectionId: connection.id,
            projectName: branchProjectName.value,
            repositoryId: requestedRepoId,
          });
          break;
        case "gitea":
          result = await store.giteaRequest({
            operation: "branches",
            connectionId: connection.id,
            repository: repo.fullName || repo.name,
          });
          break;
        case "gitlab":
          result = await dynamicApi.gitlabQuickFixListBranches?.({
            connectionId: connection.id,
            projectId: requestedRepoId,
          });
          break;
        case "github":
          result = await dynamicApi.githubQuickFixListBranches?.({
            connectionId: connection.id,
            owner: repo.owner || "",
            repo: repo.name,
          });
          break;
        default:
          return assertNever(connection.provider, "Unhandled review provider");
      }
      if (isStale()) return;
      branchBases.value = result?.branches || [];
      branchBase.value =
        repo.defaultBranch && branchBases.value.includes(repo.defaultBranch)
          ? repo.defaultBranch
          : branchBases.value[0] || "";
      initialBranch.value = branchBases.value.length ? "" : repo.defaultBranch || "main";
      branchesLoaded.value = true;
      applyDefaultBranchName();
    } catch (cause) {
      if (!isStale()) reportFailure("Could not load repository branches", cause, branchError);
    } finally {
      if (request === basesRequest) branchBasesLoading.value = false;
    }
  }
  async function onBranchConnectionChange() {
    await loadBranchProjects();
  }
  async function applyTarget(target: BranchTarget) {
    branchConnectionKey.value = target.connectionKey;
    await loadBranchProjects();
    if (branchProvider.value && registryInfoOf(branchProvider.value).capabilities.hasProjectLevel) {
      const project = branchProjects.value.find((item) => String(item.id) === String(target.projectId));
      if (!project)
        throw new Error(
          `The remembered ${PROVIDER_LABEL[branchProvider.value]} project is no longer available. Choose a project again.`,
        );
      branchProjectId.value = project.id;
      await loadBranchRepos();
    }
    const repo = branchRepos.value.find((item) => repoKey(item) === target.repoId);
    if (!repo) throw new Error("The remembered repository is no longer available. Choose a repository again.");
    branchRepoId.value = repoKey(repo);
    await selectBranchRepo();
    // An empty repository has no base to restore; it offers its first branch instead.
    if (emptyRepository.value) return;
    if (!branchBases.value.includes(target.baseBranch))
      throw new Error("The remembered base branch is no longer available. Choose a branch again.");
    branchBase.value = target.baseBranch;
  }
  function lastTargetForIssue(): BranchTarget | null {
    const issue = selected.value;
    if (!issue?.ref) return null;
    const projectKey = issue.projectKey || issue.ref.issueKey.replace(/-\d+$/, "");
    const remembered = rememberedTarget(issue.ref.connectionId, projectKey);
    if (remembered) return remembered;
    const saved = savedRepoBinding.value;
    return saved
      ? {
          connectionKey: `${saved.provider}:${saved.connectionId}`,
          projectId: saved.projectId,
          repoId: saved.repoId,
          baseBranch: saved.baseBranch,
        }
      : null;
  }
  /** Picks the only connection, or the last target used for this Jira project, once the panel opens. */
  async function prefillBranchTarget() {
    if (branchRepoId.value || isBusy("branch-target")) return;
    const end = beginBusy("branch-target");
    try {
      const target = lastTargetForIssue();
      if (target && branchConnections.value.some((item) => item.key === target.connectionKey)) {
        await applyTarget(target);
      } else if (branchConnections.value.length === 1 && !branchConnectionKey.value) {
        branchConnectionKey.value = branchConnections.value[0].key;
        await loadBranchProjects();
      }
    } catch (cause) {
      reportFailure("Could not restore the last repository target", cause, branchError);
    } finally {
      end();
    }
  }
  let lastDevelopmentRequest: { signature: string; key: string } | undefined;
  function buildJiraDevelopmentInput(): StartJiraDevelopmentInput | null {
    const issue = selected.value;
    const connection = activeConnection.value;
    const repo = currentRepo();
    if (!canStartBranch.value || !issue?.ref || !connection || !repo) return null;
    const issueRef = {
      connectionId: issue.ref.connectionId,
      issueId: issue.ref.issueId,
      issueKey: issue.ref.issueKey,
    };
    const newBranchName = branchToCreate.value;
    const baseBranch = baseForCreate.value;
    const initialCommit = emptyRepository.value;
    const agent = branchAgent.value || null;
    const model = agent ? branchModel.value.trim() : "";
    const effort = agent ? branchEffort.value : "";
    const mode = branchMode.value;
    const judge = agent && mode === "implement" ? branchJudge.value : "";
    const task =
      agent && branchBatchIssues.value.length < 2 && branchTaskEdited(mode)
        ? branchTasks.value[mode].trim()
        : undefined;
    const target = buildStartTarget(connection, repo, {
      baseBranch,
      newBranchName,
      projectName: branchProjectName.value,
      repoId: branchRepoId.value,
      ...(initialCommit && { initialCommit: true as const }),
    });
    const request = {
      jiraIssueRef: issueRef,
      target,
      agent,
      mode,
      ...(model ? { model } : {}),
      ...(effort ? { effort: effort as NonNullable<StartJiraDevelopmentInput["effort"]> } : {}),
      ...(judge ? { judge } : {}),
      ...(task ? { task } : {}),
    };
    const signature = JSON.stringify(request);
    if (lastDevelopmentRequest?.signature !== signature)
      lastDevelopmentRequest = { signature, key: crypto.randomUUID() };
    return { ...request, idempotencyKey: lastDevelopmentRequest.key };
  }
  const branchBatchInputs = computed<StartJiraDevelopmentInput[]>(() => {
    if (branchBatchIssues.value.length < 2 || emptyRepository.value) return [];
    const initial = buildJiraDevelopmentInput();
    if (!initial?.agent) return [];
    return branchBatchIssues.value.map((issue, index) => {
      const { connectionId, issueId, issueKey } = issue.ref;
      const newBranchName =
        index === 0 ? initial.target.newBranchName : jiraBranchName(issueKey, issue.summary || issue.title);
      const task = branchBatchTask.value.trim();
      const defaultTask = task
        ? jiraDevelopmentTask(
            {
              issueKey,
              summary: issue.summary || issue.title || issueKey,
              branch: newBranchName,
              baseBranch: initial.target.baseBranch,
              repository: branchRepoName.value,
            },
            initial.mode,
          )
        : "";
      return {
        ...initial,
        jiraIssueRef: { connectionId, issueId, issueKey },
        target: { ...initial.target, newBranchName },
        ...(task && { task: `${defaultTask}\n## Additional instructions from the user\n\n${task}` }),
        idempotencyKey: crypto.randomUUID(),
      };
    });
  });
  const branchBatchUnavailable = computed(() => {
    if (emptyRepository.value) return "An empty repository needs its first commit before you can start a batch.";
    if (!branchAgent.value) return "Choose an agent to start a batch.";
    if (
      new Set(branchBatchInputs.value.map(({ target }) => target.newBranchName)).size !== branchBatchInputs.value.length
    )
      return "Each issue needs a different branch name.";
    return "";
  });

  function rememberDevelopmentDefaults(input: StartJiraDevelopmentInput) {
    const connection = activeConnection.value;
    if (!connection) return () => {};
    const { jiraIssueRef, agent, model = "", effort = "" } = input;
    const projectKey = issueProjectKey.value;
    const preferencesKey = issuePreferencesKey.value;
    const branchTarget = {
      connectionKey: connection.key,
      projectId: registryInfoOf(connection.provider).capabilities.hasProjectLevel ? branchProjectId.value : undefined,
      repoId: branchRepoId.value,
      baseBranch: input.target.baseBranch,
    };
    const preferences: IssueDevelopmentChoices = {
      agent: agent || "",
      mode: branchMode.value,
      model,
      effort,
      judge: branchJudge.value,
      task: "",
    };
    return () => {
      rememberTarget(jiraIssueRef.connectionId, projectKey, branchTarget);
      saveIssueDevelopmentChoices(preferencesKey, preferences);
      rememberAgent(preferences.agent);
      if (agent) rememberModel(agent, { model, effort });
    };
  }
  async function startBranch() {
    if (isBusy("branch-start") || branchBatchIssues.value.length > 1) return;
    const input = buildJiraDevelopmentInput();
    if (!input) return;
    const { jiraIssueRef: issueRef, agent } = input;
    const rememberDefaults = rememberDevelopmentDefaults(input);
    const endStart = beginBusy("branch-start");
    try {
      branchError.value = "";
      if (!dynamicApi.startJiraDevelopment) throw new Error("Starting development is not available here.");
      const started = await dynamicApi.startJiraDevelopment(input);
      // The dialog stays open with the run's progress until the workspace is ready: closing it at once left the
      // user looking at an unchanged inbox while the repository was cloned.
      branchStartOperationId.value = started.operationId;
      const outcome = started.outcome ?? (await operationOutcome(started.operationId));
      if (!outcome && scopeDisposed) return;
      if (outcome && "error" in outcome) {
        lastDevelopmentRequest = undefined;
        throw new Error(outcome.error.message);
      }
      if (!outcome)
        useNotificationStore().pushEphemeralToast({
          title: `Development on ${issueRef.issueKey} is still being set up`,
          body: "The result will appear in the Notification Center.",
          durationMs: 10_000,
        });
      rememberDefaults();
      branchDialogOpen.value = false;
      branchName.value = "";
      branchNameDefault = "";
      applyDefaultTask("analyze");
      applyDefaultTask("implement");
      if (!agent && outcome) openIssueFileWhenReady(issueRef.issueKey, outcome);
    } catch (cause) {
      const text = reportFailure("Could not start development", cause, branchError);
      useNotificationStore().showError(`Could not start development on ${issueRef.issueKey}`, text);
    } finally {
      branchStartOperationId.value = "";
      endStart();
    }
  }
  const branchStartOperationId = ref("");
  const operationsState = () =>
    (
      store.payload as
        | { operations?: { running?: Array<{ operationId: string; step: string }>; lastResults?: OperationFinished[] } }
        | null
        | undefined
    )?.operations;
  const OPERATION_WAIT_MS = 5 * 60_000;
  let scopeDisposed = false;
  const operationWaiters = new Map<string, (outcome: OperationFinished | null) => void>();
  const stopOperationFinished = dynamicApi.onOperationFinished?.((event) =>
    operationWaiters.get(event.operationId)?.(event),
  );
  if (getCurrentScope())
    onScopeDispose(() => {
      scopeDisposed = true;
      stopOperationFinished?.();
      for (const settle of [...operationWaiters.values()]) settle(null);
    });
  /** The run's outcome from the live event or the payload, whichever comes first; null after the deadline or on unmount. */
  function operationOutcome(operationId: string, waitMs = OPERATION_WAIT_MS): Promise<OperationFinished | null> {
    return new Promise((resolve) => {
      let settled = false;
      let stopWatch = () => {};
      const settle = (outcome: OperationFinished | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopWatch();
        operationWaiters.delete(operationId);
        resolve(outcome);
      };
      const timer = setTimeout(() => settle(null), waitMs);
      operationWaiters.set(operationId, settle);
      stopWatch = watch(
        () => operationsState()?.lastResults?.find((result) => result.operationId === operationId),
        (outcome) => {
          if (outcome) settle(outcome);
        },
        { immediate: true },
      );
      if (settled) stopWatch();
    });
  }
  /** What the running start is doing now, worded for the dialog; empty while nothing runs. */
  const branchStartProgress = computed(() => {
    const id = branchStartOperationId.value;
    if (!id) return "";
    const step = operationsState()?.running?.find((item) => item.operationId === id)?.step || "";
    const agentLabel = branchAgentOptions.value.find((option) => option.value === branchAgent.value)?.label;
    if (step === "issue") return "Copying the issue into the checkout…";
    if (step === "agent") return `Starting ${agentLabel || "the agent"}…`;
    return `Preparing the repository and creating ${branchName.value.trim() || "the branch"}…`;
  });
  /** Without an agent there is nothing to look at but the issue copy, so it opens in the Files tab once it is written. */
  function openIssueFileWhenReady(issueKey: string, outcome: OperationFinished) {
    if (outcome.kind !== OPERATION_KIND_JIRA_DEVELOPMENT || "error" in outcome) return;
    const workspaceId = String(outcome.result.workspaceId || "");
    const cwd = (
      store.payload as { appState?: { workspaces?: Array<{ id: string; cwd?: string }> } } | null | undefined
    )?.appState?.workspaces?.find((workspace) => workspace.id === workspaceId)?.cwd;
    if (!cwd) return;
    const title = `Could not open the ${issueKey} issue file`;
    openPathInFilesTab(workspaceId, `${cwd}/${jiraIssueFilePath(issueKey)}`).then(
      (result) => {
        if (result !== "opened")
          useNotificationStore().showError(
            title,
            `The Files tab could not show it (${result}). Open it from the workspace.`,
          );
      },
      (cause) => useNotificationStore().showError(title, userFacingMessage(cause, "Could not open the issue file.")),
    );
  }
  function addBranchConnection(provider: BranchProvider) {
    switch (provider) {
      case "github":
        store.openGitHubConnectionDialog("");
        break;
      case "gitea":
        store.openGiteaConnectionDialog("");
        break;
      case "gitlab":
        store.openGitLabConnectionDialog("");
        break;
      case "azure":
        store.openAzureConnectionDialog("");
        break;
      default:
        assertNever(provider, "Unhandled review provider");
    }
  }
  function resetBranchIssueFields() {
    branchName.value = "";
    branchNameDefault = "";
    branchError.value = "";
    lastDevelopmentRequest = undefined;
    branchBatchIssues.value = [];
    branchBatchTask.value = "";
    applyDefaultTask("analyze");
    applyDefaultTask("implement");
  }
  watch(
    () => (selected.value?.ref ? `${selected.value.ref.connectionId}:${selected.value.ref.issueId}` : ""),
    resetBranchIssueFields,
  );
  watch(
    () => store.myActiveProfileId,
    () => {
      resetBranchTarget();
      resetBranchIssueFields();
    },
  );
  watch(issuePreferencesKey, resetBranchTarget);
  async function openBranchStart() {
    branchBatchIssues.value = [];
    branchBatchTask.value = "";
    await configureBranchStart();
  }
  async function openBranchBatch(issues: JiraIssue[]) {
    const first = issues[0]?.ref;
    if (
      !first ||
      issues.length < 2 ||
      issues.length > MAX_BATCH_SIZE ||
      selected.value?.ref?.connectionId !== first.connectionId ||
      selected.value?.ref?.issueId !== first.issueId ||
      issues.some(
        (issue) =>
          issue.ref.connectionId !== first.connectionId || jiraIssueProjectKey(issue) !== issueProjectKey.value,
      )
    )
      return;
    branchBatchIssues.value = issues;
    branchBatchTask.value = "";
    await configureBranchStart();
  }
  async function configureBranchStart() {
    lastDevelopmentRequest = undefined;
    branchDialogOpen.value = true;
    applyDefaultBranchName();
    applyDevelopmentDefaults();
    await nextTick();
    const focusBranchName = () => {
      if (!window.matchMedia?.("(max-width: 768px), (max-height: 500px)").matches)
        document.querySelector<HTMLElement>(".jira-branch-start .jira-branch-name input")?.focus();
    };
    focusBranchName();
    await prefillBranchTarget();
    await nextTick();
    focusBranchName();
  }
  function closeBranchStart() {
    // Once the run is accepted it no longer needs the dialog; it reports to the Notification Center when done.
    if (branchBatchSubmitting.value || (isBusy("branch-start") && !branchStartOperationId.value)) return;
    branchDialogOpen.value = false;
  }
  function finishBranchBatch() {
    const input = branchBatchInputs.value[0];
    if (input) rememberDevelopmentDefaults(input)();
    closeBranchStart();
  }
  return {
    branchConnectionKey,
    branchProjectId,
    branchRepoId,
    branchBase,
    branchName,
    emptyRepository,
    initialBranch,
    branchRepoName,
    branchError,
    repoPreferenceNotice,
    branchProjectsLoading,
    branchReposLoading,
    branchReposPartial,
    branchRepoSearch,
    searchBranchRepos,
    branchBasesLoading,
    branchProvider,
    branchProviderFacts,
    hasBranchConnections,
    branchConnectionOptions,
    branchProjectOptions,
    branchRepoOptions,
    branchBaseOptions,
    canStartBranch,
    startBranchDisabledReason,
    onBranchConnectionChange,
    loadBranchRepos,
    selectBranchRepo,
    buildJiraDevelopmentInput,
    startBranch,
    addBranchConnection,
    openBranchStart,
    openBranchBatch,
    closeBranchStart,
    branchAgent,
    branchAgentOptions,
    branchJudge,
    branchJudgeOptions,
    branchBatchIssues,
    branchBatchInputs,
    branchBatchTask,
    branchBatchSubmitting,
    branchBatchUnavailable,
    finishBranchBatch,
    branchModel,
    branchModelChoices,
    branchEffort,
    branchEffortOptions,
    branchMode,
    branchStartOperationId,
    branchStartProgress,
    branchTask,
    resetBranchTask,
  };
}
