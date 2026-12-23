<template>
  <section v-if="available" class="worktree-cleanup" aria-label="Clean up merged worktrees">
    <button type="button" class="button button--ghost button--small" :disabled="loading || running" @click="loadPlan">
      {{ plan ? "Refresh cleanup plan" : "Review merged worktrees for cleanup" }}
    </button>
    <p v-if="loading" role="status">Loading cleanup plan…</p>
    <p v-if="error" role="alert" class="worktree-integrate__error">{{ error }}</p>
    <template v-if="plan">
      <p>
        Target: <strong>{{ plan.targetBranch }}</strong> · estimated reclaimable space: {{ formatBytes(totalBytes) }}
      </p>
      <ul>
        <li v-for="row in plan.rows" :key="row.path">
          <label v-if="!row.blocked">
            <input v-model="selected" type="checkbox" :value="row.branch" :disabled="running || confirming" />
            <strong>{{ row.branch }}</strong> · {{ row.path }} · {{ formatBytes(row.bytes) }} ·
            {{ activity(row.lastActivityMs) }}
          </label>
          <div v-else>
            <strong>{{ row.branch }}</strong> · {{ row.path }} · skipped: {{ row.blocked }}
          </div>
        </li>
      </ul>
      <label
        ><input v-model="deleteBranches" type="checkbox" :disabled="running || confirming" /> Delete local branches
        too</label
      >
      <div v-if="confirming" role="group" aria-label="Confirm worktree cleanup">
        <p>
          Remove {{ selected.length }} worktree(s) from {{ plan.targetBranch }} ({{ formatBytes(selectedBytes) }}).
          Local branches will {{ deleteBranches ? "also be deleted" : "be kept" }}.
        </p>
        <button type="button" class="button button--primary button--small" :disabled="running" @click="cleanup">
          Confirm cleanup
        </button>
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="running"
          @click="confirming = false"
        >
          Cancel
        </button>
      </div>
      <button
        v-else
        type="button"
        class="button button--ghost button--small"
        :disabled="!selected.length || running"
        @click="confirming = true"
      >
        Review {{ selected.length }} selected
      </button>
      <ul v-if="results.length" aria-label="Cleanup results">
        <li v-for="item in results" :key="item.branch">
          {{ item.branch }}: {{ item.removed ? "removed" : `failed: ${item.error}`
          }}<template v-if="item.removed && deleteBranches">
            · branch {{ item.branchDeleted ? "deleted" : "kept" }}</template
          >
        </li>
      </ul>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { WorktreeCleanupPlan, WorktreeCleanupResult } from "../../../../electron/shared/worktree-integration.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";

const props = defineProps<{ workspaceId: string; rootPath: string; targetBranch: string }>();
const app = useAppStore();
const notifications = useNotificationStore();
const available = computed(() => {
  const api = app.getApi();
  return !!api?.gitWorktreeCleanupPlan && !!api?.gitWorktreeCleanup;
});
const plan = ref<WorktreeCleanupPlan | null>(null);
const selected = ref<string[]>([]);
const deleteBranches = ref(false);
const loading = ref(false);
const running = ref(false);
const confirming = ref(false);
const error = ref("");
const results = ref<WorktreeCleanupResult["results"]>([]);
let generation = 0;
const selectedBytes = computed(() =>
  (plan.value?.rows || [])
    .filter((row) => selected.value.includes(row.branch))
    .reduce((sum, row) => sum + (row.bytes || 0), 0),
);
const totalBytes = computed(() =>
  (plan.value?.rows || []).filter((row) => !row.blocked).reduce((sum, row) => sum + (row.bytes || 0), 0),
);
watch(
  () => [props.workspaceId, props.rootPath, props.targetBranch],
  () => {
    generation++;
    plan.value = null;
    selected.value = [];
    confirming.value = false;
    results.value = [];
    error.value = "";
  },
);
async function loadPlan() {
  const request = ++generation;
  loading.value = true;
  error.value = "";
  confirming.value = false;
  results.value = [];
  try {
    const api = app.getApi();
    if (!api?.gitWorktreeCleanupPlan) throw new Error("Worktree cleanup is unavailable on this host.");
    const result = await api.gitWorktreeCleanupPlan({
      workspaceId: props.workspaceId,
      rootPath: props.rootPath,
      targetBranch: props.targetBranch,
    });
    if (request !== generation) return;
    plan.value = result;
    selected.value = result.rows.filter((row) => !row.blocked).map((row) => row.branch);
  } catch (cause) {
    if (request === generation) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      notifications.showError("Could not load worktree cleanup plan", cause, { workspaceId: props.workspaceId });
    }
  } finally {
    if (request === generation) loading.value = false;
  }
}
async function cleanup() {
  if (!plan.value || !confirming.value || !selected.value.length || running.value) return;
  const request = generation;
  running.value = true;
  error.value = "";
  try {
    const api = app.getApi();
    if (!api?.gitWorktreeCleanup) throw new Error("Worktree cleanup is unavailable on this host.");
    const result = await api.gitWorktreeCleanup({
      workspaceId: props.workspaceId,
      token: plan.value.token,
      branches: [...selected.value],
      deleteBranches: deleteBranches.value,
    });
    if (request !== generation) return;
    results.value = result.results;
    confirming.value = false;
  } catch (cause) {
    if (request === generation) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      notifications.showError("Could not clean up worktrees", cause, { workspaceId: props.workspaceId });
    }
  } finally {
    if (request === generation) running.value = false;
  }
}
function formatBytes(bytes: number | null) {
  if (bytes === null) return "size unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
function activity(ms: number | null) {
  return ms ? `last active ${new Date(ms).toLocaleString()}` : "last activity unknown";
}
</script>
