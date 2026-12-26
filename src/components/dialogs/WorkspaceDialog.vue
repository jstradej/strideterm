<template>
  <div class="dialog">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">{{ isCreatingTask ? "Agent Task Runner" : "Workspace" }}</p>
        <h2>
          {{
            isCreatingTask
              ? "Create task workspace"
              : props.templateDraft
                ? "Create workspace from template"
                : workspace
                  ? "Edit workspace"
                  : "Add workspace"
          }}
        </h2>
      </div>
    </div>
    <form class="form" @submit.prevent="handleSubmit">
      <!-- Docker workspaces don't run shells from a cwd and don't probe git,
           so the directory field is just noise. Hide it entirely; defaults to
           empty on submit (see handleSubmit). -->
      <label v-if="!isDocker">
        <span
          >{{
            isProviderInbox
              ? "Review checkout root"
              : isCreatingTask && draft.useWorktree
                ? "Base repository"
                : "Working directory"
          }}{{ isCreatingTask || props.templateDraft ? " *" : "" }}
          <HelpTooltip v-if="cwdHelp" :text="cwdHelp" label="Working directory help"
        /></span>
        <div class="input-with-action">
          <input
            v-model="draft.cwd"
            name="cwd"
            :placeholder="isCreatingTask && draft.useWorktree ? 'Path to git repository root' : cwdPlaceholder"
            :required="isCreatingTask || props.templateDraft"
            data-validation-required="Choose the base repository directory for this task workspace."
            maxlength="500"
            @change="onCwdChange"
          />
          <button v-if="canBrowse" type="button" class="button button--ghost input-with-action__btn" @click="browseCwd">
            Browse
          </button>
        </div>
        <small v-if="browsingHost" class="help-text" data-testid="cwd-host-hint">
          This folder is on {{ hostLabel }}, not on this computer.
        </small>
        <small v-else-if="store.isMobileSession() && !canBrowse" class="help-text" data-testid="cwd-mobile-hint">
          Enter the folder path on the desktop.
        </small>
      </label>
      <label>
        <span>Name</span>
        <input
          v-model="draft.name"
          name="name"
          :required="repoMode !== 'per-repo'"
          data-validation-required="Enter a name for this workspace."
          maxlength="60"
        />
      </label>
      <!-- Badge / accent / notes rarely need editing during creation, so
           they're tucked behind a collapsed disclosure to keep the primary
           fields (cwd, name, task) above the fold. -->
      <details class="disclosure appearance-details">
        <summary class="appearance-summary">Appearance & notes</summary>
        <div class="appearance-content">
          <div class="grid">
            <label>
              <span
                >Badge
                <HelpTooltip
                  text="A short label or emoji (up to 4 characters) that marks this workspace in the sidebar."
                  label="Badge help"
              /></span>
              <input v-model="draft.icon" name="icon" maxlength="4" />
              <div class="icon-picker">
                <button
                  v-for="icon in BADGE_ICONS"
                  :key="icon"
                  type="button"
                  class="button button--ghost icon-picker__btn"
                  :title="`Use ${icon} as the badge.`"
                  @click="draft.icon = icon"
                >
                  {{ icon }}
                </button>
              </div>
            </label>
            <label>
              <span
                >Accent <HelpTooltip text="The colour that marks this workspace in the sidebar." label="Accent help"
              /></span>
              <div class="accent-row">
                <input v-model="draft.color" name="color" type="color" class="color-input" />
                <span class="color-preview" :style="{ background: draft.color }"></span>
              </div>
            </label>
          </div>
          <label>
            <span
              >Notes
              <HelpTooltip
                text="A note for yourself about what this workspace is for. strIDEterm only shows it here."
                label="Notes help"
            /></span>
            <textarea
              v-model="draft.notes"
              name="notes"
              rows="3"
              placeholder="What belongs in this workspace?"
              maxlength="500"
            />
          </label>
        </div>
      </details>

      <!-- Docker workspace: no manual panels -->
      <p v-if="isDocker" class="info-box">
        Docker tabs (shells, logs) are created from the Docker manager inside the workspace. No manual tab setup needed.
      </p>

      <!-- Task workspace: task-specific fields -->
      <template v-else-if="isTask">
        <label
          v-if="isCreatingTask"
          class="checkbox-label"
          :class="{ 'checkbox-label--disabled': cwdIsGitRepo === false }"
          :title="
            cwdIsGitRepo === false
              ? 'The selected directory is not a git repository. Initialize with `git init` there to enable this option.'
              : 'Create a git worktree from the base repository so the task agent works on an isolated branch.'
          "
        >
          <input v-model="draft.useWorktree" type="checkbox" :disabled="cwdIsGitRepo === false" />
          <span>Create in git worktree</span>
          <span v-if="cwdIsGitRepo === false" class="field-hint field-hint--inline">(not a git repo)</span>
        </label>

        <label v-if="isCreatingTask && draft.useWorktree">
          <span>Branch name *</span>
          <input
            v-model="draft.worktreeBranch"
            name="worktreeBranch"
            placeholder="e.g. task/add-pagination"
            :required="draft.useWorktree"
            data-validation-required="Enter a branch name for the task worktree."
            maxlength="200"
            pattern="[\-a-zA-Z0-9._\/]+"
            title="Only letters, numbers, dots, hyphens, slashes, or underscores"
          />
          <span class="field-hint"
            >A new branch will be created from the current HEAD. The agent will work in an isolated worktree
            directory.</span
          >
        </label>

        <!-- §14: repo picker when parent workspace is multi-repo -->
        <label v-if="isCreatingTask && draft.useWorktree && parentIsMultiRepo">
          <span>Target repository *</span>
          <CustomSelect
            v-model="draft.repositoryForWorktree"
            placeholder="Select a repository…"
            :options="repositoryForWorktreeOptions"
          />
          <span class="field-hint">The worktree will be created inside the selected repository directory.</span>
        </label>

        <label title="This text is written to TASK.md and sent as the initial prompt to the Worker agent.">
          <span>Task assignment</span>
          <textarea
            v-model="draft.task.description"
            rows="4"
            placeholder="Describe the task for the Worker agent"
            :maxlength="TASK_BRIEF_MAX_CHARS"
          />
          <span class="field-hint">{{ TASK_BRIEF_HINT }}</span>
          <span
            class="field-hint field-counter"
            :class="{ 'field-counter--near-limit': taskDescriptionLength > TASK_BRIEF_MAX_CHARS * 0.9 }"
          >
            {{ formatBriefCounter(taskDescriptionLength) }}
          </span>
        </label>
        <div class="grid">
          <label>
            <span>Max rounds</span>
            <input v-model.number="draft.task.maxRounds" type="number" min="1" max="100" />
          </label>
        </div>
        <!-- Worker agent configuration -->
        <AgentProviderConfig
          v-model:provider="draft.workerProvider"
          v-model:panel-command="workerPanel.command"
          v-model:command-override="draft.workerCommandOverride"
          role="worker"
          :provider-options="providerOptions"
        />

        <!-- Judge agent configuration -->
        <AgentProviderConfig
          v-model:provider="draft.judgeProvider"
          v-model:panel-command="judgePanel.command"
          v-model:command-override="draft.judgeCommandOverride"
          role="judge"
          :provider-options="providerOptions"
        />

        <label
          v-if="showJiraMcpOption"
          class="internal-mcp-option"
          title="Controls Jira tools for agent sessions started in this workspace."
        >
          <input
            v-model="draft.jiraMcpEnabled"
            type="checkbox"
            data-testid="jira-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow Jira MCP for agents
          <span class="internal-mcp-hint">
            Lets supported agents use enabled Jira connections in this profile from this workspace.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-else
              >Applies to new agent sessions. Restart existing agent tabs after changing this setting.</template
            >
          </span>
        </label>
        <template v-if="showRepositoryMcpOptions">
          <label
            v-for="option in repositoryMcpOptions"
            :key="option.flag"
            class="internal-mcp-option"
            :title="option.title"
          >
            <input
              v-model="draft[option.flag]"
              type="checkbox"
              :data-testid="option.testId"
              :disabled="internalMcpLocked && draft[option.flag] !== true"
            />
            {{ option.label }}
            <span class="internal-mcp-hint">
              {{ option.hint }}
              {{ internalMcpLocked ? REPOSITORY_MCP_REMOTE_HINT : REPOSITORY_MCP_APPLY_HINT }}
            </span>
          </label>
        </template>

        <WorkspaceSandboxSection
          v-if="isCreatingTask"
          v-model:enabled="taskIsolated"
          task
          :forced="parentIsolated"
          :locked="internalMcpLocked"
          :workspace-path="draft.cwd"
          @update:workspace-path="draft.cwd = $event"
        />

        <p v-if="isCreatingTask && !claudeAvailable && workerNeedsClaudeWarning" class="warning-box">
          Claude Code CLI (claude) was not found on your PATH. The selected provider requires it.
        </p>

        <p v-if="isCreatingTask && draft.useWorktree" class="info-box">
          The agent will work in <code>{{ worktreePreviewPath }}</code>. Control files, git commits, and all changes
          stay isolated in this worktree.
        </p>
        <p v-else class="info-box">
          Control files are managed automatically. Refine the Task brief or Judge instructions any time from the
          Dashboard's Assignment tab.
        </p>
      </template>

      <!-- Terminal / Azure workspace: panel editor -->
      <template v-else>
        <p v-if="isProviderInbox" class="info-box">
          This workspace is the {{ providerInfo?.label }} parent. Its checkout root is used for managed review
          checkouts, and these tabs are copied into each new review subworkspace.
        </p>
        <label
          v-if="showInternalMcpOption"
          class="internal-mcp-option"
          :title="
            isProviderInbox
              ? 'Sets the default for newly created New Branch and manual PR workspaces. Existing workspaces keep their own setting. Restart open agent sessions after changing it.'
              : 'Controls whether agents in this workspace can access strIDEterm task tools. Restart open agent sessions after changing it.'
          "
        >
          <input
            v-model="draft.internalMcpEnabled"
            type="checkbox"
            data-testid="internal-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow internal MCP for agents
          <span class="internal-mcp-hint">
            Lets directly launched local Claude Code, Codex, GitHub Copilot or OpenCode agents create and monitor tasks
            or companion reviews in strIDEterm.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-if="isProviderInbox">
              Applies to new workspaces created with New Branch or opened manually for a PR. Existing workspaces keep
              their own setting.
            </template>
            <template v-else
              >Applies to agent sessions started after saving. Restart open agent sessions to apply changes.</template
            >
          </span>
        </label>
        <label
          v-if="showInternalMcpOption"
          class="internal-mcp-option"
          :title="
            isProviderInbox
              ? 'Sets the default for newly created New Branch and manual PR workspaces. Existing workspaces keep their own setting. Restart open agent sessions after changing it.'
              : 'Controls whether agents in this workspace can run commands and transfer files on your saved Built-in SSH hosts. Restart open agent sessions after changing it.'
          "
        >
          <input
            v-model="draft.sshMcpEnabled"
            type="checkbox"
            data-testid="ssh-tools-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow SSH tools for agents
          <span class="internal-mcp-hint">
            Lets directly launched local Claude Code or Codex agents list your saved Built-in SSH hosts, run commands on
            them and upload or download files between them and this workspace's folders, with each host's saved sign-in.
            Shell, WSL, SSH and custom-launcher tabs are not affected, and hosts using System SSH or WSL are not
            offered. To enable it for one tab only, use "SSH tools for this tab" in Edit tab instead.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-if="isProviderInbox">
              Applies to new workspaces created with New Branch or opened manually for a PR. Existing workspaces keep
              their own setting.
            </template>
            <template v-else
              >Applies to agent sessions started after saving. Restart open agent sessions to apply changes.</template
            >
          </span>
        </label>
        <label
          v-if="showJiraMcpOption"
          class="internal-mcp-option"
          :title="
            internalMcpLocked
              ? 'Jira MCP can be enabled in the desktop app.'
              : 'Controls Jira tools for agent sessions started in this workspace.'
          "
        >
          <input
            v-model="draft.jiraMcpEnabled"
            type="checkbox"
            data-testid="jira-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow Jira MCP for agents
          <span class="internal-mcp-hint">
            Lets supported agents use enabled Jira connections in this profile from this workspace.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-else>Applies to agent sessions started after saving.</template>
          </span>
        </label>
        <template v-if="showRepositoryMcpOptions">
          <label
            v-for="option in repositoryMcpOptions"
            :key="option.flag"
            class="internal-mcp-option"
            :title="option.title"
          >
            <input
              v-model="draft[option.flag]"
              type="checkbox"
              :data-testid="option.testId"
              :disabled="internalMcpLocked && draft[option.flag] !== true"
            />
            {{ option.label }}
            <span class="internal-mcp-hint">
              {{ option.hint }}
              {{ internalMcpLocked ? REPOSITORY_MCP_REMOTE_HINT : REPOSITORY_MCP_APPLY_HINT }}
            </span>
          </label>
        </template>
        <WorkspaceSandboxSection
          v-if="showSandboxOption"
          v-model:enabled="draft.sandboxEnabled"
          v-model:keychain-read="draft.sandboxKeychainRead"
          v-model:host-commands="draft.sandboxHostCommands"
          :workspace-id="(props.workspace as { id?: string } | null)?.id"
          :locked="internalMcpLocked"
          :workspace-path="draft.cwd"
          @update:workspace-path="draft.cwd = $event"
        />
        <PanelEditor
          v-model:panels="draft.panels"
          :tab-templates="tabTemplates"
          :heading="isProviderInbox ? 'Review workspace tabs' : 'Terminal tabs'"
          :allow-ssh="!isProviderInbox"
        />
        <WorkspaceReviewAgentSection
          v-if="isProviderInbox"
          v-model:preparation-expanded="preparationExpanded"
          v-model:preparation-connection-id="preparationConnectionId"
          v-model:preparation-project-name="preparationProjectName"
          v-model:preparation-search="preparationSearch"
          v-model:selected-preparation-repository-keys="selectedPreparationRepositoryKeys"
          v-model:preparation-panel-id="preparationPanelId"
          :provider-info="providerInfo"
          :preparation-loading="preparationLoading"
          :submitting="submitting"
          :preparation-connection-options="preparationConnectionOptions"
          :preparation-project-options="preparationProjectOptions"
          :preparation-repositories="preparationRepositories"
          :preparation-server-search="preparationServerSearch"
          :preparation-partial="preparationPartial"
          :preparation-panel-options="preparationPanelOptions"
          :preparation-error="preparationError"
          :can-prepare-agent="canPrepareAgent"
          @load-preparation-repositories="loadPreparationRepositories"
          @toggle-all-preparation-repositories="toggleAllPreparationRepositories"
          @schedule-preparation-search="schedulePreparationSearch"
          @prepare-review-agent="prepareReviewAgent"
        />
      </template>

      <!-- Detach review link — workspace is linked to a PR / MR review -->
      <div v-if="canDetachReview" class="review-link-section">
        <div class="review-link-banner">
          <strong>Linked to PR review</strong>
          <span class="review-link-banner__detail">{{ reviewLinkLabel }}</span>
        </div>
        <p class="review-link-hint">
          Detaching makes this a normal workspace — git operations like Rebase, Merge, Push, and Force push become
          available again. The PR data on the server is not touched. Click "Save workspace" to apply.
        </p>
        <button type="button" class="button button--ghost button--danger" @click="detachReview">
          Detach from PR review
        </button>
      </div>

      <!-- Multi-repo detection banner (non-task, non-review, non-nested workspaces) -->
      <WorkspaceMultiRepoSection
        v-if="showMultiRepoSection"
        v-model:repo-mode="repoMode"
        v-model:enable-multi-repo="enableMultiRepo"
        v-model:include-parent-as-repo="includeParentAsRepo"
        v-model:git-roots="draft.gitRoots"
        :child-repo-count="childRepoCount"
        :rescanning="rescanning"
        :rescan-error="rescanError"
        :can-create-per-repo="canCreatePerRepo"
        :per-repo-selection="perRepoSelection"
        :cwd-probe-result="cwdProbeResult"
        :existing-workspace-cwds="existingWorkspaceCwds"
        :cwd-is-git-repo="cwdIsGitRepo"
        :repo-base-name="repoBaseName"
        :normalize-cwd-key="normalizeCwdKey"
        @rescan-directory="rescanDirectory"
        @select-all-per-repo="selectAllPerRepo"
        @toggle-per-repo="togglePerRepo"
      />

      <div v-if="errorMessage" class="dialog__error" role="alert">
        <span class="dialog__error-icon" aria-hidden="true">⚠</span>
        <span class="dialog__error-text">{{ errorMessage }}</span>
      </div>

      <footer class="dialog__footer">
        <button type="button" class="button button--ghost" :disabled="submitting" @click="emit('cancel')">
          Cancel
        </button>
        <button
          type="submit"
          class="button"
          :disabled="!canSubmit || submitting || (repoMode === 'per-repo' && perRepoSelection.length === 0)"
        >
          {{
            submitting
              ? "Creating\u2026"
              : repoMode === "per-repo"
                ? `Create ${perRepoSelection.length} workspace${perRepoSelection.length === 1 ? "" : "s"}`
                : isCreatingTask
                  ? "Create workspace"
                  : "Save workspace"
          }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { reactive, computed, inject, ref, watch, onMounted, useAttrs } from "vue";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import { cloneWorkspace, createEmptyWorkspace } from "../../workspace-state.js";
import { APP_CONFIG } from "../../../config/app-config.js";
import { safeColor } from "../../app/helpers.js";
import { TASK_BRIEF_MAX_CHARS, TASK_BRIEF_HINT, formatBriefCounter } from "../../app/task-brief.js";
import { useAppStore } from "../../stores/app.js";
import { useDirectoryPicker } from "../../composables/useDirectoryPicker.js";
import { rlog } from "../../lib/renderer-log.js";
import { BADGE_ICONS } from "../../lib/badge-icons.js";
import HelpTooltip from "../common/HelpTooltip.vue";
import { DEFAULT_JUDGE_PROVIDER, DEFAULT_WORKER_PROVIDER, PROVIDER_CHOICES } from "../../lib/agent-providers.js";
import {
  REVIEW_PROVIDERS,
  isProviderInboxKind,
  providerFromWorkspaceKind,
  reviewProviderInfo,
} from "../../../electron/shared/review-providers.js";
import PanelEditor from "./PanelEditor.vue";
import WorkspaceSandboxSection from "./WorkspaceSandboxSection.vue";
import WorkspaceMultiRepoSection from "./WorkspaceMultiRepoSection.vue";
import WorkspaceReviewAgentSection from "./WorkspaceReviewAgentSection.vue";
import { cloneSandboxHostCommands, isBlankSandboxHostCommand } from "../../../electron/shared/sandbox.js";
import CustomSelect from "../common/CustomSelect.vue";
import AgentProviderConfig from "./AgentProviderConfig.vue";
import { parseAgentCommand } from "../../../electron/shared/agent-ssh.js";
import type {
  PanelEntry,
  PreparationConnection,
  PreparationRepository,
  ProbeResult,
  WorkspaceDraft,
} from "./workspace-dialog-types.js";
import { useReviewAgentPreparation } from "./useReviewAgentPreparation.js";

defineOptions({ inheritAttrs: false });

interface TabTemplate {
  title: string;
  command: string;
  icon?: string;
}

interface Props {
  workspace?: Record<string, unknown> | null;
  tabTemplates?: TabTemplate[];
  creating?: boolean;
  templateDraft?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  workspace: null,
  creating: false,
  templateDraft: false,
});

// Intentionally NOT declaring "submit" in defineEmits — Vue strips declared
// events from $attrs, which would make attrs.onSubmit undefined and silently
// swallow any rejection from the parent's async submit handler. Treating
// onSubmit as a regular callback prop via useAttrs lets us await + catch.
const emit = defineEmits<{
  cancel: [];
}>();
const attrs = useAttrs();

const api = inject<Transport>(apiKey);
const { canBrowse, browsingHost, hostLabel, pickDirectory } = useDirectoryPicker(api);

const cwdPlaceholder = APP_CONFIG.ui.defaultProjectCwdPlaceholder;

// Build a mutable reactive draft
const rawDraft = (props.workspace ? cloneWorkspace(props.workspace) : createEmptyWorkspace()) as WorkspaceDraft;
rawDraft.color = safeColor(rawDraft.color);
// A task marker is a backend safety boundary, so an ordinary workspace must
// never acquire one merely because it passed through this shared dialog.
if ((rawDraft.kind === "task" || props.creating) && !rawDraft.task) {
  rawDraft.task = { description: "", maxRounds: 10 };
}
if (!rawDraft.workerProvider) rawDraft.workerProvider = { ...DEFAULT_WORKER_PROVIDER };
if (!rawDraft.judgeProvider) rawDraft.judgeProvider = { ...DEFAULT_JUDGE_PROVIDER };
// Backward compat with old workspaces: ensure skipPermissions default
if (rawDraft.kind === "task" || props.creating) {
  for (const key of ["workerProvider", "judgeProvider"] as const) {
    const provider = rawDraft[key];
    if (provider.skipPermissions === undefined) {
      const p = PROVIDER_CHOICES.find((c) => c.id === provider.providerId);
      provider.skipPermissions = p?.defaultSkipPermissions ?? false;
    }
  }
}
if (rawDraft.workerCommandOverride === undefined) rawDraft.workerCommandOverride = false;
if (rawDraft.judgeCommandOverride === undefined) rawDraft.judgeCommandOverride = false;
if (!("gitRoots" in rawDraft)) rawDraft.gitRoots = [];
if (!("repositoryForWorktree" in rawDraft)) rawDraft.repositoryForWorktree = "";
// Task workspaces never carry the grants; everything else defaults to off.
if (rawDraft.kind === "task") {
  delete rawDraft.internalMcpEnabled;
  delete rawDraft.sshMcpEnabled;
} else {
  rawDraft.internalMcpEnabled = rawDraft.internalMcpEnabled === true;
  rawDraft.sshMcpEnabled = rawDraft.sshMcpEnabled === true;
}
if (rawDraft.kind === "docker" || isProviderInboxKind(rawDraft.kind)) {
  delete rawDraft.jiraMcpEnabled;
  delete rawDraft.githubMcpEnabled;
  delete rawDraft.giteaMcpEnabled;
  delete rawDraft.gitlabMcpEnabled;
} else {
  rawDraft.jiraMcpEnabled = rawDraft.jiraMcpEnabled === true;
  rawDraft.githubMcpEnabled = rawDraft.githubMcpEnabled === true;
  rawDraft.gitlabMcpEnabled = rawDraft.gitlabMcpEnabled === true;
  rawDraft.giteaMcpEnabled = rawDraft.giteaMcpEnabled === true;
}
delete rawDraft.sandboxAllowedDomains;
delete rawDraft.sandboxBlockedDomains;
if (rawDraft.kind === "docker") {
  delete rawDraft.sandboxEnabled;
  delete rawDraft.sandboxKeychainRead;
  delete rawDraft.sandboxHostCommands;
} else {
  rawDraft.sandboxEnabled = rawDraft.sandboxEnabled === true;
  rawDraft.sandboxKeychainRead = rawDraft.sandboxKeychainRead === true;
  rawDraft.sandboxHostCommands = cloneSandboxHostCommands(rawDraft.sandboxHostCommands);
}
const draft = reactive(rawDraft);

const store = useAppStore();
// A new workspace starts from the desktop's default for isolation. A remote client never applies it: the
// runtime starts what a remote client creates off, whatever this box says.
if (
  (!props.workspace || props.templateDraft) &&
  !props.creating &&
  rawDraft.kind !== "docker" &&
  !store.isRemoteTransport &&
  store.payload?.appState?.settings?.isolateNewWorkspaces === true
) {
  draft.sandboxEnabled = true;
}

const preparationConnections = computed(() => {
  const provider = providerFromWorkspaceKind(draft.kind);
  if (!provider) return [];
  const integrations = store.payload?.appState?.settings?.integrations as
    Record<string, { connections?: PreparationConnection[] }> | undefined;
  const key = REVIEW_PROVIDERS[provider].settingsKey;
  const activeProfileId = String(draft.profileId || store.myActiveProfileId || "default");
  return (integrations?.[key]?.connections || []).filter(
    (connection) => connection.enabled !== false && String(connection.profileId || "default") === activeProfileId,
  );
});
const preparationPanels = computed(() =>
  (draft.panels || []).filter((panel) => !panel.launch && !!parseAgentCommand(panel.command)),
);
const preparationConnectionOptions = computed(() =>
  preparationConnections.value.map((connection) => ({
    value: connection.id,
    label: connection.label || connection.id,
  })),
);
const preparationProjectOptions = computed(() =>
  preparationProjects.value.map((project) => ({ value: project.name, label: project.name })),
);
const preparationPanelOptions = computed(() =>
  preparationPanels.value.map((panel) => ({ value: panel.id, label: panel.title || panel.command })),
);
const preparationConnectionId = ref("");
const preparationProjectName = ref("");
const selectedPreparationRepositoryKeys = ref<string[]>([]);
const preparationPanelId = ref("");
const preparationProjects = ref<{ name: string }[]>([]);
const preparationRepositories = ref<PreparationRepository[]>([]);
// GitLab: only the first pages of the project list are read; the server searches the rest.
const preparationSearch = ref("");
const preparationPartial = ref(false);
const preparationLoading = ref(false);
const preparationError = ref("");
const preparationExpanded = ref(false);
const canPrepareAgent = computed(
  () =>
    preparationConnections.value.some((connection) => connection.id === preparationConnectionId.value) &&
    (!providerInfo.value?.capabilities.hasProjectLevel || !!preparationProjectName.value) &&
    selectedPreparationRepositoryKeys.value.length > 0 &&
    selectedPreparationRepositoryKeys.value.every((key) =>
      preparationRepositories.value.some((repository) => repository.key === key),
    ) &&
    preparationPanels.value.some((panel) => panel.id === preparationPanelId.value) &&
    typeof attrs.onPrepareAgent === "function",
);

watch(
  preparationConnections,
  (connections) => {
    if (!connections.some((connection) => connection.id === preparationConnectionId.value)) {
      preparationConnectionId.value = connections.length === 1 ? connections[0].id : "";
      preparationProjectName.value = "";
      preparationProjects.value = [];
      preparationRepositories.value = [];
    }
  },
  { immediate: true },
);
watch(
  preparationPanels,
  (panels) => {
    if (!panels.some((panel) => panel.id === preparationPanelId.value)) {
      preparationPanelId.value = panels.length === 1 ? panels[0].id : "";
    }
  },
  { immediate: true },
);
watch(preparationConnectionId, () => {
  if (preparationExpanded.value) void loadPreparationProjects();
});
watch(preparationExpanded, (expanded) => {
  if (expanded) void loadPreparationProjects();
});

const isDocker = computed(() => draft.kind === "docker");
const isProviderInbox = computed(() => isProviderInboxKind(draft.kind));
const providerInfo = computed(() => {
  const id = providerFromWorkspaceKind(draft.kind);
  return id ? REVIEW_PROVIDERS[id] : null;
});
// GitLab lists can be huge: its project picker asks the server to search instead of filtering locally.
const preparationServerSearch = computed(() => providerInfo.value?.capabilities.hasServerRepoSearch === true);
const isTask = computed(() => draft.kind === "task");
const isCreatingTask = computed(() => isTask.value && props.creating);
const showInternalMcpOption = computed(() => !isTask.value && !isDocker.value);
const showSandboxOption = computed(() => !isTask.value && !isDocker.value);
const repositoryMcpOptions = computed(() =>
  (
    [
      {
        flag: "githubMcpEnabled",
        testId: "github-mcp-checkbox",
        label: "Allow GitHub MCP for agents (read and write)",
        title:
          "Agents in this workspace can read AND write GitHub through the strIDEterm MCP, with the account of this profile's GitHub connections, without asking you.",
        hint: "Lets supported agents search and read issues, pull requests and workflow runs, and also create and edit issues, comment, open and merge pull requests, run workflows and start development in any repository the connection can reach, using the connection's account and without asking you first. Enable it only for work you trust the agent with.",
      },
      {
        flag: "gitlabMcpEnabled",
        testId: "gitlab-mcp-checkbox",
        label: "Allow GitLab MCP for agents (read and write)",
        title: "Agents in this workspace can read and write GitLab with this profile's connections without asking you.",
        hint: "Lets supported agents read merge requests, pipelines and job logs, create or merge requests, and retry or cancel jobs using this profile’s GitLab connections, without asking you first.",
      },
      {
        flag: "giteaMcpEnabled",
        testId: "gitea-mcp-checkbox",
        label: "Allow Gitea MCP for agents (read and write)",
        title: "Agents in this workspace can read and write Gitea with this profile's connections without asking you.",
        hint: "Lets supported agents read and edit issues, review and merge pull requests and run workflows using this profile’s Gitea connections.",
      },
    ] as const
  ).filter((option) => option.flag !== "giteaMcpEnabled" || !store.isRemoteTransport),
);
const REPOSITORY_MCP_APPLY_HINT =
  "Turning it on applies to agent tabs started after saving. Changing it disconnects strIDEterm tools in open agent tabs until they are restarted.";
const REPOSITORY_MCP_REMOTE_HINT = "On a remote device you can turn this off, but only the desktop app can turn it on.";
const showJiraMcpOption = computed(() => !isDocker.value && !isProviderInbox.value && !draft.quickfix);
const showRepositoryMcpOptions = computed(() => !isDocker.value && !isProviderInbox.value);
const internalMcpLocked = computed(() => store.isRemoteTransport);
const taskDescriptionLength = computed(() => (draft.task?.description || "").length);

const submitting = ref(false);
// Inline error surface — shown as a banner above the footer when the parent
// onSubmit handler rejects (e.g. backend git error). Cleared on each submit
// attempt so stale errors don't linger after the user corrects the input.
const errorMessage = ref("");

// Git-repo probe result for the current cwd. null = unknown (still loading
// or API unavailable), true = git repo, false = plain directory. Used to
// gate the "Create in git worktree" checkbox so the user can't pick an
// impossible path that would fail at submit time.
const cwdIsGitRepo = ref<boolean | null>(null);
const cwdProbeResult = ref<ProbeResult | null>(null); // { isGitRepo, childRepos, truncated }
const rescanning = ref(false);
const rescanError = ref("");
// Track whether the user has edited the Name field — once they have, we
// stop overwriting it with the auto-filled "{folder} · {branch}" pattern.
const nameAutoGenerated = ref(!(draft.name || "").trim());

function basenameOf(p: string) {
  const trimmed = String(p || "")
    .trim()
    .replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function buildAutoName() {
  const base = basenameOf(draft.cwd);
  if (!base) return "";
  const branch = (draft.worktreeBranch || "").trim();
  return draft.useWorktree && branch ? `${base} - ${branch}` : base;
}

// Auto-fill Name from cwd basename (+ branch when worktree is on). Stops
// overwriting as soon as the user types something that doesn't match the
// auto-generated pattern — their edit wins.
watch(
  [() => draft.cwd, () => draft.useWorktree, () => draft.worktreeBranch],
  () => {
    if (!isCreatingTask.value || !nameAutoGenerated.value) return;
    const next = buildAutoName();
    if (next) draft.name = next;
  },
  { immediate: true },
);
watch(
  () => draft.name,
  (val) => {
    if (!isCreatingTask.value) return;
    if (!val) {
      nameAutoGenerated.value = true;
      return;
    }
    if (val !== buildAutoName()) nameAutoGenerated.value = false;
  },
);

// Probe whether the cwd is a git repo and detect child repos for multi-root.
// Debounced so typing into the path field doesn't spam the backend.
let gitProbeTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => draft.cwd,
  (cwd) => {
    if (gitProbeTimer) clearTimeout(gitProbeTimer);
    const trimmed = (cwd || "").trim();
    if (!trimmed) {
      cwdIsGitRepo.value = null;
      cwdProbeResult.value = null;
      return;
    }
    // While the probe is in flight treat state as unknown — avoids a
    // frame of "(not a git repo)" when the user is mid-typing a valid path.
    if (isCreatingTask.value) cwdIsGitRepo.value = null;
    gitProbeTimer = setTimeout(async () => {
      if ((draft.cwd || "").trim() !== trimmed) return;
      try {
        const [repoResult, probeResult] = await Promise.all([
          api?.checkIsGitRepo ? api.checkIsGitRepo(trimmed) : null,
          api?.probeDirectory ? api.probeDirectory(trimmed).catch(() => null) : null,
        ]);
        const typedRepoResult = repoResult as { isGitRepo?: boolean } | null;
        const typedProbeResult = probeResult as ProbeResult | null;
        if ((draft.cwd || "").trim() !== trimmed) return;
        if (typedRepoResult !== null) {
          cwdIsGitRepo.value = !!typedRepoResult?.isGitRepo;
          if (isCreatingTask.value && !typedRepoResult?.isGitRepo && draft.useWorktree) {
            draft.useWorktree = false;
          }
        }
        cwdProbeResult.value = typedProbeResult;
      } catch {
        // On probe failure, stay permissive — don't block on a transient error.
        cwdIsGitRepo.value = null;
        cwdProbeResult.value = null;
      }
    }, 350);
  },
  { immediate: true },
);

// Claude availability (cached in payload, re-checked before dialog opens)
const claudeAvailable = computed(() => store.payload?.environment?.claudeAvailable !== false);

// §14: parent workspace lookup for task workspaces
const parentWorkspace = computed(() => {
  if (!isCreatingTask.value) return null;
  const normCwd = (draft.cwd || "")
    .replace(/[\\/]+$/, "")
    .replace(/\\/g, "/")
    .toLowerCase();
  if (!normCwd) return null;
  const activeProfileId = store.myActiveProfileId || "default";
  return (
    (store.filteredWorkspaces || []).find(
      (ws) =>
        ws.kind !== "task" &&
        ws.kind !== "automation" &&
        (ws.profileId || "default") === activeProfileId &&
        (ws.cwd || "")
          .replace(/[\\/]+$/, "")
          .replace(/\\/g, "/")
          .toLowerCase() === normCwd,
    ) || null
  );
});
// Read from the payload, not from `filteredWorkspaces`, whose cache key does not change when isolation does.
const parentIsolated = computed(() => {
  const parentId = parentWorkspace.value?.id;
  if (!parentId) return false;
  return (store.payload?.appState?.workspaces || []).some(
    (workspace) => workspace.id === parentId && workspace.sandboxEnabled === true,
  );
});
// A task starts from its parent's isolation and can only add to it.
const taskIsolated = computed({
  get: () => parentIsolated.value || draft.sandboxEnabled === true,
  set: (value: boolean) => {
    draft.sandboxEnabled = value;
  },
});
const parentIsMultiRepo = computed(
  () => Array.isArray(parentWorkspace.value?.gitRoots) && parentWorkspace.value.gitRoots.length >= 2,
);
const parentGitRoots = computed(() => parentWorkspace.value?.gitRoots || []);

// Multi-repo detection
const childRepoCount = computed(() => cwdProbeResult.value?.childRepos?.length || 0);
// Hide when task workspace (shown differently via parent lookup) or parent is already multi-repo (no nesting)
const showMultiRepoSection = computed(
  () => !isReviewWorkspace.value && !isTask.value && !parentIsMultiRepo.value && childRepoCount.value >= 2,
);
const isReviewWorkspace = computed(() => isProviderInbox.value || !!draft.review?.prKey);
// True for workspaces linked to a specific PR (any provider, any checkout
// mode). Azure parent workspaces (kind === "azure") don't have a prKey, so
// they're correctly excluded.
const canDetachReview = computed(() => !!draft.review?.prKey);
const reviewLinkLabel = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = draft.review as any;
  if (!r) return "";
  const info = reviewProviderInfo(r.provider);
  const provider = info?.label ?? r.provider ?? "";
  const repo = r.repository?.name || "";
  const prId = r.pullRequest?.number || r.pullRequest?.id || "";
  const sigil = info?.prIdPrefix ?? "#";
  const title = r.pullRequest?.title || "";
  const head = [provider, repo].filter(Boolean).join(" ");
  const tail = [prId ? `${info?.prNounShort ?? "PR"} ${sigil}${prId}` : "", title].filter(Boolean).join(" — ");
  return [head, tail].filter(Boolean).join(" · ");
});
function detachReview() {
  // Clear the review marker. Also strip the auto-set notes prefix (Azure /
  // GitHub managed review checkouts add it on creation, and the lifecycle
  // pass treats it as a re-attach hint), so the next backend poll doesn't
  // re-attach the metadata.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (draft as any).review = null;
  if (/^(Azure DevOps|GitHub|GitLab) review workspace for /.test(draft.notes || "")) {
    draft.notes = "";
  }
}
const enableMultiRepo = computed({
  get: () => (draft.gitRoots?.length || 0) >= 2,
  set: (val) => {
    if (val) {
      draft.gitRoots = [...(cwdProbeResult.value?.childRepos || [])].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "accent" }),
      );
    } else {
      draft.gitRoots = [];
    }
  },
});
const includeParentAsRepo = computed({
  get: () => !!(cwdIsGitRepo.value && draft.gitRoots?.includes && draft.gitRoots.includes(draft.cwd)),
  set: (val) => {
    if (!draft.gitRoots) draft.gitRoots = [];
    if (val && !draft.gitRoots.includes(draft.cwd)) {
      draft.gitRoots = [draft.cwd, ...draft.gitRoots].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "accent" }),
      );
    } else if (!val) {
      draft.gitRoots = draft.gitRoots.filter((r) => r !== draft.cwd);
    }
  },
});

const cwdHelp = computed(() => {
  if (isTask.value) return "";
  if (isProviderInbox.value)
    return `The folder under which strIDEterm creates the checkouts for ${providerInfo.value?.prNoun ?? "pull request"} reviews.`;
  return "The folder this workspace works in. New tabs start here unless a tab sets its own folder, and the Git and Files panes show this folder.";
});

function repoBaseName(repo: string): string {
  return repo.split(/[\\/]/).filter(Boolean).at(-1) || repo;
}
function normalizeCwdKey(cwd: string): string {
  return (cwd || "")
    .replace(/[\\/]+$/, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

// Creating one workspace per child repository only makes sense for a new workspace — an edit has one identity.
const isExistingWorkspace = computed(() => {
  const id = (props.workspace as { id?: string } | null)?.id;
  return !!id && (store.payload?.appState?.workspaces || []).some((ws) => ws.id === id);
});
const canCreatePerRepo = computed(() => !isExistingWorkspace.value && !isDocker.value);
const perRepoMode = ref(false);
const perRepoSelection = ref<string[]>([]);
const existingWorkspaceCwds = computed(() => {
  const profileId = String(draft.profileId || store.myActiveProfileId || "default");
  return new Set(
    (store.payload?.appState?.workspaces || [])
      .filter((ws) => ws.kind !== "task" && String(ws.profileId || "default") === profileId)
      .map((ws) => normalizeCwdKey(String(ws.cwd || ""))),
  );
});
function defaultPerRepoSelection(): string[] {
  return (cwdProbeResult.value?.childRepos || []).filter(
    (repo) => !existingWorkspaceCwds.value.has(normalizeCwdKey(repo)),
  );
}
const repoMode = computed<"single" | "multi" | "per-repo">({
  get: () =>
    perRepoMode.value && showMultiRepoSection.value ? "per-repo" : enableMultiRepo.value ? "multi" : "single",
  set: (mode) => {
    perRepoMode.value = mode === "per-repo";
    enableMultiRepo.value = mode === "multi";
    if (mode === "per-repo") perRepoSelection.value = defaultPerRepoSelection();
  },
});
watch(
  () => cwdProbeResult.value?.childRepos,
  () => {
    if (perRepoMode.value) perRepoSelection.value = defaultPerRepoSelection();
  },
);
function togglePerRepo(repo: string, checked: boolean): void {
  const rest = perRepoSelection.value.filter((r) => r !== repo);
  perRepoSelection.value = checked ? [...rest, repo] : rest;
}
function selectAllPerRepo(all: boolean): void {
  perRepoSelection.value = all ? [...(cwdProbeResult.value?.childRepos || [])] : [];
}

// Provider availability — populated asynchronously from checkProviders()
const providerAvailability = ref<Record<string, { available?: boolean }>>({});

onMounted(async () => {
  if (api?.checkProviders) {
    try {
      const result = (await api.checkProviders?.()) as Record<string, { available?: boolean }> | undefined;
      if (result) providerAvailability.value = result;
    } catch (err) {
      rlog("warn", "WorkspaceDialog: checkProviders failed, provider availability may be stale", {
        err: (err as Error)?.message || String(err),
      });
    }
  }
});

const workerNeedsClaudeWarning = computed(() => {
  const pid = draft.workerProvider?.providerId || draft.judgeProvider?.providerId;
  return pid === "claude" || !pid;
});

const providerOptions = computed(() =>
  PROVIDER_CHOICES.map((p) => ({
    value: p.id,
    label: `${p.name}${providerAvailability.value[p.id]?.available === false ? " (not found)" : ""}`,
    disabled: providerAvailability.value[p.id]?.available === false,
  })),
);

const repositoryForWorktreeOptions = computed(() =>
  parentGitRoots.value.map((root: string) => ({
    value: root,
    label: `${root.split(/[\\/]/).filter(Boolean).at(-1)} — ${root}`,
  })),
);

// For task workspaces: direct references to worker/judge panels for editing
const workerPanel = computed(
  () => draft.panels?.find((p) => p.id === draft.task?.workerPanelId) || { command: "claude" },
);
const judgePanel = computed(
  () => draft.panels?.find((p) => p.id === draft.task?.judgePanelId) || { command: "claude" },
);

// --- Worktree branch auto-generation (task creation only) ---
const branchAutoGenerated = ref(true);

function slugifyBranch(text: string) {
  if (!text) return "";
  return (
    "task/" +
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60)
  );
}

watch(
  () => draft.task?.description,
  (desc) => {
    if (!isCreatingTask.value || !draft.useWorktree || !branchAutoGenerated.value) return;
    draft.worktreeBranch = slugifyBranch(desc ?? "");
  },
);
watch(
  () => draft.worktreeBranch,
  (val, oldVal) => {
    if (!isCreatingTask.value) return;
    if (!val && oldVal) {
      branchAutoGenerated.value = true;
      return;
    }
    if (val && val !== slugifyBranch(draft.task?.description || "")) {
      branchAutoGenerated.value = false;
    }
  },
);

const {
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
} = useReviewAgentPreparation({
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
});

async function handleSubmit() {
  if (props.templateDraft && !canSubmit.value) return;
  const result = {
    ...draft,
    name: draft.name.trim(),
    icon: draft.icon.trim() || APP_CONFIG.ui.defaultProjectIcon,
    cwd: draft.cwd.trim(),
    notes: draft.notes.trim(),
    // Rows the user added and left empty are not host commands.
    ...(draft.sandboxHostCommands
      ? { sandboxHostCommands: draft.sandboxHostCommands.filter((item) => !isBlankSandboxHostCommand(item)) }
      : {}),
  };

  if (isCreatingTask.value) {
    // §14: When the parent is multi-repo and a worktree is requested, use the selected repo as the effective cwd.
    if (draft.useWorktree && parentIsMultiRepo.value && draft.repositoryForWorktree) {
      result.cwd = draft.repositoryForWorktree;
    }
    result.sandboxEnabled = taskIsolated.value;
    // Propagate the known parent workspace ID so the handler doesn't need to re-detect it.
    if (parentWorkspace.value) {
      result.parentWorkspaceId = parentWorkspace.value.id;
    }
    // Non-worktree task inside a multi-repo parent inherits gitRoots so the git pane works.
    if (!draft.useWorktree && parentIsMultiRepo.value) {
      result.gitRoots = parentGitRoots.value;
    }
  }

  if (!isDocker.value && !isTask.value) {
    // Existing manual tabs (including imported commands and resumed conversations) stay opt-in on edit.
    const manualTabs = new Set(
      ((props.workspace?.panels as PanelEntry[] | undefined) ?? [])
        .filter((panel) => panel.startup === APP_CONFIG.ui.manualPanelStartup)
        .map((panel) => panel.id),
    );
    result.panels = draft.panels.map((panel) => ({
      ...panel,
      title: panel.title.trim() || APP_CONFIG.ui.defaultPanelTitle,
      command: panel.command.trim() || "",
      startup: manualTabs.has(panel.id) ? APP_CONFIG.ui.manualPanelStartup : APP_CONFIG.ui.defaultPanelStartup,
    }));
    if (result.panels.length === 0) {
      const panelId = `panel-${crypto.randomUUID()}`;
      result.panels = [
        {
          id: panelId,
          title: APP_CONFIG.ui.defaultPanelTitle,
          command: "",
          shell: true,
          startup: APP_CONFIG.ui.defaultPanelStartup,
        },
      ];
    }
    if (!result.panels.some((p) => p.id === result.activePanelId)) {
      result.activePanelId = result.panels[0]?.id || "";
    }
  }

  if (repoMode.value === "per-repo") {
    await submitPerRepo(result);
    return;
  }

  submitting.value = true;
  errorMessage.value = "";
  try {
    // Call the parent-provided onSubmit directly (via attrs) rather than
    // emit so we can await the async handler and catch its rejection —
    // emit is fire-and-forget and would swallow backend errors, leaving
    // the dialog open with no feedback about what went wrong.
    await (attrs.onSubmit as ((result: unknown) => Promise<void>) | undefined)?.(result);
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

function buildPerRepoDrafts(template: WorkspaceDraft): WorkspaceDraft[] {
  const childRepos = cwdProbeResult.value?.childRepos || [];
  return childRepos
    .filter((repo) => perRepoSelection.value.includes(repo))
    .map((repo) => {
      const repoKey = normalizeCwdKey(repo);
      const panels = (template.panels || []).map((panel) => {
        const copy: PanelEntry = { ...panel, id: `panel-${crypto.randomUUID()}` };
        // A tab pinned to the parent directory (or a sibling repo) would open outside this repository.
        const panelKey = normalizeCwdKey(String(copy.cwd || ""));
        if (copy.cwd && panelKey !== repoKey && !panelKey.startsWith(`${repoKey}/`)) delete copy.cwd;
        return copy;
      });
      const activeIndex = Math.max(
        0,
        (template.panels || []).findIndex((panel) => panel.id === template.activePanelId),
      );
      return {
        ...JSON.parse(JSON.stringify(template)),
        id: `workspace-${crypto.randomUUID()}`,
        name: repoBaseName(repo).slice(0, 60),
        cwd: repo,
        gitRoots: [],
        panels,
        activePanelId: panels[activeIndex]?.id || "",
      } as WorkspaceDraft;
    });
}

async function submitPerRepo(template: WorkspaceDraft): Promise<void> {
  const drafts = buildPerRepoDrafts(template);
  const submitMany = attrs.onSubmitMany as
    ((drafts: WorkspaceDraft[], onCreated: (draft: WorkspaceDraft) => void) => Promise<void>) | undefined;
  if (!submitMany) {
    errorMessage.value = "Creating several workspaces is not available here.";
    return;
  }
  submitting.value = true;
  errorMessage.value = "";
  const created: string[] = [];
  try {
    await submitMany(drafts, (saved) => {
      created.push(saved.cwd);
      perRepoSelection.value = perRepoSelection.value.filter((repo) => repo !== saved.cwd);
    });
  } catch (err) {
    const failedOn = drafts.find((d) => !created.includes(d.cwd));
    const prefix = created.length
      ? `Created ${created.length} of ${drafts.length} workspaces; the rest are still selected. `
      : "";
    errorMessage.value = `${prefix}${failedOn ? `${failedOn.name}: ` : ""}${extractErrorMessage(err)}`;
  } finally {
    submitting.value = false;
  }
}

// Error surfaced by either the backend (Electron IPC forwards "Error: …")
// or a thrown Error from the parent handler. Strip the leading "Error:
// Error invoking remote method '…': Error:" prefix that Electron wraps
// around remote rejections — it's noise for end users.
function extractErrorMessage(err: unknown): string {
  const raw = (err as Error)?.message || String(err || "Unknown error");
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
}
</script>

<style scoped src="./workspace-dialog.css"></style>

<style scoped>
.internal-mcp-option {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}
.internal-mcp-option input[type="checkbox"] {
  width: auto;
  flex: none;
  margin: 0;
}
/* Undo the global `label span` field-caption style (overlay.css). */
.internal-mcp-hint {
  flex-basis: 100%;
  font-size: 11px;
  text-transform: none;
  letter-spacing: normal;
  color: var(--muted);
}
.appearance-details {
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.02);
  padding: 6px 10px;
}
.appearance-summary {
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
  user-select: none;
  padding: 2px 0;
}
.appearance-summary:hover {
  color: var(--text);
}
.appearance-details[open] .appearance-summary {
  margin-bottom: 8px;
  color: var(--text);
}
.appearance-content {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.icon-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, 32px);
  gap: 4px;
  max-height: 120px;
  overflow-y: auto;
  margin-top: 6px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.02);
}
.icon-picker__btn {
  padding: 0;
  width: 32px;
  height: 32px;
  font-size: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: 3px;
}
.accent-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.color-input {
  width: 48px;
  height: 36px;
  padding: 2px;
  cursor: pointer;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: transparent;
}
.color-preview {
  flex: 1;
  height: 36px;
  border-radius: 3px;
  border: 1px solid var(--border);
}
.info-box {
  color: var(--muted);
  font-size: 13px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px;
}
.warning-box {
  background: rgba(255, 152, 0, 0.12);
  border: 1px solid rgba(255, 152, 0, 0.3);
  color: #ffcc80;
  padding: 8px 12px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.5;
}
.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
}
.checkbox-label input[type="checkbox"] {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
}
.checkbox-label span {
  font-size: 13px;
}
.checkbox-label--disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.checkbox-label--disabled input[type="checkbox"] {
  cursor: not-allowed;
}
.field-hint--inline {
  display: inline;
  margin: 0 0 0 4px;
  font-style: italic;
}
.field-counter {
  text-align: right;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.field-counter--near-limit {
  color: var(--accent, #ffa424);
}
.review-link-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  background: rgba(255, 200, 100, 0.05);
}
.review-link-banner {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
  font-size: 13px;
}
.review-link-banner__detail {
  color: var(--muted);
}
.review-link-hint {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
</style>
