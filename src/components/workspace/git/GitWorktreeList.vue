<template>
  <div>
    <GitWorktreeRows
      :snapshot="snapshot"
      :workspaces="workspaces"
      :workspace-id="workspaceId"
      :active-root-path="activeRootPath"
      :git-ui="gitUi"
      @merge="(target, branch) => openIntegration(target, branch)"
      @cleanup="(target) => openIntegration(target)"
      @remove="onDeleteWorktree"
    />

    <section
      v-if="workspaceId && (siblings.length > 1 || integrationOpen)"
      ref="integrationSection"
      class="worktree-integrate"
      aria-label="Integrate worktree branches"
    >
      <button
        class="worktree-integrate__toggle"
        type="button"
        :aria-expanded="integrationOpen"
        @click="toggleIntegration"
      >
        <span
          ><strong>Integrate branches</strong><small>Fast-forward checked-out branches into a local target</small></span
        >
        <span aria-hidden="true">{{ integrationOpen ? "−" : "+" }}</span>
      </button>
      <div v-if="integrationOpen" class="worktree-integrate__body">
        <p class="worktree-integrate__intro">
          Review branch changes and merge selected branches in order. No remote fetch or rebase is performed.
        </p>
        <div v-if="planLoading" role="status">Loading integration plan…</div>
        <div v-else-if="planError" class="worktree-integrate__error" role="alert">
          {{ planError }}
          <button type="button" class="button button--ghost button--small" @click="loadPlan()">Retry</button>
        </div>
        <template v-else-if="plan">
          <label class="worktree-integrate__target"
            >Target branch
            <CustomSelect
              v-model="targetBranch"
              aria-label="Target branch"
              :disabled="integrating || confirming"
              :options="targetBranches.map((branch) => ({ value: branch, label: branch }))"
            />
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="integrating"
              @click="loadPlan()"
            >
              Refresh
            </button>
          </label>
          <p v-if="plan.targetBlocked" class="worktree-integrate__warning">{{ plan.targetBlocked }}</p>
          <p class="worktree-integrate__target-path">
            Target checkout: {{ plan.targetPath }} · {{ plan.targetHead.slice(0, 8) }}
          </p>
          <ul class="worktree-integrate__rows">
            <li v-for="row in plan.rows" :key="row.branch" :class="{ 'is-blocked': row.blocked || row.merged }">
              <label class="worktree-integrate__row-head">
                <input
                  v-if="eligible(row)"
                  v-model="selectedBranches"
                  type="checkbox"
                  :value="row.branch"
                  :disabled="confirming || integrating"
                />
                <span v-else class="worktree-integrate__checkbox-space"></span>
                <strong>{{ row.branch }}</strong> <code>{{ row.head.slice(0, 8) }}</code>
                <span class="worktree-integrate__counts">{{ row.ahead }} ahead · {{ row.behind }} behind</span>
                <span v-if="row.merged" class="workspace-chip">integrated</span>
              </label>
              <p
                v-for="task in taskHeads.get(pathKey(row.path))"
                :key="task.id"
                :class="{ 'worktree-integrate__warning': task.head !== row.head }"
              >
                {{ task.name }} ·
                {{
                  task.head === row.head
                    ? "Matches evaluated commit"
                    : "Changed since evaluation at " + task.head.slice(0, 8)
                }}
              </p>
              <p v-if="row.blocked" class="worktree-integrate__warning">{{ row.blocked }}</p>
              <p v-if="row.overlap.length" class="worktree-integrate__overlap">
                {{ row.overlap.length }} overlapping {{ row.overlap.length === 1 ? "file" : "files" }}:
                {{ row.overlap.join(", ") }}
              </p>
              <details v-if="row.files.length" class="worktree-integrate__files">
                <summary>{{ row.files.length }} changed {{ row.files.length === 1 ? "file" : "files" }}</summary>
                <div v-for="file in row.files" :key="file">
                  <code>{{ file }}</code>
                </div>
              </details>
              <button
                v-if="canRemove(row)"
                type="button"
                class="button button--ghost button--small"
                :disabled="integrating || confirming || !!gitUi.busyAction"
                @click="onDeleteWorktree({ ...row, branchMerged: true })"
              >
                Remove worktree…
              </button>
            </li>
          </ul>
          <p v-if="integrationSummary" role="status">{{ integrationSummary }}</p>
          <p v-if="integrationError" class="worktree-integrate__error" role="alert">{{ integrationError }}</p>
          <div
            v-if="confirming"
            class="worktree-integrate__confirm"
            role="group"
            aria-label="Confirm branch integration"
          >
            <p>
              Fast-forward {{ orderedSelection.length }}
              {{ orderedSelection.length === 1 ? "branch" : "branches" }} into <strong>{{ targetBranch }}</strong> in
              this order: {{ orderedSelection.map((row) => row.branch).join(" → ") }}.
            </p>
            <p>Each branch must include the previous commit. If a step fails, earlier fast-forwards stay in place.</p>
            <button
              type="button"
              class="button button--primary button--small"
              :disabled="integrating"
              @click="integrateSelected"
            >
              {{ integrating ? "Integrating…" : "Confirm integration" }}
            </button>
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="integrating"
              @click="confirming = false"
            >
              Cancel
            </button>
          </div>
          <button
            v-else
            type="button"
            class="button button--ghost button--small"
            :disabled="!orderedSelection.length || !!plan.targetBlocked"
            @click="confirming = true"
          >
            Review {{ orderedSelection.length || "" }} selected
          </button>
        </template>
        <GitWorktreeCleanup
          v-if="workspaceId && plan?.targetBranch && !integrating && !confirming"
          :key="plan.targetHead"
          v-show="!planLoading && !planError"
          :workspace-id="workspaceId"
          :root-path="activeRootPath"
          :target-branch="plan.targetBranch"
          @finished="loadPlan"
        />
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import GitWorktreeCleanup from "./GitWorktreeCleanup.vue";
import GitWorktreeRows from "./GitWorktreeRows.vue";
import { pathKey } from "./worktree-path.js";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import type { WorktreePlan, WorktreeRow } from "../../../../electron/shared/worktree-integration.js";
import { useAppStore } from "../../../stores/app.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useNotificationStore } from "../../../stores/notifications.js";

const props = withDefaults(
  defineProps<{
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    snapshot: Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    workspaces?: any[];
    workspaceId?: string;
    activeRootPath?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitUi?: Record<string, any>;
    pushRemote?: string;
  }>(),
  { workspaces: () => [], workspaceId: "", activeRootPath: "", gitUi: () => ({}), pushRemote: "origin" },
);

const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();
const integrationOpen = ref(false);
const plan = ref<WorktreePlan | null>(null);
const integrationSummary = ref("");
let generation = 0;
const planLoading = ref(false);
const planError = ref("");
const integrationError = ref("");
const targetBranch = ref("");
const selectedBranches = ref<string[]>([]);
const confirming = ref(false);
const integrating = ref(false);
const targetBranches = computed(() =>
  plan.value ? [plan.value.targetBranch, ...plan.value.rows.map((row) => row.branch)] : [],
);
const eligible = (row: WorktreeRow) => !row.blocked && !row.merged && row.branch !== targetBranch.value;
const orderedSelection = computed(() =>
  (plan.value?.rows || [])
    .filter((row) => selectedBranches.value.includes(row.branch) && eligible(row))
    .sort((a, b) => a.ahead - b.ahead),
);
function canRemove(row: WorktreeRow) {
  return (
    row.merged &&
    !row.blocked &&
    siblings.value.some((s) => s.path === row.path && s.branch === row.branch && !s.isCurrent && !s.isMainWorktree)
  );
}

watch(
  () => [props.workspaceId, props.activeRootPath],
  async () => {
    generation++;
    plan.value = null;
    targetBranch.value = "";
    integrating.value = false;
    planLoading.value = false;
    integrationError.value = "";
    integrationSummary.value = "";
    if (integrationOpen.value) await loadPlan();
  },
);
onUnmounted(() => {
  generation++;
});

async function toggleIntegration() {
  integrationOpen.value = !integrationOpen.value;
  if (integrationOpen.value && !integrating.value) await loadPlan();
}

const integrationSection = ref<HTMLElement | null>(null);

/** "Merge…" and "Clean up…" on the list: show this panel for the target the statuses were compared with. */
async function openIntegration(target: string, preselect = "") {
  integrationOpen.value = true;
  if (!integrating.value) await loadPlan(target, preselect);
  await nextTick();
  const selector = preselect ? ".worktree-integrate__body" : ".worktree-cleanup";
  integrationSection.value?.querySelector(selector)?.scrollIntoView?.({ block: "nearest" });
}

async function loadPlan(target = targetBranch.value, preselect = "") {
  const request = ++generation;
  planLoading.value = true;
  planError.value = "";
  confirming.value = false;
  selectedBranches.value = [];
  try {
    const api = appStore.getApi();
    if (!api?.gitWorktreePlan) throw new Error("Branch integration is unavailable on this host.");
    const result = await api.gitWorktreePlan({
      workspaceId: props.workspaceId,
      rootPath: props.activeRootPath,
      ...(target ? { targetBranch: target } : {}),
    });
    if (generation !== request) return;
    plan.value = result;
    targetBranch.value = result.targetBranch;
    selectedBranches.value = result.rows
      .filter((row) => row.branch === preselect && eligible(row))
      .map((r) => r.branch);
  } catch (error) {
    if (generation !== request) return;
    planError.value = error instanceof Error ? error.message : String(error);
    targetBranch.value = "";
    notifications.showError("Could not load branch integration plan", error, { workspaceId: props.workspaceId });
  } finally {
    if (generation === request) planLoading.value = false;
  }
}

watch(targetBranch, async (value) => {
  if (value && value !== plan.value?.targetBranch && integrationOpen.value) {
    integrationSummary.value = "";
    integrationError.value = "";
    await loadPlan();
  }
});

async function integrateSelected() {
  if (
    !plan.value ||
    plan.value.targetBlocked ||
    !confirming.value ||
    !orderedSelection.value.length ||
    integrating.value
  )
    return;
  const request = generation;
  integrating.value = true;
  integrationError.value = "";
  integrationSummary.value = "";
  const workspaceId = props.workspaceId;
  try {
    const api = appStore.getApi();
    if (!api?.gitWorktreeIntegrate) throw new Error("Branch integration is unavailable on this host.");
    const start = await api.gitWorktreeIntegrate({
      workspaceId,
      rootPath: props.activeRootPath,
      targetBranch: targetBranch.value,
      targetHead: plan.value.targetHead,
      sources: orderedSelection.value.map((row) => ({ branch: row.branch, head: row.head })),
    });
    const result = (await gitUiStore.resolveLongGitAction(appStore, start))?.result;
    if (!result?.ok) throw new Error(result?.summary || "Could not verify integration result.");
    if (generation === request) integrationSummary.value = result.summary || "Integration complete.";
  } catch (error) {
    if (generation === request) integrationError.value = error instanceof Error ? error.message : String(error);
    notifications.showError("Could not integrate worktree branches", error, { workspaceId });
  } finally {
    if (generation === request) {
      integrating.value = false;
      await loadPlan();
    }
  }
}

const siblings = computed<Array<{ path: string; branch: string; isCurrent?: boolean; isMainWorktree?: boolean }>>(
  () => props.snapshot.siblingWorktrees || [],
);

const taskHeads = computed(() => {
  const heads = new Map<string, { id: string; name: string; head: string }[]>();
  for (const ws of props.workspaces) {
    const task = appStore.payload?.taskRunner?.[ws.id] as { state?: string; verifiedHead?: string } | undefined;
    if (!ws.cwd || task?.state !== "completed" || !task.verifiedHead) continue;
    const key = pathKey(ws.cwd);
    const list = heads.get(key) || [];
    list.push({ id: ws.id, name: ws.name, head: task.verifiedHead });
    heads.set(key, list);
  }
  return heads;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onDeleteWorktree(entry: any) {
  if (!props.workspaceId) return;
  gitUiStore.confirmRemoveWorktree(props.workspaceId, {
    worktreePath: entry.path,
    branch: entry.branch || "unknown",
    branchMerged: entry.branchMerged === true,
    dirtyCount: entry.dirtyCount,
  });
}
</script>

<style scoped>
.worktree-integrate {
  overflow-wrap: anywhere;
  border-top: 1px solid var(--border-color, rgba(128, 128, 128, 0.25));
  margin-top: 0.75rem;
}
.worktree-integrate__toggle {
  align-items: center;
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  display: flex;
  font: inherit;
  justify-content: space-between;
  padding: 0.8rem 0.25rem;
  text-align: left;
  width: 100%;
}
.worktree-integrate__toggle span:first-child {
  display: grid;
  gap: 0.15rem;
}
.worktree-integrate__toggle small,
.worktree-integrate__intro,
.worktree-integrate__target-path {
  color: var(--muted);
  font-size: 0.82rem;
}
.worktree-integrate__body {
  display: grid;
  gap: 0.65rem;
  padding: 0 0.25rem 0.75rem;
}
.worktree-integrate__intro,
.worktree-integrate__target-path {
  margin: 0;
}
.worktree-integrate__target {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.worktree-integrate__target .custom-select {
  --cs-width: min(16rem, 100%);
}
.worktree-integrate__rows {
  list-style: none;
  margin: 0;
  padding: 0;
}
.worktree-integrate__rows li {
  border-top: 1px solid var(--border-color, rgba(128, 128, 128, 0.2));
  padding: 0.55rem 0;
}
.worktree-integrate__row-head {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.worktree-integrate__counts,
.worktree-integrate__files {
  color: var(--muted);
  font-size: 0.82rem;
}
.worktree-integrate__checkbox-space {
  width: 1rem;
}
.worktree-integrate__rows p {
  font-size: 0.82rem;
  margin: 0.25rem 0 0 1.5rem;
  overflow-wrap: anywhere;
}
.worktree-integrate__warning,
.worktree-integrate__error {
  color: var(--warning, #d98b22);
}
.worktree-integrate__overlap {
  color: var(--warning, #d98b22);
}
.worktree-integrate__confirm {
  background: var(--surface-raised, rgba(128, 128, 128, 0.1));
  border-radius: 6px;
  padding: 0.65rem;
}
.worktree-integrate__confirm p {
  margin: 0 0 0.55rem;
  overflow-wrap: anywhere;
}
@media (max-width: 560px) {
  .worktree-integrate__row-head {
    align-items: flex-start;
  }
  .worktree-integrate__counts {
    flex-basis: calc(100% - 1.5rem);
    margin-left: 1.5rem;
  }
}
</style>
