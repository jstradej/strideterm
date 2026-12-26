<template>
  <div class="dialog" style="width: min(460px, 100%)">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">Git</p>
        <h2>New worktree</h2>
      </div>
    </div>
    <form class="form" @submit.prevent="handleSubmit">
      <template v-if="agentOptions.length">
        <label v-if="agent">
          <span>What should be done?</span>
          <textarea
            ref="promptRef"
            v-model="prompt"
            name="prompt"
            rows="5"
            maxlength="32000"
            placeholder="The agent gets this as its first message. Leave empty to just open it."
            :disabled="submitting"
            @keydown.ctrl.enter.prevent="handleSubmit"
            @keydown.meta.enter.prevent="handleSubmit"
          />
        </label>
        <label>
          <span>Agent</span>
          <CustomSelect
            :model-value="agent"
            :options="[{ value: '', label: 'No agent' }, ...agentOptions]"
            :disabled="submitting"
            aria-label="Agent"
            @update:model-value="selectAgent"
          />
        </label>
        <label v-if="agent">
          <span>Model</span>
          <ModelCombobox
            v-model="model"
            :options="modelOptions"
            :disabled="submitting"
            empty-label="Template default"
            aria-label="Model"
          />
        </label>
      </template>
      <!-- A multi-root workspace has to show which repository the task goes to. -->
      <label v-if="repoChoices.length > 1">
        <span>Repository</span>
        <CustomSelect v-model="selectedRoot" :options="repoOptions" :disabled="submitting" />
        <small class="form__hint">
          The worktree is created inside the selected repository. Each repo has its own branches.
        </small>
      </label>
      <template v-if="!agentOptions.length">
        <label>
          <span>Starting branch</span>
          <div class="branch-row">
            <CustomSelect
              v-model="startingRef"
              :options="branchOptions"
              :loading="branchesLoading"
              :disabled="submitting"
              aria-label="Starting branch"
              searchable
            />
            <button
              type="button"
              class="button button--ghost"
              :disabled="branchesLoading || submitting"
              title="Refresh branches"
              aria-label="Refresh branches"
              @click="loadBranches"
            >
              <RefreshCw :size="14" aria-hidden="true" />
            </button>
          </div>
          <small v-if="branchError" class="form__hint form__hint--error">{{ branchError }}</small>
          <small v-else-if="selectedBranch" class="form__hint worktree-commit" aria-live="polite">
            {{ selectedBranch.lastCommit }} · {{ selectedBranch.lastSubject || "No commit subject" }}
          </small>
        </label>
      </template>
      <label>
        <span>Branch name</span>
        <input
          ref="inputRef"
          :value="branchName"
          name="name"
          placeholder="feature/my-branch"
          required
          data-validation-required="Enter a name for the new branch."
          @input="typeBranchName(($event.target as HTMLInputElement).value)"
          @blur="deriveBranchName"
        />
      </label>
      <p v-if="destinationPath" class="worktree-destination" aria-live="polite">
        <span>{{ branchName.trim() ? "Creates in" : "Worktrees directory" }}</span>
        <code>{{ destinationPath }}</code>
      </p>
      <details v-if="agentOptions.length" class="disclosure worktree-more">
        <summary>More options</summary>
        <div class="worktree-more__body">
          <label>
            <span>Starting branch</span>
            <div class="branch-row">
              <CustomSelect
                v-model="startingRef"
                :options="branchOptions"
                :loading="branchesLoading"
                :disabled="submitting"
                aria-label="Starting branch"
                searchable
              />
              <button
                type="button"
                class="button button--ghost"
                :disabled="branchesLoading || submitting"
                title="Refresh branches"
                aria-label="Refresh branches"
                @click="loadBranches"
              >
                <RefreshCw :size="14" aria-hidden="true" />
              </button>
            </div>
            <small v-if="branchError" class="form__hint form__hint--error">{{ branchError }}</small>
            <small v-else-if="selectedBranch" class="form__hint worktree-commit" aria-live="polite">
              {{ selectedBranch.lastCommit }} · {{ selectedBranch.lastSubject || "No commit subject" }}
            </small>
          </label>
          <label v-if="agent && effortOptions.length">
            <span>Effort</span>
            <CustomSelect
              v-model="effort"
              :options="[{ value: '', label: 'Template default' }, ...effortOptions]"
              :disabled="submitting"
              aria-label="Effort"
            />
          </label>
        </div>
      </details>
      <div v-if="errorMessage" class="dialog__error" role="alert">
        <span class="dialog__error-icon" aria-hidden="true">⚠</span>
        <span class="dialog__error-text">{{ errorMessage }}</span>
      </div>
      <footer class="dialog__footer">
        <button type="button" class="button button--ghost" :disabled="submitting" @click="emit('cancel')">
          Cancel
        </button>
        <button type="submit" class="button" :disabled="!canSubmit || submitting">
          {{ submitting ? "Creating…" : agent ? "Create and start" : "Create" }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, useAttrs, watch } from "vue";
import { RefreshCw } from "@lucide/vue";
import CustomSelect from "../common/CustomSelect.vue";
import ModelCombobox from "../common/ModelCombobox.vue";
import { PROVIDER_CHOICES } from "../../../electron/shared/agent-provider-catalog.js";
import type { JiraDevelopmentAgent } from "../../../electron/shared/jira-development.js";
import type { WorktreeAgentInput } from "../../../electron/shared/worktree-agent.js";
import {
  issueDevelopmentAgentOptions,
  loadIssueDevelopmentChoices,
  saveIssueDevelopmentChoices,
  type IssueDevelopmentChoices,
  type IssueDevelopmentTemplate,
} from "../../lib/issue-development.js";
import { isValidModelId } from "../../lib/agent-providers.js";
import { branchNameFromPrompt } from "../../lib/worktree-branch-name.js";

interface RepoChoice {
  value: string;
  label: string;
}

interface Props {
  repoChoices?: RepoChoice[];
  preselectedRootPath?: string;
  /** Tab templates the agent is picked from; none (old host, unsupported workspace) hides the agent part. */
  templates?: readonly IssueDevelopmentTemplate[];
  /** Where the last agent, model and effort are remembered. */
  choicesKey?: string;
}

interface Branch {
  name: string;
  lastCommit: string;
  fullCommit?: string;
  lastSubject: string;
}

interface BranchList {
  ok?: boolean;
  error?: string;
  current?: string;
  local?: Branch[];
  remotes?: Branch[];
}

const props = withDefaults(defineProps<Props>(), {
  repoChoices: () => [],
  preselectedRootPath: "",
  templates: () => [],
  choicesKey: "",
});

// "submit" is deliberately NOT a declared emit: emit is fire-and-forget, so a
// failed create closed nothing, showed nothing and logged nothing. Calling
// attrs.onSubmit lets us await it and show the rejection inline (same as
// WorkspaceDialog / CompanionAgentDialog). inheritAttrs: false stops Vue from
// also binding onSubmit as a native "submit" listener on the root div.
const emit = defineEmits<{
  cancel: [];
}>();
const attrs = useAttrs();
defineOptions({ inheritAttrs: false });

const inputRef = ref<HTMLInputElement | null>(null);
const branchName = ref("");
/** False while the name follows the prompt. */
const branchNameTyped = ref(false);
const agentOptions = computed(() => issueDevelopmentAgentOptions(props.templates));
const saved = loadIssueDevelopmentChoices(props.choicesKey, props.templates);
const agent = ref<JiraDevelopmentAgent | "">(saved.agent);
const model = ref(saved.model);
const effort = ref<IssueDevelopmentChoices["effort"]>(saved.effort);
const prompt = ref("");
const promptRef = ref<HTMLTextAreaElement | null>(null);
const provider = computed(() => PROVIDER_CHOICES.find(({ id }) => id === agent.value));
const modelOptions = computed(() => (provider.value?.models ?? []).filter(({ id }) => id && id !== "default"));
const effortOptions = computed(() => (provider.value?.effortLevels ?? []).map((value) => ({ value, label: value })));
const selectedRoot = ref(props.preselectedRootPath || props.repoChoices[0]?.value || "");
const submitting = ref(false);
const errorMessage = ref("");
const destinationPath = ref("");
const startingRef = ref("current");
const branches = ref<BranchList | null>(null);
const branchDetails = computed(() => {
  const details = new Map<string, Branch>();
  for (const branch of branches.value?.local || []) details.set("refs/heads/" + branch.name, branch);
  for (const branch of branches.value?.remotes || []) details.set("refs/remotes/" + branch.name, branch);
  return details;
});
const branchOptions = computed(() => [
  { value: "current", label: branches.value?.current ? `Current (${branches.value.current})` : "Current HEAD" },
  ...Array.from(branchDetails.value, ([value, branch]) => ({
    value,
    label: branch.name,
    disabled: !branch.fullCommit,
  })),
]);
const selectedBranch = computed(() =>
  branchDetails.value.get(
    startingRef.value === "current" ? "refs/heads/" + branches.value?.current : startingRef.value,
  ),
);
const branchesLoading = ref(false);
const branchError = ref("");
let previewRequestId = 0;
let branchRequestId = 0;

const repoOptions = computed(() => props.repoChoices.map((r) => ({ value: r.value, label: r.label })));

const canSubmit = computed(() => {
  if (!branchName.value.trim() || (startingRef.value !== "current" && !selectedBranch.value?.fullCommit)) return false;
  if (props.repoChoices.length > 1 && !selectedRoot.value) return false;
  if (agent.value && !isValidModelId(model.value.trim())) return false;
  return true;
});

const derivedBranchName = computed(() => {
  if (!agent.value) return "";
  const taken = [
    ...(branches.value?.local || []).map((branch) => branch.name),
    // Without the remote's own name: origin/fix takes "fix".
    ...(branches.value?.remotes || []).map((branch) => branch.name.slice(branch.name.indexOf("/") + 1)),
  ];
  return branchNameFromPrompt(prompt.value, taken);
});
watch(derivedBranchName, deriveBranchName);

function deriveBranchName() {
  if (!branchNameTyped.value) branchName.value = derivedBranchName.value;
}

function typeBranchName(value: string) {
  branchName.value = value;
  branchNameTyped.value = value !== "";
}

function selectAgent(value: unknown) {
  const next = agentOptions.value.find((option) => option.value === value)?.value || "";
  if (next === agent.value) return;
  agent.value = next;
  model.value = "";
  effort.value = "";
  if (!next) void nextTick(() => inputRef.value?.focus());
}

onMounted(() =>
  requestAnimationFrame(() => {
    (promptRef.value ?? inputRef.value)?.focus();
  }),
);

watch(
  [branchName, selectedRoot],
  async ([branch, root]) => {
    const requestId = ++previewRequestId;
    const name = branch.trim();
    // Keep the previous path until the new one arrives: clearing it removed the line on every keystroke and the
    // dialog jumped in height.
    try {
      const preview = attrs.onPreview as ((payload: { name: string; rootPath: string }) => Promise<string>) | undefined;
      const path = await preview?.({ name, rootPath: root || "" });
      if (requestId === previewRequestId) destinationPath.value = path || "";
    } catch {
      if (requestId === previewRequestId) destinationPath.value = "";
    }
  },
  { immediate: true },
);

watch(selectedRoot, () => loadBranches(), { immediate: true });

async function loadBranches() {
  const requestId = ++branchRequestId;
  branchesLoading.value = true;
  branchError.value = "";
  errorMessage.value = "";
  startingRef.value = "current";
  branches.value = null;
  try {
    const load = attrs.onBranches as ((payload: { rootPath: string }) => Promise<BranchList>) | undefined;
    const list = await load?.({ rootPath: selectedRoot.value });
    if (requestId !== branchRequestId) return;
    if (list?.ok === false) throw new Error(list.error || "Could not load branches.");
    branches.value = list || null;
  } catch (error) {
    if (requestId === branchRequestId) branchError.value = extractErrorMessage(error);
  } finally {
    if (requestId === branchRequestId) branchesLoading.value = false;
  }
}

async function handleSubmit() {
  const name = branchName.value.trim();
  if (!canSubmit.value || submitting.value) return;
  submitting.value = true;
  errorMessage.value = "";
  try {
    await (
      attrs.onSubmit as
        | ((payload: {
            name: string;
            rootPath: string;
            baseCommit?: string;
            baseRef?: string;
            agent?: WorktreeAgentInput;
          }) => Promise<void>)
        | undefined
    )?.({
      name,
      rootPath: selectedRoot.value || "",
      ...(startingRef.value !== "current"
        ? { baseCommit: selectedBranch.value?.fullCommit, baseRef: startingRef.value }
        : {}),
      ...(agent.value
        ? {
            agent: {
              agent: agent.value,
              ...(model.value.trim() && { model: model.value.trim() }),
              ...(effort.value && { effort: effort.value }),
              ...(prompt.value.trim() && { prompt: prompt.value.trim() }),
            },
          }
        : {}),
    });
    if (agentOptions.value.length) {
      saveIssueDevelopmentChoices(props.choicesKey, {
        ...saved,
        agent: agent.value,
        model: model.value.trim(),
        effort: effort.value,
      });
    }
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

function extractErrorMessage(err: unknown): string {
  const raw = (err as Error)?.message || String(err || "Unknown error");
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
}
</script>

<style scoped>
.branch-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
}
.form__hint {
  display: block;
  color: var(--muted);
  font-size: 11px;
  margin-top: 4px;
}

.form__hint--error {
  color: var(--danger, #d55);
}
.worktree-more summary {
  cursor: pointer;
  color: var(--muted);
  font-size: 12px;
}
.worktree-more__body {
  display: grid;
  gap: 12px;
  margin-top: 10px;
}
.form textarea {
  min-width: 0;
  resize: vertical;
}
.worktree-commit {
  overflow-wrap: anywhere;
}

.worktree-destination {
  margin: -8px 0 0;
  color: var(--muted);
  font-size: 12px;
}

.worktree-destination span {
  display: block;
  margin-bottom: 3px;
}

.worktree-destination code {
  display: block;
  overflow-wrap: anywhere;
  color: var(--text);
  font-family: var(--font-mono, monospace);
}
</style>
