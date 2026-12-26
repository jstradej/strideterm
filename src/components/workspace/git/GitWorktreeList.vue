<template>
  <div>
    <GitWorktreeRows
      :snapshot="snapshot"
      :workspaces="workspaces"
      :workspace-id="workspaceId"
      :active-root-path="activeRootPath"
      :git-ui="gitUi"
      :merge-branch="mode === 'merge' ? mergeBranch : ''"
      :cleanup-open="mode === 'cleanup'"
      :busy="integrating"
      @merge="toggleMerge"
      @cleanup="toggleCleanup"
      @remove="onDeleteWorktree"
    >
      <template #detail>
        <div class="worktree-merge">
          <p v-if="planLoading" role="status">Checking {{ mergeBranch }}…</p>
          <div v-else-if="planError" class="worktree-integrate__error" role="alert">
            {{ planError }}
            <button type="button" class="button button--ghost button--small" @click="loadPlan(mergeTarget)">
              Retry
            </button>
          </div>
          <p v-else-if="mergeCheck.reason" class="worktree-integrate__warning">{{ mergeCheck.reason }}</p>
          <template v-else-if="mergeCheck.row">
            <p>
              Fast-forward <strong>{{ mergeTarget }}</strong> to <strong>{{ mergeBranch }}</strong>:
              {{ mergeCheck.row.ahead }} {{ mergeCheck.row.ahead === 1 ? "commit" : "commits" }},
              {{ mergeCheck.row.files.length }} changed {{ mergeCheck.row.files.length === 1 ? "file" : "files" }}.
            </p>
            <details v-if="mergeCheck.row.files.length" class="disclosure worktree-integrate__files">
              <summary>Changed files</summary>
              <div v-for="file in mergeCheck.row.files" :key="file">
                <code>{{ file }}</code>
              </div>
            </details>
            <p v-if="mergeCheck.row.overlap.length" class="worktree-integrate__overlap">
              {{ mergeCheck.row.overlap.length }} overlapping
              {{ mergeCheck.row.overlap.length === 1 ? "file" : "files" }}: {{ mergeCheck.row.overlap.join(", ") }}
            </p>
            <p
              v-for="task in taskHeads.get(pathKey(mergeCheck.row.path))"
              :key="task.id"
              :class="{ 'worktree-integrate__warning': task.head !== mergeCheck.row.head }"
            >
              {{ task.name }} ·
              {{
                task.head === mergeCheck.row.head
                  ? "Matches evaluated commit"
                  : "Changed since evaluation at " + task.head.slice(0, 8)
              }}
            </p>
          </template>
          <p v-if="integrationError" class="worktree-integrate__error" role="alert">{{ integrationError }}</p>
          <div class="worktree-merge__actions">
            <button
              v-if="!planLoading && !planError && mergeCheck.row && !mergeCheck.reason"
              type="button"
              class="button button--primary button--small"
              :disabled="integrating"
              @click="mergeOne"
            >
              {{ integrating ? "Merging…" : `Merge into ${mergeTarget}` }}
            </button>
            <button type="button" class="button button--ghost button--small" :disabled="integrating" @click="mode = ''">
              Cancel
            </button>
          </div>
        </div>
      </template>
      <template #cleanup>
        <GitWorktreeCleanup
          class="worktree-cleanup--inline"
          autoload
          :workspace-id="workspaceId"
          :root-path="activeRootPath"
          :target-branch="cleanupTarget"
        />
      </template>
    </GitWorktreeRows>

    <section
      v-if="workspaceId && (siblings.length > 1 || mode === 'panel')"
      class="azure-repo-group worktree-integrate"
      aria-label="Integrate worktree branches"
    >
      <button
        class="worktree-integrate__toggle"
        type="button"
        :aria-expanded="mode === 'panel'"
        :disabled="integrating && mode === 'merge'"
        @click="togglePanel"
      >
        <span
          ><strong>Merge several branches</strong
          ><small>Fast-forward a local target through several checked-out branches, in order</small></span
        >
        <span aria-hidden="true">{{ mode === "panel" ? "−" : "+" }}</span>
      </button>
      <div v-if="mode === 'panel'" class="worktree-integrate__body">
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
              <details v-if="row.files.length" class="disclosure worktree-integrate__files">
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
import { computed, onUnmounted, ref, watch } from "vue";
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
// The three places share the plan and its messages, so only one is open at a time.
const mode = ref<"" | "merge" | "cleanup" | "panel">("");
const mergeBranch = ref("");
const mergeTarget = ref("");
const cleanupTarget = ref("");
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
  () => {
    generation++;
    mode.value = "";
    plan.value = null;
    targetBranch.value = "";
    integrating.value = false;
    planLoading.value = false;
    integrationError.value = "";
    integrationSummary.value = "";
    planError.value = "";
  },
);
onUnmounted(() => {
  generation++;
});

function open(next: typeof mode.value) {
  mode.value = next;
  if (integrating.value) return;
  integrationError.value = "";
  integrationSummary.value = "";
}

async function togglePanel() {
  if (mode.value === "panel") {
    mode.value = "";
    return;
  }
  open("panel");
  if (!integrating.value) await loadPlan();
}

async function toggleMerge(target: string, branch: string) {
  if (mode.value === "merge" && mergeBranch.value === branch) {
    mode.value = "";
    return;
  }
  mergeTarget.value = target;
  mergeBranch.value = branch;
  open("merge");
  await loadPlan(target);
}

function toggleCleanup(target: string) {
  if (mode.value === "cleanup") {
    mode.value = "";
    return;
  }
  cleanupTarget.value = target;
  open("cleanup");
}

/** What the inline merge may offer. Anything but a clean row of the asked target gives a reason instead. */
const mergeCheck = computed(() => {
  const current = plan.value;
  const row = current?.rows.find((item) => item.branch === mergeBranch.value);
  const refusal = () => {
    if (!current || current.targetBranch !== mergeTarget.value) return `No plan for ${mergeTarget.value}.`;
    if (current.targetBlocked) return current.targetBlocked;
    if (!row) return `${mergeBranch.value} is not in the integration plan.`;
    if (row.merged) return `${mergeBranch.value} is already in ${mergeTarget.value}.`;
    return row.blocked;
  };
  return { row, reason: refusal() };
});

async function loadPlan(target = targetBranch.value) {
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
  if (value && value !== plan.value?.targetBranch && mode.value === "panel") {
    integrationSummary.value = "";
    integrationError.value = "";
    await loadPlan();
  }
});

async function integrateSelected() {
  if (confirming.value) await integrate(orderedSelection.value);
}

async function mergeOne() {
  const { row, reason } = mergeCheck.value;
  if (row && !reason && !planLoading.value && !planError.value) await integrate([row]);
}

async function integrate(sources: WorktreeRow[]) {
  if (!plan.value || plan.value.targetBlocked || !sources.length || integrating.value) return;
  const inline = mode.value === "merge";
  let merged = false;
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
      sources: sources.map((row) => ({ branch: row.branch, head: row.head })),
    });
    const result = (await gitUiStore.resolveLongGitAction(appStore, start))?.result;
    if (!result?.ok) throw new Error(result?.summary || "Could not verify integration result.");
    if (generation === request) {
      merged = true;
      integrationSummary.value = result.summary || "Integration complete.";
    }
  } catch (error) {
    if (generation === request) integrationError.value = error instanceof Error ? error.message : String(error);
    notifications.showError("Could not integrate worktree branches", error, { workspaceId });
  } finally {
    if (generation === request) {
      integrating.value = false;
      // The finished operation reports itself (app-operation-reports.ts).
      if (inline && merged) mode.value = "";
      else await loadPlan();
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
.worktree-merge {
  display: grid;
  gap: 6px;
  margin-top: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.worktree-merge p {
  margin: 0;
}
.worktree-merge__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.worktree-merge code,
.worktree-integrate code {
  font-size: 11px;
}
.worktree-cleanup.worktree-cleanup--inline {
  border-bottom: 1px solid var(--border);
  border-top: 0;
  margin: 0;
  padding: 6px 12px 8px;
}
/* The group cards above, whose colours are defined only inside .azure-inbox. */
.worktree-integrate {
  --inbox-head-bg: color-mix(in srgb, var(--panel), var(--text) 6%);
  font-size: 12px;
  margin-top: 8px;
  overflow-wrap: anywhere;
}
.worktree-integrate__toggle {
  align-items: center;
  background: var(--inbox-head-bg);
  border: 0;
  color: inherit;
  cursor: pointer;
  display: flex;
  font: inherit;
  gap: 8px;
  justify-content: space-between;
  padding: 6px 12px;
  text-align: left;
  width: 100%;
}
.worktree-integrate__toggle:disabled {
  cursor: default;
  opacity: 0.6;
}
.worktree-integrate__toggle span:first-child {
  display: grid;
  gap: 2px;
}
.worktree-integrate__toggle strong {
  font-size: 13px;
}
.worktree-integrate__toggle small,
.worktree-integrate__intro,
.worktree-integrate__target-path {
  color: var(--muted);
  font-size: 12px;
}
.worktree-integrate__body {
  border-top: 1px solid var(--border);
  display: grid;
  gap: 8px;
  padding: 8px 12px;
}
.worktree-integrate__body > .button {
  justify-self: start;
}
.worktree-integrate__intro,
.worktree-integrate__target-path {
  margin: 0;
}
.worktree-integrate__target {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.worktree-integrate__target .custom-select {
  --cs-width: min(16rem, 100%);
  --font-size-body: 12px;
}
.worktree-integrate__rows {
  list-style: none;
  margin: 0;
  padding: 0;
}
.worktree-integrate__rows li {
  border-top: 1px solid var(--border);
  padding: 8px 0;
}
.worktree-integrate__row-head {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.worktree-integrate__row-head input[type="checkbox"] {
  flex: 0 0 auto;
  height: 14px;
  margin: 0;
  padding: 0;
  width: 14px;
}
.worktree-integrate__row-head strong {
  max-width: calc(100% - 22px);
}
/* Undoes the global field-caption style (overlay.css). */
.worktree-integrate__row-head span {
  font-size: inherit;
  letter-spacing: normal;
  text-transform: none;
}
.worktree-integrate__counts,
.worktree-integrate__files {
  color: var(--muted);
}
.worktree-integrate__checkbox-space {
  flex: 0 0 auto;
  width: 14px;
}
/* 22px: the checkbox and the gap, so these line up with the branch name. */
.worktree-integrate__rows p,
.worktree-integrate__rows details,
.worktree-integrate__rows li > .button {
  margin: 4px 0 0 22px;
}
.worktree-integrate__warning,
.worktree-integrate__error,
.worktree-integrate__overlap {
  color: var(--warning, #d98b22);
}
.worktree-integrate__confirm {
  background: rgba(var(--tint), 0.06);
  border-radius: 6px;
  padding: 8px;
}
.worktree-integrate__confirm p {
  margin: 0 0 8px;
}
@media (max-width: 560px) {
  .worktree-integrate__counts {
    flex-basis: calc(100% - 22px);
    margin-left: 22px;
  }
  .worktree-integrate__counts + .workspace-chip {
    margin-left: 22px;
  }
}
</style>
