<template>
  <section
    class="dialog jira-inbox jira-branch-start"
    role="dialog"
    aria-modal="true"
    :aria-busy="branchBatchSubmitting ? 'true' : undefined"
    :aria-label="
      isBatch
        ? `Start development on ${branchBatchIssues.length} issues`
        : `Start development on ${selected.ref?.issueKey}`
    "
  >
    <header class="dialog__header">
      <div>
        <p class="eyebrow">
          Start development<template v-if="!isBatch"> · {{ selected.ref?.issueKey }}</template>
        </p>
        <h2>{{ isBatch ? `${branchBatchIssues.length} Jira issues` : selected.summary || selected.ref?.issueKey }}</h2>
      </div>
    </header>
    <p v-if="repoPreferenceNotice" class="jira-help" role="status">{{ repoPreferenceNotice }}</p>
    <p v-if="isBatch" class="jira-help">
      {{ branchBatchIssues.map(({ ref }) => ref.issueKey).join(", ") }}
      <template v-if="branchRepoName"> · {{ branchProviderFacts?.label }} · {{ branchRepoName }}</template>
    </p>
    <p v-else class="jira-help">
      Creates the branch in its own workspace, links it to {{ selected.ref?.issueKey }} and copies the issue — the
      description, every comment and the attachments — into <code>{{ issueDir }}</code> of the checkout. That folder is
      kept out of git.
    </p>
    <template v-if="!hasBranchConnections">
      <p class="jira-help" role="status">There is no Azure DevOps, GitHub or GitLab connection in this profile yet.</p>
      <div class="jira-branch-start__add">
        <button
          class="button button--ghost button--small"
          type="button"
          title="Set up an Azure DevOps connection so strIDEterm can list its repositories and branches."
          @click="addBranchConnection('azure')"
        >
          Add Azure DevOps connection…
        </button>
        <button
          class="button button--ghost button--small"
          type="button"
          title="Set up a GitHub connection so strIDEterm can list its repositories and branches."
          @click="addBranchConnection('github')"
        >
          Add GitHub connection…
        </button>
        <button
          class="button button--ghost button--small"
          type="button"
          title="Set up a GitLab connection so strIDEterm can list its projects and branches."
          @click="addBranchConnection('gitlab')"
        >
          Add GitLab connection…
        </button>
      </div>
    </template>
    <div v-else class="jira-branch-start__fields" :inert="branchBatchSubmitting">
      <label
        v-if="branchConnectionOptions.length > 1"
        title="The Azure DevOps, GitHub or GitLab connection used to list repositories and branches. Changing it clears the choices below."
        >Connection<CustomSelect
          v-model="branchConnectionKey"
          :options="branchConnectionOptions"
          placeholder="Choose connection"
          @change="onBranchConnectionChange"
      /></label>
      <label
        v-if="branchProviderFacts?.hasProjectLevel"
        :title="`The ${branchProviderFacts.label} project that holds the repository.`"
        >Project<CustomSelect
          v-model="branchProjectId"
          :options="branchProjectOptions"
          :placeholder="branchProjectsLoading ? 'Loading projects…' : 'Choose project'"
          :loading="branchProjectsLoading"
          :disabled="branchProjectsLoading || !branchConnectionKey"
          @change="loadBranchRepos"
      /></label>
      <label
        v-if="branchProviderFacts?.hasServerRepoSearch"
        :title="`Search the projects you can push to on the ${branchProviderFacts.label} server by name or path.`"
        >Search projects<input
          v-model="branchRepoSearch"
          type="search"
          placeholder="Search projects…"
          autocomplete="off"
          data-testid="jira-branch-repo-search"
          :disabled="!branchConnectionKey || branchReposLoading"
          @input="searchBranchRepos"
      /></label>
      <label title="The repository to clone into strIDEterm's own cache and create the branch in."
        >{{ branchProviderFacts?.repoNounTitle ?? "Repository"
        }}<CustomSelect
          v-model="branchRepoId"
          :options="branchRepoOptions"
          :placeholder="
            branchReposLoading
              ? `Loading ${branchProviderFacts?.repoNounPlural ?? 'repositories'}…`
              : `Choose ${branchProviderFacts?.repoNoun ?? 'repository'}`
          "
          :loading="branchReposLoading"
          :disabled="
            branchReposLoading || !branchConnectionKey || (branchProviderFacts?.hasProjectLevel && !branchProjectId)
          "
          @change="selectBranchRepo"
        /><span
          v-if="branchProviderFacts?.hasServerRepoSearch && branchReposPartial"
          class="field-hint"
          data-testid="jira-branch-repos-partial"
          >The project list is incomplete. Type in the search box to find the project.</span
        ></label
      >
      <label v-if="!emptyRepository" title="The new branch starts from the latest commit of this branch on the remote."
        >Base branch<CustomSelect
          v-model="branchBase"
          :options="branchBaseOptions"
          :placeholder="branchBasesLoading ? 'Loading branches…' : 'Select…'"
          :loading="branchBasesLoading"
          :disabled="branchBasesLoading || !branchRepoId"
      /></label>
      <p v-if="emptyRepository" class="jira-help" role="note" data-testid="jira-no-branches">
        <strong>{{ branchRepoName }} is empty.</strong> The workspace starts its first commit on the branch below.
      </p>
      <label
        v-if="emptyRepository"
        class="jira-branch-name"
        title="The branch that holds the first commit; it usually becomes the repository's default branch."
        >First branch<input v-model="initialBranch" autocomplete="off" spellcheck="false"
      /></label>
      <label
        v-else
        class="jira-branch-name"
        title="Name of the new branch. It is suggested from the issue key and summary; change it freely."
        >{{ isBatch ? `Branch for ${selected.ref?.issueKey}` : "New branch"
        }}<input v-model="branchName" placeholder="feature/ENG-1-login-fix"
      /></label>
      <div class="jira-branch-agent-row">
        <label
          class="jira-branch-agent"
          title="The agent that starts in the branch workspace and reads the instructions below. Choose No agent to only prepare the branch and the issue files."
          >Agent<CustomSelect v-model="branchAgent" :options="branchAgentOptions"
        /></label>
        <label
          v-if="branchAgent"
          title="Leave empty to keep the model of the agent's tab template, pick a suggestion, or type any model id your CLI supports."
          >Model<ModelCombobox v-model="branchModel" :options="branchModelChoices" empty-label="Template default"
        /></label>
        <label
          v-if="branchAgent && branchEffortOptions.length"
          title="Reasoning effort passed to the agent. Template default keeps whatever its tab template sets."
          >Effort<CustomSelect v-model="branchEffort" :options="branchEffortOptions"
        /></label>
        <label
          v-if="branchAgent && branchMode === 'implement'"
          title="Start an independent review after implementation."
        >
          Judge<CustomSelect v-model="branchJudge" :options="branchJudgeOptions" aria-label="Judge" />
        </label>
      </div>
      <p v-if="branchAgent && branchMode === 'implement' && branchJudge" class="jira-help">
        The Worker and Judge share the checkout. The task runner may create local commits.
      </p>
      <div
        class="jira-branch-task"
        :title="`Saved as ${taskPath} next to the issue; the agent is told to read it. Edit it freely.`"
      >
        <span class="jira-branch-task__head">
          {{ isBatch ? "Extra instructions for every issue" : "Instructions for the agent" }}
          <span class="segmented jira-branch-mode" role="tablist" aria-label="What the agent does first">
            <button
              type="button"
              role="tab"
              :aria-selected="branchMode === 'analyze'"
              :class="['segmented__btn', { 'segmented__btn--active': branchMode === 'analyze' }]"
              :title="`The agent studies the issue and the code, asks what is unclear, writes the assignment to ${specPath} and replies with a short summary. It changes no code until you tell it to.`"
              @click="branchMode = 'analyze'"
            >
              Analyze first
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="branchMode === 'implement'"
              :class="['segmented__btn', { 'segmented__btn--active': branchMode === 'implement' }]"
              title="The agent plans briefly and goes straight into the implementation, stopping to ask only when the issue is unclear or the change is large."
              @click="branchMode = 'implement'"
            >
              Implement
            </button>
          </span>
          <button
            v-if="!isBatch"
            class="button button--ghost button--small"
            type="button"
            title="Replace the text of this tab with its default instructions for this branch and repository."
            @click="resetBranchTask"
          >
            Reset
          </button>
        </span>
        <textarea
          v-if="isBatch"
          v-model="branchBatchTask"
          aria-label="Extra instructions for every issue"
          class="jira-branch-task__batch"
          rows="3"
          maxlength="16000"
          spellcheck="false"
        />
        <textarea v-else v-model="branchTask" aria-label="Instructions for the agent" rows="12" spellcheck="false" />
        <small v-if="!isBatch"
          >Saved as <code>{{ taskPath }}</code>; the agent's first message tells it to read that file.</small
        >
      </div>
    </div>
    <p v-if="isBatch && branchBatchUnavailable" class="jira-help" role="status">{{ branchBatchUnavailable }}</p>
    <p v-if="branchError" class="jira-inline-error" role="alert">{{ branchError }}</p>
    <p v-if="branchStartProgress" class="jira-branch-start__progress" role="status">
      <span class="jira-branch-start__spinner" aria-hidden="true"></span>{{ branchStartProgress }}
    </p>
    <footer class="dialog__footer">
      <button
        class="button button--ghost"
        type="button"
        :disabled="branchBatchSubmitting || (isBusy('branch-start') && !branchStartOperationId)"
        :title="
          branchStartOperationId
            ? 'Close this dialog; development keeps starting and the Notification Center says when it is ready.'
            : undefined
        "
        @click="closeBranchStart"
      >
        {{ branchStartOperationId ? "Close" : "Cancel" }}
      </button>
      <IssueBatchConfirm
        v-if="isBatch && hasBranchConnections && branchBatchInputs.length"
        :items="branchBatchInputs"
        :disabled="branchBatchSubmitting || !canStartBranch || Boolean(branchBatchUnavailable)"
        @busy-change="branchBatchSubmitting = $event"
        @started="finishBranchBatch"
      />
      <JiraBusyButton
        v-else-if="!isBatch && hasBranchConnections"
        class="button jira-branch-start__submit"
        :busy="isBusy('branch-start')"
        :disabled="!canStartBranch"
        :title="startTitle"
        @click="startBranch"
      >
        {{ branchAgent ? "Start development" : "Create branch" }}
      </JiraBusyButton>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import CustomSelect from "../../common/CustomSelect.vue";
import IssueBatchConfirm from "../../common/IssueBatchConfirm.vue";
import ModelCombobox from "../../common/ModelCombobox.vue";
import JiraBusyButton from "./JiraBusyButton.vue";
import {
  jiraDevelopmentRelativeDir,
  jiraSpecFilePath,
  jiraTaskFilePath,
} from "../../../../electron/shared/jira-development.js";
import type { JiraIssue } from "./pane/jira-pane-types.js";
import { useJiraPaneContext } from "./pane/jira-pane-context.js";

const {
  addBranchConnection,
  branchAgent,
  branchAgentOptions,
  branchBatchIssues,
  branchBatchInputs,
  branchBatchTask,
  branchBatchSubmitting,
  branchBatchUnavailable,
  finishBranchBatch,
  branchJudge,
  branchJudgeOptions,
  branchEffort,
  branchEffortOptions,
  branchMode,
  branchStartOperationId,
  branchStartProgress,
  branchModel,
  branchModelChoices,
  branchBase,
  branchBaseOptions,
  branchBasesLoading,
  branchConnectionKey,
  branchConnectionOptions,
  branchError,
  branchName,
  branchRepoName,
  branchProjectId,
  branchProjectOptions,
  branchProjectsLoading,
  branchProviderFacts,
  branchRepoId,
  branchRepoOptions,
  branchReposLoading,
  branchReposPartial,
  branchRepoSearch,
  searchBranchRepos,
  branchTask,
  canStartBranch,
  closeBranchStart,
  emptyRepository,
  hasBranchConnections,
  initialBranch,
  isBusy,
  loadBranchRepos,
  onBranchConnectionChange,
  repoPreferenceNotice,
  resetBranchTask,
  selectBranchRepo,
  selected: selectedIssue,
  startBranch,
  startBranchDisabledReason,
} = useJiraPaneContext();
const selected = computed(() => selectedIssue.value as JiraIssue);
const isBatch = computed(() => branchBatchIssues.value.length > 1);
const issueDir = computed(() => `${jiraDevelopmentRelativeDir(selected.value.ref?.issueKey || "")}/`);
const taskPath = computed(() => jiraTaskFilePath(selected.value.ref?.issueKey || ""));
const specPath = computed(() => jiraSpecFilePath(selected.value.ref?.issueKey || ""));
const startTitle = computed(() =>
  canStartBranch.value
    ? `Clone or update the repository, ${emptyRepository.value ? `start the first commit on ${initialBranch.value.trim()}` : `create ${branchName.value.trim()} from ${branchBase.value}`}, copy ${selected.value.ref?.issueKey} into it${branchAgent.value ? " and start the agent" : ""}. The dialog closes at once; the Notification Center says when it is ready.`
    : startBranchDisabledReason.value,
);
</script>

<style scoped>
.jira-branch-task {
  display: grid;
  min-width: 0;
  gap: 5px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.jira-branch-task__head {
  flex-wrap: wrap;
}

.jira-branch-task textarea.jira-branch-task__batch {
  min-height: 72px;
}
</style>
