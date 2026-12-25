<template>
  <section class="review-agent-preparation" data-testid="review-agent-preparation">
    <h3>
      <button
        type="button"
        class="review-agent-preparation__toggle"
        data-testid="review-agent-preparation-toggle"
        :aria-expanded="preparationExpanded"
        @click="preparationExpanded = !preparationExpanded"
      >
        <span :class="['disclosure-chevron', preparationExpanded && 'disclosure-chevron--open']" aria-hidden="true" />
        Prepare an agent for review checkouts
      </button>
    </h3>
    <template v-if="preparationExpanded">
      <p class="field-hint">
        Prepare the selected agent for future PR and New Branch workspaces. Confirm any trust prompt in the temporary
        terminal.
      </p>
      <label :title="`Choose the ${providerInfo?.label} connection used to discover and prepare review repositories.`">
        <span>Connection</span>
        <CustomSelect
          v-model="preparationConnectionId"
          placeholder="Select a connection…"
          :disabled="preparationLoading || submitting"
          :options="preparationConnectionOptions"
        />
      </label>
      <label
        v-if="providerInfo?.capabilities.hasProjectLevel"
        :title="`Choose the ${providerInfo?.label} project whose repositories you want to prepare.`"
      >
        <span>Project</span>
        <CustomSelect
          v-model="preparationProjectName"
          placeholder="Select a project…"
          :disabled="preparationLoading || submitting"
          :options="preparationProjectOptions"
          @change="loadPreparationRepositories"
        />
      </label>
      <div class="review-agent-repositories">
        <div class="review-agent-repositories__heading">
          <span title="Select which repositories should get a temporary agent setup terminal.">Repositories</span>
          <button
            type="button"
            class="button button--ghost"
            :disabled="!preparationRepositories.length || preparationLoading"
            :title="
              selectedPreparationRepositoryKeys.length === preparationRepositories.length
                ? 'Clear the repository selection.'
                : 'Select every repository listed here.'
            "
            @click="toggleAllPreparationRepositories"
          >
            {{
              selectedPreparationRepositoryKeys.length === preparationRepositories.length ? "Clear all" : "Select all"
            }}
          </button>
        </div>
        <input
          v-if="preparationServerSearch"
          v-model="preparationSearch"
          type="search"
          placeholder="Search projects…"
          aria-label="Search projects"
          autocomplete="off"
          data-testid="preparation-repo-search"
          :disabled="preparationLoading || submitting"
          @input="schedulePreparationSearch"
        />
        <p v-if="preparationPartial" class="field-hint" data-testid="preparation-repos-partial">
          The project list is incomplete. Type in the search box to find the project.
        </p>
        <label
          v-for="repository in preparationRepositories"
          :key="repository.key"
          class="review-agent-repository"
          :title="`Prepare a trust setup terminal for ${repository.label}.`"
        >
          <input
            v-model="selectedPreparationRepositoryKeys"
            type="checkbox"
            :value="repository.key"
            :disabled="preparationLoading || submitting"
          />
          <span>{{ repository.label }}</span>
        </label>
      </div>
      <label
        title="Choose an agent tab configured above. Its saved command runs unchanged at the stable cached repository root used by future PR worktrees. If the agent stores trust at this repository root, confirming it here can apply to future worktrees."
      >
        <span>Agent tab</span>
        <CustomSelect
          v-model="preparationPanelId"
          placeholder="Select an agent tab…"
          :disabled="preparationLoading || submitting"
          :options="preparationPanelOptions"
        />
      </label>
      <p v-if="preparationLoading" class="field-hint">Loading repositories…</p>
      <p v-if="preparationError" class="dialog__error" role="alert">{{ preparationError }}</p>
      <button
        type="button"
        class="button button--ghost"
        data-testid="prepare-review-agent"
        title="Save this workspace, then open temporary setup terminals for the selected repositories, one at a time. Confirm any trust prompt yourself. No additional workspace is added."
        :disabled="!canPrepareAgent || submitting || preparationLoading"
        @click="prepareReviewAgent"
      >
        Save and prepare agent
      </button>
    </template>
  </section>
</template>

<script setup lang="ts">
import type { REVIEW_PROVIDERS, ReviewProviderId } from "../../../electron/shared/review-providers.js";
import CustomSelect from "../common/CustomSelect.vue";
import type { PreparationRepository } from "./workspace-dialog-types.js";

type SelectOption = { value: string; label: string };

defineProps<{
  providerInfo: (typeof REVIEW_PROVIDERS)[ReviewProviderId] | null;
  preparationLoading: boolean;
  submitting: boolean;
  preparationConnectionOptions: SelectOption[];
  preparationProjectOptions: SelectOption[];
  preparationRepositories: PreparationRepository[];
  preparationServerSearch: boolean;
  preparationPartial: boolean;
  preparationPanelOptions: SelectOption[];
  preparationError: string;
  canPrepareAgent: boolean;
}>();
const preparationExpanded = defineModel<boolean>("preparationExpanded", { required: true });
const preparationConnectionId = defineModel<string>("preparationConnectionId", { required: true });
const preparationProjectName = defineModel<string>("preparationProjectName", { required: true });
const preparationSearch = defineModel<string>("preparationSearch", { required: true });
const selectedPreparationRepositoryKeys = defineModel<string[]>("selectedPreparationRepositoryKeys", {
  required: true,
});
const preparationPanelId = defineModel<string>("preparationPanelId", { required: true });
const emit = defineEmits<{
  loadPreparationRepositories: [];
  toggleAllPreparationRepositories: [];
  schedulePreparationSearch: [];
  prepareReviewAgent: [];
}>();
const loadPreparationRepositories = () => emit("loadPreparationRepositories");
const toggleAllPreparationRepositories = () => emit("toggleAllPreparationRepositories");
const schedulePreparationSearch = () => emit("schedulePreparationSearch");
const prepareReviewAgent = () => emit("prepareReviewAgent");
</script>

<style scoped src="./workspace-dialog.css"></style>

<style scoped>
.review-agent-preparation {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.review-agent-preparation h3 {
  margin: 0;
  font-size: 14px;
}
.review-agent-preparation__toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.review-agent-preparation .field-hint {
  margin: 0;
}
.review-agent-repositories {
  display: grid;
  gap: 6px;
  max-height: 180px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.review-agent-repositories__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.review-agent-repository {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}
.review-agent-repository input[type="checkbox"] {
  width: auto;
  flex: 0 0 auto;
  margin: 2px 0 0;
  accent-color: var(--accent);
}
.review-agent-repository span {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12px;
  text-transform: none;
  letter-spacing: normal;
}
</style>
