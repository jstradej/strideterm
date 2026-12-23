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
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitUi?: Record<string, any>;
    pushRemote?: string;
  }>(),
  { workspaces: () => [], workspaceId: "", gitUi: () => ({}), pushRemote: "origin" },
);

const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();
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
