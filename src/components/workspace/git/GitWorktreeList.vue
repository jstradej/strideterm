<template>
  <div>
    <!-- UC-14: empty state when main worktree with no siblings -->
    <div v-if="siblings.length === 0 && snapshot.isMainWorktree" class="git-card__hint">
      <p>No sibling worktrees. Create one to work on multiple branches in parallel.</p>
    </div>
    <ul v-else-if="siblings.length" class="git-sibling-list">
      <li v-for="entry in siblings" :key="entry.path" :class="{ 'git-sibling--current': entry.isCurrent }">
        <div class="git-sibling__meta">
          <button
            v-if="entry.branch && !entry.detached"
            type="button"
            class="git-sibling__branch"
            :aria-label="`Copy branch name: ${entry.branch}`"
            :title="`${entry.branch}\nClick to copy this branch name to the clipboard.`"
            @click="copyValue(entry.branch, 'branch:' + entry.path)"
          >
            {{ copiedKey === "branch:" + entry.path ? "Copied!" : entry.branch }}
          </button>
          <strong v-else title="detached">detached</strong>
          <button
            type="button"
            class="git-sibling__path"
            :aria-label="`Copy worktree path: ${entry.path}`"
            :title="`${entry.path}\nClick to copy this path to the clipboard.`"
            @click="copyValue(entry.path, entry.path)"
          >
            {{ copiedKey === entry.path ? "Copied!" : entry.path }}
          </button>
        </div>
        <div class="git-sibling__badges">
          <span class="workspace-chip">
            <strong>{{ entry.isMainWorktree ? "main" : "linked" }}</strong> worktree
          </span>
          <span
            v-if="entry.dirtyKnown === false"
            class="workspace-chip workspace-chip--muted"
            :title="'This worktree is not currently being scanned.'"
          >
            <strong>{{ entry.dirtyStale ? "Last known" : "Unknown" }}</strong>
            <template v-if="entry.dirtyStale">{{ ` ${entry.dirty ? "dirty" : "clean"}` }}</template>
            <template v-else> status</template>
            <span v-if="entry.dirtyStale"> · stale</span>
          </span>
          <span
            v-else
            class="workspace-chip"
            :title="entry.dirtyStale ? 'Last known status; it may be out of date.' : undefined"
          >
            <strong>{{ entry.dirty ? String(entry.dirtyCount || 0) : "0" }}</strong>
            {{ entry.dirty ? "dirty" : "clean" }}{{ entry.dirtyStale ? " · stale" : "" }}
          </span>
          <span v-if="entry.isCurrent" class="workspace-chip workspace-chip--alert"><strong>active</strong></span>
          <span
            v-if="entry.lastActivityMs"
            class="workspace-chip workspace-chip--muted"
            :title="`Last activity (HEAD/checkout/commit) at ${formatAbsolute(entry.lastActivityMs)}`"
          >
            <strong>{{ formatRelative(entry.lastActivityMs) }}</strong>
          </span>
        </div>
        <div class="git-sibling__actions">
          <button
            v-if="getFilesWorkspace(entry)"
            :disabled="openingFiles"
            type="button"
            class="button button--ghost button--small"
            :title="`Open the Files tab at ${entry.path}.`"
            @click="onOpenFiles(entry)"
          >
            Files
          </button>
          <button
            v-if="!entry.isCurrent && getWorkspaceId(entry)"
            type="button"
            class="button button--ghost button--small"
            :title="`Switch focus to the workspace at ${entry.path}.`"
            @click="appStore.activateWorkspaceInGrid(getWorkspaceId(entry))"
          >
            Open
          </button>
          <button
            v-if="canOpenTerminal && entry.path && !entry.bare && !entry.prunable"
            type="button"
            class="button button--ghost button--small"
            :disabled="openingTerminal"
            :title="`Open a new terminal tab in this workspace at ${entry.path}`"
            @click="onOpenTerminal(entry.path)"
          >
            Open terminal
          </button>
          <button
            v-if="entry.isCurrent"
            type="button"
            class="button button--ghost button--small"
            disabled
            title="You are currently in this worktree — switch to a different workspace before removing it."
          >
            (active)
          </button>
          <!-- Per-row push: gated by same logic as toolbar Push -->
          <button
            v-if="!entry.isCurrent && canPushWorktree(entry)"
            type="button"
            class="button button--ghost button--small"
            :disabled="!!gitUi.busyAction"
            :title="`Push branch ${entry.branch} to its tracking remote.`"
            @click="onPushWorktree(entry)"
          >
            Push
          </button>
          <!-- Delete worktree: never the main worktree; also disabled for the
               worktree the user is currently in (git refuses anyway). -->
          <button
            v-if="!entry.isMainWorktree"
            type="button"
            class="button button--ghost button--small button--danger"
            :disabled="!!gitUi.busyAction || entry.isCurrent"
            :title="
              entry.isCurrent
                ? 'Cannot remove the worktree you are currently in. Switch to another workspace first.'
                : `Remove the worktree at ${entry.path}. You will be asked to confirm; the underlying branch is kept by default.`
            "
            @click="onDeleteWorktree(entry)"
          >
            Delete
          </button>
        </div>
      </li>
    </ul>
    <p v-else class="git-card__hint">No sibling worktrees detected.</p>

    <section
      v-if="workspaceId && (siblings.length > 1 || integrationOpen)"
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
          <button type="button" class="button button--ghost button--small" @click="loadPlan">Retry</button>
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
import { computed, onUnmounted, ref, watch } from "vue";
import type { WorktreePlan, WorktreeRow } from "../../../../electron/shared/worktree-integration.js";
import { isProviderInboxKind } from "../../../../electron/shared/review-providers.js";
import { ensureFilesTab } from "../../../app/ensure-files-tab.js";
import { openPathInFilesTab } from "../../../app/open-in-files-tab.js";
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

async function loadPlan() {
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
      ...(targetBranch.value ? { targetBranch: targetBranch.value } : {}),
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

const openingTerminal = ref(false);
const canOpenTerminal = computed(() => {
  const active = appStore.activeWorkspace;
  return active && active.id === props.workspaceId && active.kind !== "docker" && !isProviderInboxKind(active.kind);
});

const copiedKey = ref("");
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

async function copyValue(value: string, key: string) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
    await navigator.clipboard.writeText(value);
    copiedKey.value = key;
    if (copiedTimer !== null) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedKey.value = "";
      copiedTimer = null;
    }, 1200);
  } catch (error) {
    copiedKey.value = "";
    notifications.showError("Copy to clipboard failed", error, { workspaceId: props.workspaceId });
  }
}

onUnmounted(() => {
  if (copiedTimer !== null) clearTimeout(copiedTimer);
});

const siblings = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: any[] = [...(props.snapshot.siblingWorktrees || [])];
  // Sort: current first, then most recent activity, then main last among
  // never-touched ones. Keeps the user oriented when many worktrees exist.
  return items.sort((a, b) => {
    if (a.isCurrent && !b.isCurrent) return -1;
    if (b.isCurrent && !a.isCurrent) return 1;
    const aMs = Number(a.lastActivityMs) || 0;
    const bMs = Number(b.lastActivityMs) || 0;
    if (aMs !== bMs) return bMs - aMs;
    if (a.isMainWorktree !== b.isMainWorktree) return a.isMainWorktree ? -1 : 1;
    return String(a.branch || "").localeCompare(String(b.branch || ""));
  });
});

const workspaceIdsByPath = computed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  () => new Map(props.workspaces.map((ws: any) => [String(ws.cwd || "").toLowerCase(), ws.id])),
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getWorkspaceId(entry: any) {
  return workspaceIdsByPath.value.get(String(entry.path || "").toLowerCase()) || "";
}

function pathKey(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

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

const filesWorkspacesByPath = computed(() => {
  const byPath = new Map<string, { id: string; cwd: string }>();
  for (const ws of props.workspaces) {
    if (!ws.id || !ws.cwd || ws.kind === "group" || ws.kind === "docker" || isProviderInboxKind(ws.kind)) continue;
    const key = pathKey(ws.cwd);
    if (!byPath.has(key) || ws.id === props.workspaceId) byPath.set(key, ws);
  }
  return byPath;
});

interface WorktreeEntry {
  path: string;
  bare?: boolean;
  prunable?: boolean;
}

function getFilesWorkspace(entry: WorktreeEntry) {
  if (!entry.path || entry.bare || entry.prunable) return;
  return filesWorkspacesByPath.value.get(pathKey(entry.path));
}

const openingFiles = ref(false);

async function onOpenFiles(entry: WorktreeEntry) {
  const workspace = getFilesWorkspace(entry);
  if (!workspace || openingFiles.value) return;
  openingFiles.value = true;
  try {
    if (appStore.activeWorkspace?.id !== workspace.id) await appStore.activateWorkspaceInGrid(workspace.id);
    await ensureFilesTab(workspace.id);
    const result = await openPathInFilesTab(workspace.id, workspace.cwd);
    if (result !== "opened") throw new Error("Could not load the worktree folder.");
  } catch (error) {
    notifications.showError("Could not open worktree in Files", error, { workspaceId: workspace.id });
  } finally {
    openingFiles.value = false;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function canPushWorktree(entry: any) {
  // Gate same as toolbar Push: has remote, not detached
  if (!entry.branch || entry.detached) return false;
  const remoteCount = Object.keys(props.snapshot.remotes || {}).filter((k: string) => !k.includes(":")).length;
  return remoteCount > 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onPushWorktree(entry: any) {
  const wsId = getWorkspaceId(entry);
  if (wsId) {
    gitUiStore.gitPush(wsId);
  }
}

async function onOpenTerminal(path: string) {
  if (!canOpenTerminal.value || openingTerminal.value) return;
  openingTerminal.value = true;
  try {
    await appStore.quickAddTab(path);
  } catch (error) {
    notifications.showError("Could not open a terminal for this worktree", error, { workspaceId: props.workspaceId });
  } finally {
    openingTerminal.value = false;
  }
}

function formatRelative(ms: number): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 0) return "just now";
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 8) return `${weeks}w ago`;
  const months = Math.round(days / 30);
  if (months < 18) return `${months}mo ago`;
  const years = Math.round(days / 365);
  return `${years}y ago`;
}

function formatAbsolute(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return new Date(ms).toISOString();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onDeleteWorktree(entry: any) {
  if (!props.workspaceId) return;
  gitUiStore.confirmRemoveWorktree(props.workspaceId, {
    worktreePath: entry.path,
    branch: entry.branch || "unknown",
    branchMerged: entry.branchMerged === true,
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
