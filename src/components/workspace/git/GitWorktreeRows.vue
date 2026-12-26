<template>
  <div class="worktree-rows">
    <header v-if="main" class="worktree-rows__main" :class="{ 'worktree-row--current': main.entry.isCurrent }">
      <div class="worktree-row__info" :title="main.entry.path">
        <strong class="worktree-row__branch">{{ main.branch }}</strong>
        <span class="workspace-chip">main checkout</span>
        <span v-if="main.dirtyText" class="workspace-chip" :title="main.dirtyTitle">{{ main.dirtyText }}</span>
        <span v-if="main.entry.isCurrent" class="workspace-chip workspace-chip--alert"><strong>active</strong></span>
      </div>
      <div class="worktree-row__actions">
        <button
          v-if="!main.entry.isCurrent && main.workspaceId"
          type="button"
          class="button button--ghost button--small"
          :title="`Switch focus to the workspace at ${main.entry.path}.`"
          @click="onOpen(main)"
        >
          Open
        </button>
        <button
          type="button"
          class="button button--ghost button--small worktree-row__more"
          aria-haspopup="menu"
          :aria-expanded="menuPath === main.entry.path"
          :aria-label="`More actions for ${main.branch}`"
          @click="toggleMenu(main, $event)"
        >
          ⋯
        </button>
      </div>
    </header>

    <p v-if="report && linked.length" class="worktree-rows__summary">
      <template v-if="report.targetBranch">
        <span
          >Compared with <strong>{{ report.targetBranch }}</strong></span
        >
        <span>{{ notMerged }} not merged · {{ readyToCleanUp }} ready to clean up</span>
      </template>
      <span v-else>No target branch to compare with.</span>
    </p>
    <p v-else-if="loading" class="git-card__hint" role="status">Checking merge status…</p>
    <p v-if="loadError" class="worktree-rows__error" role="alert">
      Could not read merge status: {{ loadError }}
      <button type="button" class="button button--ghost button--small" @click="loadStatuses()">Retry</button>
    </p>

    <template v-if="!siblings.length">
      <p class="git-card__hint">
        {{
          snapshot.isMainWorktree
            ? "No sibling worktrees. Create one to work on multiple branches in parallel."
            : "No sibling worktrees detected."
        }}
      </p>
    </template>
    <p v-else-if="!linked.length" class="git-card__hint">
      No linked worktrees. Create one to work on multiple branches in parallel.
    </p>

    <section
      v-for="group in groups"
      :key="group.id"
      class="azure-repo-group worktree-rows__group"
      :data-group="group.id"
    >
      <div v-if="group.label" class="worktree-rows__heading">
        <h4 :title="group.title">
          {{ group.label }} <span class="azure-repo-group__count">{{ group.rows.length }}</span>
        </h4>
        <button
          v-if="group.id === 'done' && (cleanupOpen || (readyToCleanUp && canCleanUp()))"
          type="button"
          class="button button--ghost button--small"
          :title="cleanupOpen ? 'Close the cleanup review.' : 'Review which merged worktrees can be removed.'"
          :aria-expanded="cleanupOpen"
          :disabled="busy"
          @click="emit('cleanup', report!.targetBranch)"
        >
          {{ cleanupOpen ? "Close" : "Clean up…" }}
        </button>
      </div>
      <slot v-if="group.id === 'done' && cleanupOpen" name="cleanup" />
      <ul class="worktree-rows__list" :aria-label="group.label || 'Linked worktrees'">
        <li
          v-for="row in group.rows"
          :key="row.entry.path"
          class="worktree-row"
          :class="{ 'worktree-row--current': row.entry.isCurrent }"
        >
          <div class="worktree-row__line">
            <div class="worktree-row__info" :title="row.entry.path">
              <strong class="worktree-row__branch">{{ row.branch }}</strong>
              <span v-if="row.stateText" class="worktree-row__state" :title="row.stateTitle">{{ row.stateText }}</span>
              <span v-if="row.dirtyText" class="workspace-chip" :title="row.dirtyTitle">{{ row.dirtyText }}</span>
              <span v-if="row.activityMs" class="worktree-row__age" :title="row.activityTitle">{{
                formatRelative(row.activityMs)
              }}</span>
              <span v-if="row.entry.isCurrent" class="workspace-chip workspace-chip--alert"
                ><strong>active</strong></span
              >
            </div>
            <div class="worktree-row__actions">
              <button
                v-if="mainAction(row) === 'merge'"
                type="button"
                class="button button--ghost button--small"
                :title="`Review merging ${row.branch} into ${report!.targetBranch}. Nothing is merged yet.`"
                :aria-expanded="mergeBranch === row.branch"
                :disabled="busy"
                @click="emit('merge', report!.targetBranch, row.branch)"
              >
                Merge…
              </button>
              <button
                v-else-if="mainAction(row) === 'open'"
                type="button"
                class="button button--ghost button--small"
                :title="`Switch focus to the workspace at ${row.entry.path}.`"
                @click="onOpen(row)"
              >
                Open
              </button>
              <button
                v-else-if="mainAction(row) === 'terminal'"
                type="button"
                class="button button--ghost button--small"
                :disabled="openingTerminal"
                :title="`Open a new terminal tab in this workspace at ${row.entry.path}`"
                @click="onOpenTerminal(row.entry.path)"
              >
                Open terminal
              </button>
              <button
                type="button"
                class="button button--ghost button--small worktree-row__more"
                aria-haspopup="menu"
                :aria-expanded="menuPath === row.entry.path"
                :aria-label="`More actions for ${row.branch}`"
                @click="toggleMenu(row, $event)"
              >
                ⋯
              </button>
            </div>
          </div>
          <slot v-if="mergeBranch && mergeBranch === row.branch" name="detail" />
        </li>
      </ul>
    </section>

    <Teleport to="body">
      <div
        v-if="menuRow"
        ref="menuRef"
        class="context-menu"
        role="menu"
        :aria-label="`Actions for ${menuRow.branch}`"
        :style="menuStyle"
        @keydown="onMenuKeydown"
      >
        <button
          v-if="mainAction(menuRow) === 'merge' && menuRow.workspaceId && !menuRow.entry.isCurrent"
          type="button"
          role="menuitem"
          class="context-menu__item"
          @click="choose(onOpen)"
        >
          Open
        </button>
        <button
          v-if="getFilesWorkspace(menuRow.entry)"
          type="button"
          role="menuitem"
          class="context-menu__item"
          :disabled="openingFiles"
          :title="`Open the Files tab at ${menuRow.entry.path}.`"
          @click="choose((row) => onOpenFiles(row.entry))"
        >
          Files
        </button>
        <button
          v-if="canUseTerminal(menuRow.entry) && (menuRow.entry.isMainWorktree || mainAction(menuRow) !== 'terminal')"
          type="button"
          role="menuitem"
          class="context-menu__item"
          :disabled="openingTerminal"
          :title="`Open a new terminal tab in this workspace at ${menuRow.entry.path}`"
          @click="choose((row) => onOpenTerminal(row.entry.path))"
        >
          Open terminal
        </button>
        <button
          v-if="!menuRow.entry.isCurrent && canPushWorktree(menuRow.entry) && menuRow.workspaceId"
          type="button"
          role="menuitem"
          class="context-menu__item"
          :disabled="!!gitUi.busyAction"
          :title="`Push branch ${menuRow.entry.branch} to its tracking remote.`"
          @click="choose(onPush)"
        >
          Push
        </button>
        <button
          v-if="menuRow.entry.branch && !menuRow.entry.detached"
          type="button"
          role="menuitem"
          class="context-menu__item"
          @click="copyValue(menuRow.entry.branch, 'branch:' + menuRow.entry.path)"
        >
          {{ copiedKey === "branch:" + menuRow.entry.path ? "Copied!" : "Copy branch name" }}
        </button>
        <button
          type="button"
          role="menuitem"
          class="context-menu__item"
          :title="menuRow.entry.path"
          @click="copyValue(menuRow.entry.path, menuRow.entry.path)"
        >
          {{ copiedKey === menuRow.entry.path ? "Copied!" : "Copy path" }}
        </button>
        <button
          v-if="!menuRow.entry.isMainWorktree"
          type="button"
          role="menuitem"
          class="context-menu__item context-menu__item--danger"
          :disabled="!!gitUi.busyAction || menuRow.entry.isCurrent"
          :title="
            menuRow.entry.isCurrent
              ? 'Cannot remove the worktree you are currently in. Switch to another workspace first.'
              : `Remove the worktree at ${menuRow.entry.path}. You will be asked to confirm; the underlying branch is kept by default.`
          "
          @click="choose(onDelete)"
        >
          Delete
        </button>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { WorktreeStatus, WorktreeStatusReport } from "../../../../electron/shared/worktree-status.js";
import { isProviderInboxKind } from "../../../../electron/shared/review-providers.js";
import { ensureFilesTab } from "../../../app/ensure-files-tab.js";
import { openPathInFilesTab } from "../../../app/open-in-files-tab.js";
import { useContextMenu } from "../../../composables/useContextMenu.js";
import { useAppStore } from "../../../stores/app.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { isPeerWindow } from "../../../window-backend.js";
import { pathKey } from "./worktree-path.js";

interface WorktreeEntry {
  path: string;
  branch?: string;
  isCurrent?: boolean;
  isMainWorktree?: boolean;
  detached?: boolean;
  bare?: boolean;
  prunable?: boolean;
  locked?: boolean;
  dirty?: boolean;
  dirtyCount?: number;
  dirtyKnown?: boolean;
  dirtyStale?: boolean;
  branchMerged?: boolean;
  lastActivityMs?: number;
}
type GroupId = "pending" | "unmerged" | "empty" | "done" | "unknown";
type Row = ReturnType<typeof toRow>;

const props = defineProps<{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  snapshot: Record<string, any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workspaces: any[];
  workspaceId: string;
  activeRootPath: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gitUi: Record<string, any>;
  /** The branch whose row shows the `detail` slot. */
  mergeBranch: string;
  /** Shows the `cleanup` slot in the "done" group, which then stays even without rows. */
  cleanupOpen: boolean;
  /** A merge is running, so nothing else may be opened. */
  busy: boolean;
}>();
const emit = defineEmits<{
  merge: [target: string, branch: string];
  cleanup: [target: string];
  remove: [entry: { path: string; branch?: string; branchMerged: boolean; dirtyCount: number | null }];
}>();

const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();

const siblings = computed<WorktreeEntry[]>(() => props.snapshot.siblingWorktrees || []);
const linked = computed(() => siblings.value.filter((entry) => !entry.isMainWorktree));

// ── Merge status ──
const report = ref<WorktreeStatusReport | null>(null);
const loading = ref(false);
const loadError = ref("");
let generation = 0;

/** `quiet`: a reload nobody asked for, which shows a failure in place without a toast. */
async function loadStatuses(quiet = false) {
  const request = ++generation;
  loadError.value = "";
  loading.value = false;
  const api = appStore.getApi();
  if (!props.workspaceId || !linked.value.length || !api?.gitWorktreeStatuses) return;
  loading.value = true;
  try {
    const result = await api.gitWorktreeStatuses({ workspaceId: props.workspaceId, rootPath: props.activeRootPath });
    if (request === generation) report.value = result;
  } catch (error) {
    if (request !== generation) return;
    // A paired host on an older build has no such route.
    const issue = error as { kind?: string; statusCode?: number };
    if (issue.kind === "http" && issue.statusCode === 404) return;
    loadError.value = error instanceof Error ? error.message : String(error);
    if (!quiet)
      notifications.showError("Could not read worktree merge status", error, { workspaceId: props.workspaceId });
  } finally {
    if (request === generation) loading.value = false;
  }
}

watch(
  () => [props.workspaceId, props.activeRootPath],
  () => {
    report.value = null;
    menuPath.value = "";
  },
);
watch(
  // `stateToken` covers HEAD and refs; a sibling switching to an existing branch changes only the list.
  () =>
    JSON.stringify([
      props.workspaceId,
      props.activeRootPath,
      props.snapshot.stateToken,
      siblings.value.map((entry) => [entry.path, entry.branch]),
    ]),
  () => loadStatuses(),
  { immediate: true },
);
// Uncommitted files change without moving a ref, so look again when the window comes back.
const reloadOnFocus = () => {
  if (!loading.value) void loadStatuses(true);
};
onMounted(() => window.addEventListener("focus", reloadOnFocus));
onUnmounted(() => {
  window.removeEventListener("focus", reloadOnFocus);
  generation++;
});

// ── Rows ──
const statuses = computed(() => new Map((report.value?.rows || []).map((row) => [pathKey(row.path), row])));

// Without case also on macOS, where Git and the workspace may spell one folder differently.
const workspaceKey = (path: string) => pathKey(path).toLowerCase();
const workspaceIdsByPath = computed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  () => new Map(props.workspaces.map((ws: any) => [workspaceKey(String(ws.cwd || "")), ws.id as string])),
);

const commits = (count: number) => `${count} ${count === 1 ? "commit" : "commits"}`;

function describe(status: WorktreeStatus, target: string): { group: GroupId; text: string; title?: string } {
  if (status.reason === "target") return { group: "done", text: "Target branch" };
  switch (status.state) {
    case "unmerged": {
      const behind = status.behind ? ` · ${status.behind} behind` : "";
      return { group: "unmerged", text: `${commits(status.ahead)} not in ${target}${behind}` };
    }
    case "empty":
      return { group: "empty", text: "No commits yet" };
    case "merged":
      return { group: "done", text: "Merged" };
    case "integrated":
      return {
        group: "done",
        text: `Changes already in ${target}`,
        title: `Clean up skips this worktree because its commits are not in ${target}. You can remove it with Delete.`,
      };
    case "unknown":
      return {
        group: "unknown",
        text:
          {
            detached: "Detached HEAD",
            "no-history": "No branch history",
            undone: "Its commits were undone or rewritten",
            "no-own-commits": "No commits of its own",
            target: "Merge status unknown",
          }[status.reason!] ?? "Merge status unknown",
      };
  }
}

function toRow(entry: WorktreeEntry) {
  const branch = entry.detached ? "" : entry.branch || "";
  const found = statuses.value.get(pathKey(entry.path));
  const status = found?.branch === branch ? found : undefined;
  const target = report.value?.targetBranch || "";
  const described: ReturnType<typeof describe> = status ? describe(status, target) : { group: "pending", text: "" };
  // The current worktree has the live snapshot value; for the others the report has just read it.
  const checked = entry.isMainWorktree ? report.value?.mainDirtyCount : status?.dirtyCount;
  const fromReport = entry.isCurrent ? null : (checked ?? null);
  const known = fromReport ?? (entry.dirtyKnown === false ? null : entry.dirty ? entry.dirtyCount || 0 : 0);
  const stale = fromReport === null && !!entry.dirtyStale;
  let dirtyText = known ? `${known} dirty${stale ? " · stale" : ""}` : "";
  let dirtyTitle = stale ? "Last known status; it may be out of date." : "Uncommitted changes";
  // While the report is on its way the check is still running, so say nothing.
  if (known === null && !(loading.value && !status)) {
    // Only an older host sends a last known value for a checkout it does not scan.
    dirtyText = stale && entry.dirty ? "Last known dirty · stale" : "changes not checked";
    dirtyTitle = "This worktree could not be checked for uncommitted changes.";
  }
  const useActivity = entry.isCurrent || !status?.lastCommitAt;
  const activityMs = (useActivity ? entry.lastActivityMs : status?.lastCommitAt) || status?.lastCommitAt || 0;
  return {
    entry,
    status,
    branch: branch || "detached",
    group: described.group,
    stateText: described.text,
    stateTitle: described.title,
    dirtyText,
    dirtyTitle,
    activityMs,
    activityTitle: `${useActivity ? "Last activity" : "Last commit"} at ${formatAbsolute(activityMs)}`,
    workspaceId: workspaceIdsByPath.value.get(workspaceKey(entry.path)) || "",
  };
}

const main = computed(() => {
  const entry = siblings.value.find((item) => item.isMainWorktree);
  return entry ? toRow(entry) : null;
});

const rows = computed(() =>
  linked.value.map(toRow).sort((a, b) => b.activityMs - a.activityMs || a.branch.localeCompare(b.branch)),
);

const groups = computed(() => {
  const target = report.value?.targetBranch || "";
  const all: Array<{ id: GroupId; label: string; title?: string }> = [
    { id: "pending", label: "" },
    {
      id: "unmerged",
      label: "Not merged",
      title: `A squash-merged branch can still show here if ${target} later changed the same lines.`,
    },
    { id: "empty", label: "In progress" },
    { id: "done", label: `In ${target}` },
    { id: "unknown", label: "Unknown" },
  ];
  return all
    .map((group) => ({ ...group, rows: rows.value.filter((row) => row.group === group.id) }))
    .filter((group) => group.rows.length || (group.id === "done" && props.cleanupOpen));
});

const notMerged = computed(() => rows.value.filter((row) => row.group === "unmerged").length);
// Only what cleanup would offer: an ancestor of the local target with nothing uncommitted. An older host does not say
// which target contains the branch.
const readyToCleanUp = computed(
  () =>
    rows.value.filter(
      ({ entry, status }) =>
        status?.state === "merged" &&
        status.inLocalTarget !== false &&
        status.dirtyCount === 0 &&
        !entry.isCurrent &&
        !entry.locked,
    ).length,
);

// The Integrate panel plans only for a target that is checked out exactly once.
function targetCheckedOut() {
  const target = report.value?.targetBranch;
  return !!target && siblings.value.filter((entry) => !entry.detached && entry.branch === target).length === 1;
}

// Same availability as GitWorktreeCleanup itself: the local desktop only.
function canCleanUp() {
  const api = appStore.getApi();
  return (
    targetCheckedOut() &&
    !api?.isRemote &&
    !isPeerWindow() &&
    !!api?.gitWorktreeCleanupPlan &&
    !!api?.gitWorktreeCleanup
  );
}

const canOpenTerminal = computed(() => {
  const active = appStore.activeWorkspace;
  return active && active.id === props.workspaceId && active.kind !== "docker" && !isProviderInboxKind(active.kind);
});

function canUseTerminal(entry: WorktreeEntry) {
  return !!canOpenTerminal.value && !!entry.path && !entry.bare && !entry.prunable;
}

function mainAction(row: Row): "merge" | "open" | "terminal" | "" {
  if (row.status?.fastForward && targetCheckedOut()) {
    if (appStore.getApi()?.gitWorktreePlan) return "merge";
  }
  if (row.workspaceId && !row.entry.isCurrent) return "open";
  return canUseTerminal(row.entry) ? "terminal" : "";
}

// ── Row menu ──
const menuPath = ref("");
const menuRef = ref<HTMLElement | null>(null);
const menuStyle = ref({ left: "0px", top: "0px" });
let menuTrigger: HTMLElement | null = null;
const menuRow = computed(() =>
  menuPath.value
    ? [main.value, ...rows.value].find((row): row is Row => row?.entry.path === menuPath.value)
    : undefined,
);

function closeMenu(returnFocus = false) {
  menuPath.value = "";
  if (returnFocus) menuTrigger?.focus();
}

useContextMenu({
  isOpen: () => !!menuPath.value,
  menuRef,
  onClose: () => closeMenu(),
  // The opening click reaches the document too.
  ignoreSelector: ".worktree-row__more",
});

async function toggleMenu(row: Row, event: MouseEvent) {
  if (menuPath.value === row.entry.path) return closeMenu();
  menuTrigger = event.currentTarget as HTMLElement;
  menuPath.value = row.entry.path;
  const anchor = menuTrigger.getBoundingClientRect();
  await nextTick();
  const menu = menuRef.value;
  if (!menu) return;
  const below = anchor.bottom + 4;
  const top = below + menu.offsetHeight > window.innerHeight ? anchor.top - menu.offsetHeight - 4 : below;
  menuStyle.value = { left: `${Math.max(4, anchor.right - menu.offsetWidth)}px`, top: `${Math.max(4, top)}px` };
  await nextTick();
  menu.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" || event.key === "Tab") {
    // Tab moves on from the trigger, not from the end of <body> where the menu lives.
    if (event.key === "Escape") event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
    return;
  }
  const items = [...(menuRef.value?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') || [])];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
  if (next === undefined || !items.length) return;
  event.preventDefault();
  items.at(next % items.length)?.focus();
}

async function choose(action: (row: Row) => unknown) {
  const row = menuRow.value;
  if (!row) return;
  closeMenu(true);
  await action(row);
}

// ── Actions ──
async function onOpen(row: Row) {
  try {
    await appStore.activateWorkspaceInGrid(row.workspaceId);
  } catch (error) {
    notifications.showError("Could not open the worktree workspace", error, { workspaceId: row.workspaceId });
  }
}

async function onPush(row: Row) {
  try {
    await gitUiStore.gitPush(row.workspaceId);
  } catch (error) {
    notifications.showError("Could not push the worktree branch", error, { workspaceId: row.workspaceId });
  }
}

function onDelete(row: Row) {
  const { entry, status } = row;
  // A branch without commits of its own loses nothing either.
  const branchMerged = status ? status.state === "merged" || status.state === "empty" : entry.branchMerged === true;
  // Removing the worktree deletes its uncommitted files. Null when nobody could count them.
  const counted = entry.dirtyCount || (entry.dirty || entry.dirtyKnown === false ? null : 0);
  const dirtyCount = status ? status.dirtyCount : counted;
  emit("remove", { path: entry.path, branch: entry.branch, branchMerged, dirtyCount });
}

function canPushWorktree(entry: WorktreeEntry) {
  // Gate same as toolbar Push: has remote, not detached
  if (!entry.branch || entry.detached) return false;
  return Object.keys(props.snapshot.remotes || {}).some((key) => !key.includes(":"));
}

const openingTerminal = ref(false);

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

const filesWorkspacesByPath = computed(() => {
  const byPath = new Map<string, { id: string; cwd: string }>();
  for (const ws of props.workspaces) {
    if (!ws.id || !ws.cwd || ws.kind === "group" || ws.kind === "docker" || isProviderInboxKind(ws.kind)) continue;
    const key = pathKey(ws.cwd);
    if (!byPath.has(key) || ws.id === props.workspaceId) byPath.set(key, ws);
  }
  return byPath;
});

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

function formatRelative(ms: number): string {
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
  return `${Math.round(days / 365)}y ago`;
}

function formatAbsolute(ms: number): string {
  return ms ? new Date(ms).toLocaleString() : "";
}
</script>

<style scoped>
.worktree-rows {
  display: grid;
  gap: 8px;
  font-size: 12px;
}
.worktree-rows__main,
.worktree-row {
  padding: 6px 8px 6px 12px;
}
.worktree-rows__main,
.worktree-row__line {
  align-items: center;
  display: flex;
  gap: 8px;
  justify-content: space-between;
}
.worktree-rows__main {
  border: 1px solid var(--border);
  border-radius: 6px;
}
.worktree-row--current {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.worktree-rows__summary {
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  justify-content: space-between;
  margin: 0;
}
.worktree-rows__error {
  color: var(--warning, #d98b22);
  margin: 0;
  overflow-wrap: anywhere;
}
/* The review inbox's group card. Its colours are defined only inside .azure-inbox. */
.worktree-rows__group {
  --inbox-soft: color-mix(in srgb, var(--text) 68%, var(--muted));
  --inbox-pill-bg: rgba(var(--tint), 0.08);
  --inbox-head-bg: color-mix(in srgb, var(--panel), var(--text) 6%);
}
.worktree-rows__heading {
  align-items: center;
  background: var(--inbox-head-bg);
  border-bottom: 1px solid var(--border);
  display: flex;
  gap: 8px;
  justify-content: space-between;
  min-height: 28px;
  padding: 5px 8px 5px 12px;
}
.worktree-rows__heading h4 {
  align-items: center;
  display: flex;
  font-size: 13px;
  gap: 8px;
  margin: 0;
}
.worktree-rows__list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.worktree-row + .worktree-row {
  border-top: 1px solid var(--border);
}
.worktree-row__info {
  align-items: center;
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}
.worktree-row__branch {
  overflow-wrap: anywhere;
}
.worktree-row__state,
.worktree-row__age {
  color: var(--muted);
}
.worktree-row__actions {
  display: flex;
  flex: 0 0 auto;
  gap: 6px;
}
@media (pointer: coarse), (max-width: 560px) {
  .worktree-row__actions .button {
    min-height: 36px;
    min-width: 36px;
  }
}
</style>
