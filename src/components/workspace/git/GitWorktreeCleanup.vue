<template>
  <section v-if="available" class="worktree-cleanup" aria-label="Clean up merged worktrees">
    <p class="worktree-cleanup__intro">
      Remove inactive, clean worktrees whose branches are integrated into this target.
    </p>
    <button type="button" class="button button--ghost button--small" :disabled="loading || running" @click="loadPlan">
      {{ plan ? "Refresh cleanup plan" : "Review merged worktrees for cleanup" }}
    </button>
    <p v-if="loading" role="status">Loading cleanup plan…</p>
    <p v-if="error" role="alert" class="worktree-integrate__error">{{ error }}</p>
    <template v-if="plan">
      <p>
        Target: <strong>{{ plan.targetBranch }}</strong> · estimated reclaimable space: {{ formatBytes(totalBytes) }}
        <template v-if="unknownEligibleSizes"> · {{ unknownEligibleSizes }} eligible size(s) unknown</template>
      </p>
      <p v-if="selected.length === 100">Up to 100 worktrees can be removed at once.</p>
      <ul>
        <li v-for="row in plan.rows" :key="row.path">
          <label v-if="!row.blocked">
            <input
              v-model="selected"
              type="checkbox"
              :value="row.branch"
              :disabled="running || confirming || (!selected.includes(row.branch) && selected.length >= 100)"
            />
            <span
              ><strong>{{ row.branch }}</strong> · {{ row.path }} · {{ formatBytes(row.bytes) }} ·
              {{ activity(row.lastActivityMs) }}</span
            >
          </label>
          <div v-else>
            <strong>{{ row.branch }}</strong> · {{ row.path }} · skipped: {{ row.blocked }}
          </div>
        </li>
      </ul>
      <label
        ><input v-model="deleteBranches" type="checkbox" :disabled="running || confirming" /><span
          >Delete local branches too</span
        ></label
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
    </template>
    <ul v-if="results.length" aria-label="Cleanup results">
      <li v-for="item in results" :key="item.branch">
        {{ item.branch }}: {{ item.removed ? "removed" : `failed: ${item.error}`
        }}<template v-if="item.removed && deleteBranches">
          · branch {{ item.branchDeleted ? "deleted" : `kept (${item.error || "branch deletion failed"})` }}</template
        >
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import type { WorktreeCleanupPlan, WorktreeCleanupResult } from "../../../../electron/shared/worktree-integration.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { isPeerWindow } from "../../../window-backend.js";

const props = defineProps<{ workspaceId: string; rootPath: string; targetBranch: string; autoload?: boolean }>();
const app = useAppStore();
const notifications = useNotificationStore();
const emit = defineEmits<{ finished: [] }>();
const available = computed(() => {
  const api = app.getApi();
  return !api?.isRemote && !isPeerWindow() && !!api?.gitWorktreeCleanupPlan && !!api?.gitWorktreeCleanup;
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
const selectedBytes = computed(() => {
  const rows = plan.value?.rows.filter((row) => selected.value.includes(row.branch)) || [];
  return rows.some((row) => row.bytes === null) ? null : rows.reduce((sum, row) => sum + (row.bytes || 0), 0);
});
const totalBytes = computed(() =>
  (plan.value?.rows || []).filter((row) => !row.blocked).reduce((sum, row) => sum + (row.bytes || 0), 0),
);
const unknownEligibleSizes = computed(
  () => (plan.value?.rows || []).filter((row) => !row.blocked && row.bytes === null).length,
);
watch(
  () => [props.workspaceId, props.rootPath, props.targetBranch],
  () => {
    generation++;
    plan.value = null;
    selected.value = [];
    confirming.value = false;
    loading.value = false;
    running.value = false;
    deleteBranches.value = false;
    results.value = [];
    error.value = "";
  },
);
async function loadPlan() {
  if (!available.value) return;
  const request = ++generation;
  plan.value = null;
  deleteBranches.value = false;
  loading.value = true;
  error.value = "";
  confirming.value = false;
  selected.value = [];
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
    selected.value = result.rows
      .filter((row) => !row.blocked)
      .slice(0, 100)
      .map((row) => row.branch);
  } catch (cause) {
    if (request === generation) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      notifications.showError("Could not load worktree cleanup plan", cause, { workspaceId: props.workspaceId });
    }
  } finally {
    if (request === generation) loading.value = false;
  }
}
onMounted(() => {
  if (props.autoload) void loadPlan();
});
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
    plan.value = null;
    selected.value = [];
    confirming.value = false;
    if (result.results.some((item) => !item.removed || (deleteBranches.value && !item.branchDeleted))) {
      notifications.showError(
        "Some worktree cleanup steps failed",
        new Error("Review the per-branch cleanup results."),
        { workspaceId: props.workspaceId },
      );
    }
    emit("finished");
  } catch (cause) {
    if (request === generation) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      plan.value = null;
      selected.value = [];
      confirming.value = false;
      notifications.showError("Could not clean up worktrees", cause, { workspaceId: props.workspaceId });
      emit("finished");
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

<style scoped>
.worktree-cleanup {
  border-top: 1px solid var(--border-color, rgba(128, 128, 128, 0.25));
  margin-top: 0.75rem;
  padding-top: 0.5rem;
  overflow-wrap: anywhere;
  font-size: 12px;
}
.worktree-cleanup__intro {
  color: var(--muted);
  margin: 0.25rem 0 0.5rem;
}
.worktree-cleanup p {
  margin: 0.5rem 0;
}
.worktree-cleanup > label {
  margin-bottom: 0.5rem;
}
.worktree-cleanup ul {
  list-style: none;
  margin: 0.5rem 0;
  padding: 0;
}
.worktree-cleanup li {
  margin: 0.35rem 0;
}
.worktree-cleanup label {
  align-items: flex-start;
  display: flex;
  gap: 8px;
}
.worktree-cleanup input[type="checkbox"] {
  flex: 0 0 auto;
  height: 14px;
  margin: 1px 0 0;
  padding: 0;
  width: 14px;
}
/* Undoes the global field-caption style (overlay.css). */
.worktree-cleanup label span {
  color: inherit;
  font-size: inherit;
  letter-spacing: normal;
  min-width: 0;
  text-transform: none;
}
</style>
