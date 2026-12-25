import { computed, onBeforeUnmount, type ComputedRef, type Ref } from "vue";
import { APP_CONFIG } from "../../../config/app-config.js";
import {
  REVIEW_PROVIDERS,
  assertNever,
  providerFromWorkspaceKind,
  type ReviewProviderId,
} from "../../../electron/shared/review-providers.js";
import type { useDirectoryPicker } from "../../composables/useDirectoryPicker.js";
import type { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { Transport } from "../../transport.js";
import type {
  PreparationConnection,
  PreparationRepository,
  ProbeResult,
  ReviewAgentPreparationSelection,
  WorkspaceDraft,
} from "./workspace-dialog-types.js";

export interface ReviewAgentPreparationCtx {
  props: { templateDraft: boolean };
  attrs: Record<string, unknown>;
  api: Transport | undefined;
  store: ReturnType<typeof useAppStore>;
  draft: WorkspaceDraft;
  pickDirectory: ReturnType<typeof useDirectoryPicker>["pickDirectory"];
  isCreatingTask: ComputedRef<boolean>;
  parentIsMultiRepo: ComputedRef<boolean>;
  submitting: Ref<boolean>;
  rescanning: Ref<boolean>;
  rescanError: Ref<string>;
  cwdProbeResult: Ref<ProbeResult | null>;
  preparationConnections: ComputedRef<PreparationConnection[]>;
  preparationConnectionId: Ref<string>;
  preparationProjectName: Ref<string>;
  selectedPreparationRepositoryKeys: Ref<string[]>;
  preparationPanelId: Ref<string>;
  preparationProjects: Ref<{ name: string }[]>;
  preparationRepositories: Ref<PreparationRepository[]>;
  preparationSearch: Ref<string>;
  preparationPartial: Ref<boolean>;
  preparationLoading: Ref<boolean>;
  preparationError: Ref<string>;
  canPrepareAgent: ComputedRef<boolean>;
  extractErrorMessage: (err: unknown) => string;
}

export function useReviewAgentPreparation(ctx: ReviewAgentPreparationCtx) {
  const {
    props,
    attrs,
    api,
    store,
    draft,
    pickDirectory,
    isCreatingTask,
    parentIsMultiRepo,
    submitting,
    rescanning,
    rescanError,
    cwdProbeResult,
    preparationConnections,
    preparationConnectionId,
    preparationProjectName,
    selectedPreparationRepositoryKeys,
    preparationPanelId,
    preparationProjects,
    preparationRepositories,
    preparationSearch,
    preparationPartial,
    preparationLoading,
    preparationError,
    canPrepareAgent,
    extractErrorMessage,
  } = ctx;
  let preparationLoadGeneration = 0;

  const worktreePreviewPath = computed(() => {
    const base = (draft.cwd || "").trim().replace(/[\\/]+$/, "");
    const branch = (draft.worktreeBranch || "branch").replace(/\//g, "-");
    return base ? `${base}/.strideterm/tree/${branch}` : `.strideterm/tree/${branch}`;
  });

  const canSubmit = computed(() => {
    if (props.templateDraft && !draft.cwd.trim()) return false;
    if (isCreatingTask.value) {
      if (!(draft.cwd || "").trim()) return false;
      if (draft.useWorktree && !(draft.worktreeBranch || "").trim()) return false;
      if (draft.useWorktree && parentIsMultiRepo.value && !draft.repositoryForWorktree) return false;
    }
    if (submitting.value) return false;
    return true;
  });

  async function browseCwd() {
    const selected = await pickDirectory(draft.cwd || "");
    if (!selected) return;
    draft.cwd = selected;
    if (!draft.name.trim() || draft.name === APP_CONFIG.ui.defaultPanelTitle) {
      const dirName = selected
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop();
      if (dirName) draft.name = dirName;
    }
  }

  async function rescanDirectory() {
    const trimmed = (draft.cwd || "").trim();
    if (!trimmed || !api?.probeDirectory) return;
    rescanning.value = true;
    rescanError.value = "";
    try {
      cwdProbeResult.value = (await api.probeDirectory(trimmed)) as ProbeResult | null;
    } catch (err) {
      rescanError.value = (err as Error)?.message || "Failed to re-scan directory.";
    } finally {
      rescanning.value = false;
    }
  }

  function onCwdChange() {
    const value = draft.cwd.trim();
    if (value && !draft.name.trim()) {
      const dirName = value
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop();
      if (dirName) draft.name = dirName;
    }
  }

  async function listPreparationProjects(
    provider: ReviewProviderId,
    connectionId: string,
  ): Promise<{ projects?: { id?: string; name: string }[] } | undefined> {
    switch (provider) {
      case "azure-devops":
        return (await api?.azureQuickFixListProjects?.({ connectionId })) as
          { projects?: { id?: string; name: string }[] } | undefined;
      case "github":
      case "gitea":
      case "gitlab":
        throw new Error(`${REVIEW_PROVIDERS[provider].label} has no project level to list.`);
      default:
        return assertNever(provider, "Unhandled review provider");
    }
  }

  /** One provider's repository list, normalised to the picker's rows (and whether the server cut the list short). */
  async function listPreparationRepositories(
    provider: ReviewProviderId,
    connectionId: string,
    projectName: string,
    search = "",
  ): Promise<{ repositories: PreparationRepository[]; partial: boolean } | undefined> {
    switch (provider) {
      case "azure-devops": {
        const result = (await api?.azureQuickFixListRepositories?.({ connectionId, projectName })) as
          { repositories?: { id?: string; name: string }[] } | undefined;
        return {
          partial: false,
          repositories: (result?.repositories || [])
            .filter((repository) => repository.id !== undefined)
            .map((repository) => ({ key: String(repository.id), id: String(repository.id), label: repository.name })),
        };
      }
      case "gitlab": {
        const result = (await api?.gitlabQuickFixListRepos?.({
          connectionId,
          ...(search ? { search } : {}),
        })) as
          { repositories?: { id?: string | number; name: string; fullName?: string }[]; partial?: boolean } | undefined;
        return {
          partial: result?.partial === true,
          repositories: (result?.repositories || [])
            .filter((repository) => repository.id !== undefined)
            .map((repository) => ({
              key: String(repository.id),
              id: String(repository.id),
              label: repository.fullName || repository.name,
            })),
        };
      }
      case "gitea": {
        const result = (await api?.giteaRequest?.({ operation: "repositories", connectionId })) as
          { repositories?: { fullName: string; name: string; owner: string }[]; partial?: boolean } | undefined;
        return {
          partial: result?.partial === true,
          repositories: (result?.repositories || []).map((repo) => ({
            key: repo.fullName,
            label: repo.fullName,
            owner: repo.owner,
            repo: repo.name,
          })),
        };
      }
      case "github": {
        const result = (await api?.githubQuickFixListRepos?.({ connectionId })) as
          { repositories?: { name: string; fullName?: string; owner?: string }[] } | undefined;
        return {
          partial: false,
          repositories: (result?.repositories || [])
            .filter((repository) => repository.owner && repository.name)
            .map((repository) => ({
              key: `${repository.owner}/${repository.name}`,
              owner: repository.owner,
              repo: repository.name,
              label: repository.fullName || `${repository.owner}/${repository.name}`,
            })),
        };
      }
      default:
        return assertNever(provider, "Unhandled review provider");
    }
  }

  async function loadPreparationProjects() {
    const generation = ++preparationLoadGeneration;
    const connectionId = preparationConnectionId.value;
    const profileId = String(draft.profileId || store.myActiveProfileId || "default");
    const kind = draft.kind;
    const provider = providerFromWorkspaceKind(kind);
    preparationError.value = "";
    if (provider && REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel) preparationProjectName.value = "";
    selectedPreparationRepositoryKeys.value = [];
    preparationProjects.value = [];
    preparationRepositories.value = [];
    if (!connectionId || !api || !provider) return;
    // Providers without a project level (GitHub, GitLab) load their repositories straight after the connection.
    if (!REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel) {
      await loadPreparationRepositories();
      return;
    }
    preparationLoading.value = true;
    try {
      const result = await listPreparationProjects(provider, connectionId);
      if (
        generation !== preparationLoadGeneration ||
        preparationConnectionId.value !== connectionId ||
        draft.kind !== kind ||
        String(draft.profileId || store.myActiveProfileId || "default") !== profileId ||
        !preparationConnections.value.some((connection) => connection.id === connectionId)
      )
        return;
      preparationProjects.value = result?.projects || [];
      if (preparationProjects.value.length === 1) {
        preparationProjectName.value = preparationProjects.value[0].name;
        await loadPreparationRepositories();
      }
    } catch (err) {
      if (generation === preparationLoadGeneration) reportPreparationError("Couldn't load review projects", err);
    } finally {
      if (generation === preparationLoadGeneration) preparationLoading.value = false;
    }
  }

  async function loadPreparationRepositories() {
    const generation = ++preparationLoadGeneration;
    const connectionId = preparationConnectionId.value;
    const projectName = preparationProjectName.value;
    const profileId = String(draft.profileId || store.myActiveProfileId || "default");
    const kind = draft.kind;
    const provider = providerFromWorkspaceKind(kind);
    preparationError.value = "";
    selectedPreparationRepositoryKeys.value = [];
    preparationRepositories.value = [];
    preparationSearch.value = "";
    preparationPartial.value = false;
    if (!connectionId || !api || !provider) return;
    if (REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel && !projectName) return;
    preparationLoading.value = true;
    try {
      const result = await listPreparationRepositories(provider, connectionId, projectName);
      if (
        generation !== preparationLoadGeneration ||
        preparationConnectionId.value !== connectionId ||
        preparationProjectName.value !== projectName ||
        draft.kind !== kind ||
        String(draft.profileId || store.myActiveProfileId || "default") !== profileId ||
        !preparationConnections.value.some((connection) => connection.id === connectionId)
      )
        return;
      preparationPartial.value = result?.partial === true;
      preparationRepositories.value = result?.repositories ?? [];
      if (preparationRepositories.value.length === 1) {
        selectedPreparationRepositoryKeys.value = [preparationRepositories.value[0].key];
      }
    } catch (err) {
      if (generation === preparationLoadGeneration) reportPreparationError("Couldn't load review repositories", err);
    } finally {
      if (generation === preparationLoadGeneration) preparationLoading.value = false;
    }
  }

  let preparationSearchTimer: ReturnType<typeof setTimeout> | null = null;

  function schedulePreparationSearch(): void {
    if (preparationSearchTimer) clearTimeout(preparationSearchTimer);
    preparationSearchTimer = setTimeout(() => {
      preparationSearchTimer = null;
      void searchPreparationRepositories();
    }, 300);
  }
  onBeforeUnmount(() => {
    if (preparationSearchTimer) clearTimeout(preparationSearchTimer);
  });

  // Server-side project search for GitLab. Ticked projects stay listed, so a search never drops the selection.
  async function searchPreparationRepositories(): Promise<void> {
    const connectionId = preparationConnectionId.value;
    const query = preparationSearch.value.trim();
    const provider = providerFromWorkspaceKind(draft.kind);
    if (!provider || !REVIEW_PROVIDERS[provider].capabilities.hasServerRepoSearch || !connectionId || !api) return;
    const generation = ++preparationLoadGeneration;
    preparationError.value = "";
    try {
      const result = await listPreparationRepositories(provider, connectionId, "", query);
      if (generation !== preparationLoadGeneration || preparationConnectionId.value !== connectionId) return;
      const found = result?.repositories ?? [];
      const kept = preparationRepositories.value.filter(
        (entry) =>
          selectedPreparationRepositoryKeys.value.includes(entry.key) &&
          !found.some((other) => other.key === entry.key),
      );
      preparationRepositories.value = [...kept, ...found];
      preparationPartial.value = result?.partial === true;
    } catch (err) {
      if (generation === preparationLoadGeneration) reportPreparationError("Couldn't search review projects", err);
    }
  }

  function reportPreparationError(title: string, error: unknown): void {
    preparationError.value = extractErrorMessage(error);
    useNotificationStore().showError(title, error, {
      workspaceId: draft.id,
      profileId: String(draft.profileId || store.myActiveProfileId || "default"),
    });
  }

  function toggleAllPreparationRepositories(): void {
    const allKeys = preparationRepositories.value.map((repository) => repository.key);
    selectedPreparationRepositoryKeys.value =
      selectedPreparationRepositoryKeys.value.length === allKeys.length ? [] : allKeys;
  }

  function buildPreparationSelection(repository: PreparationRepository): ReviewAgentPreparationSelection {
    const provider = providerFromWorkspaceKind(draft.kind);
    if (!provider) throw new Error(`Cannot prepare an agent setup for a ${String(draft.kind)} workspace.`);
    const connectionId = preparationConnectionId.value;
    const panelId = preparationPanelId.value;
    switch (provider) {
      case "azure-devops":
        return {
          provider: "azure-devops",
          connectionId,
          projectName: preparationProjectName.value,
          repositoryId: repository.id!,
          panelId,
        };
      case "gitea":
        return { provider: "gitea", connectionId, repository: repository.key, panelId };
      case "gitlab":
        return { provider: "gitlab", connectionId, projectId: repository.id!, panelId };
      case "github":
        return { provider: "github", connectionId, owner: repository.owner!, repo: repository.repo!, panelId };
      default:
        return assertNever(provider, "Unhandled review provider");
    }
  }

  async function prepareReviewAgent() {
    if (!canPrepareAgent.value) return;
    const repositories = preparationRepositories.value.filter((entry) =>
      selectedPreparationRepositoryKeys.value.includes(entry.key),
    );
    if (!repositories.length) return;
    preparationLoading.value = true;
    preparationError.value = "";
    submitting.value = true;
    try {
      const request = {
        workspace: {
          ...draft,
          name: draft.name.trim(),
          icon: draft.icon.trim() || APP_CONFIG.ui.defaultProjectIcon,
          cwd: draft.cwd.trim(),
          notes: draft.notes.trim(),
          panels: draft.panels.map((panel) => ({
            ...panel,
            title: panel.title.trim() || APP_CONFIG.ui.defaultPanelTitle,
            command: panel.command.trim() || "",
            startup: APP_CONFIG.ui.defaultPanelStartup,
          })),
        } as WorkspaceDraft,
        selections: repositories.map((repository) => ({
          repositoryName: repository.label,
          selection: buildPreparationSelection(repository),
        })),
      } satisfies {
        workspace: WorkspaceDraft;
        selections: { repositoryName: string; selection: ReviewAgentPreparationSelection }[];
      };
      const callback = attrs.onPrepareAgent as ((value: typeof request) => Promise<unknown>) | undefined;
      await callback?.(request);
    } catch (err) {
      reportPreparationError("Couldn't prepare the agent setup terminal", err);
    } finally {
      preparationLoading.value = false;
      submitting.value = false;
    }
  }

  return {
    worktreePreviewPath,
    canSubmit,
    browseCwd,
    rescanDirectory,
    onCwdChange,
    loadPreparationProjects,
    loadPreparationRepositories,
    schedulePreparationSearch,
    toggleAllPreparationRepositories,
    prepareReviewAgent,
  };
}
