<template>
  <div class="dialog" style="width: min(460px, 100%)">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">Git</p>
        <h2>New worktree</h2>
      </div>
    </div>
    <form class="form" @submit.prevent="handleSubmit">
      <label v-if="repoChoices.length > 1">
        <span>Repository</span>
        <CustomSelect v-model="selectedRoot" :options="repoOptions" />
        <small class="form__hint">
          The worktree is created inside the selected repository. Each repo has its own branches.
        </small>
      </label>
      <label>
        <span>Starting branch</span>
        <CustomSelect v-model="startingRef" :options="branchOptions" :loading="branchesLoading" searchable />
        <small v-if="branchError" class="form__hint form__hint--error">{{ branchError }}</small>
        <small v-else-if="selectedBranch" class="form__hint worktree-commit" aria-live="polite">
          {{ selectedBranch.lastCommit }} · {{ selectedBranch.lastSubject || "No commit subject" }}
        </small>
      </label>
      <label>
        <span>Branch name</span>
        <input
          ref="inputRef"
          v-model="branchName"
          name="name"
          placeholder="feature/my-branch"
          required
          data-validation-required="Enter a name for the new branch."
        />
      </label>
      <p v-if="destinationPath" class="worktree-destination" aria-live="polite">
        <span>{{ branchName.trim() ? "Creates in" : "Worktrees directory" }}</span>
        <code>{{ destinationPath }}</code>
      </p>
      <div v-if="errorMessage" class="dialog__error" role="alert">
        <span class="dialog__error-icon" aria-hidden="true">⚠</span>
        <span class="dialog__error-text">{{ errorMessage }}</span>
      </div>
      <footer class="dialog__footer">
        <button type="button" class="button button--ghost" :disabled="submitting" @click="emit('cancel')">
          Cancel
        </button>
        <button type="submit" class="button" :disabled="!canSubmit || submitting">
          {{ submitting ? "Creating…" : "Create" }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, useAttrs, watch } from "vue";
import CustomSelect from "../common/CustomSelect.vue";

interface RepoChoice {
  value: string;
  label: string;
}

interface Props {
  repoChoices?: RepoChoice[];
  preselectedRootPath?: string;
}

interface BranchList {
  current?: string;
  local?: Array<{ name: string; lastCommit: string; lastSubject: string }>;
  remotes?: Array<{ name: string; lastCommit: string; lastSubject: string }>;
}

const props = withDefaults(defineProps<Props>(), {
  repoChoices: () => [],
  preselectedRootPath: "",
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
const selectedRoot = ref(props.preselectedRootPath || props.repoChoices[0]?.value || "");
const submitting = ref(false);
const errorMessage = ref("");
const destinationPath = ref("");
const startingRef = ref("current");
const branchOptions = ref([{ value: "current", label: "Current HEAD" }]);
const selectedBranch = ref<{ lastCommit: string; lastSubject: string; ref?: string } | null>(null);
const branchDetails = ref(new Map<string, { lastCommit: string; lastSubject: string; ref: string }>());
const branchesLoading = ref(false);
const branchError = ref("");
let previewRequestId = 0;
let branchRequestId = 0;

const repoOptions = computed(() => props.repoChoices.map((r) => ({ value: r.value, label: r.label })));

const canSubmit = computed(() => {
  if (!branchName.value.trim()) return false;
  if (props.repoChoices.length > 1 && !selectedRoot.value) return false;
  return true;
});

onMounted(() =>
  requestAnimationFrame(() => {
    inputRef.value?.focus();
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

watch(
  selectedRoot,
  async (root) => {
    const requestId = ++branchRequestId;
    branchesLoading.value = true;
    branchError.value = "";
    startingRef.value = "current";
    selectedBranch.value = null;
    try {
      const list = (await (attrs.onBranches as ((payload: { rootPath: string }) => Promise<BranchList>) | undefined)?.({
        rootPath: root || "",
      })) as BranchList | undefined;
      if (requestId !== branchRequestId) return;
      const current = list?.current || "HEAD";
      const currentDetails = (list?.local || []).find((branch) => branch.name === current);
      selectedBranch.value = currentDetails || null;
      const options = [{ value: "current", label: `Current (${current})` }];
      const details = new Map<string, { lastCommit: string; lastSubject: string; ref: string }>();
      for (const branch of list?.local || []) {
        const value = `ref:refs/heads/${branch.name}`;
        options.push({ value, label: branch.name });
        details.set(value, { ...branch, ref: `refs/heads/${branch.name}` });
      }
      for (const branch of list?.remotes || []) {
        const value = `ref:refs/remotes/${branch.name}`;
        options.push({ value, label: branch.name });
        details.set(value, { ...branch, ref: `refs/remotes/${branch.name}` });
      }
      branchOptions.value = options.filter(
        (option, index, all) => all.findIndex((item) => item.value === option.value) === index,
      );
      branchDetails.value = details;
      branchOptions.value[0]!.value = "current";
    } catch (error) {
      if (requestId === branchRequestId) branchError.value = extractErrorMessage(error);
    } finally {
      if (requestId === branchRequestId) branchesLoading.value = false;
    }
  },
  { immediate: true },
);

watch(startingRef, (value) => {
  if (value === "current") {
    selectedBranch.value = null;
    return;
  }
  selectedBranch.value = branchDetails.value.get(value) || null;
});

async function handleSubmit() {
  const name = branchName.value.trim();
  if (!name || submitting.value) return;
  if (props.repoChoices.length > 1 && !selectedRoot.value) return;
  submitting.value = true;
  errorMessage.value = "";
  try {
    await (
      attrs.onSubmit as
        | ((payload: { name: string; rootPath: string; baseCommit?: string; baseRef?: string }) => Promise<void>)
        | undefined
    )?.({
      name,
      rootPath: selectedRoot.value || "",
      ...(startingRef.value !== "current"
        ? { baseCommit: selectedBranch.value?.lastCommit, baseRef: selectedBranch.value?.ref }
        : {}),
    });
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
.form__hint {
  display: block;
  color: var(--muted);
  font-size: 11px;
  margin-top: 4px;
}

.form__hint--error {
  color: var(--danger, #d55);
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
