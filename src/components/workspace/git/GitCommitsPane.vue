<template>
  <div class="git-branches__commits-pane">
    <div class="git-branches__pane-head">
      <strong>
        <template v-if="compareBase">{{ compareBase }} … HEAD</template>
        <template v-else-if="selectedRef">Commits on {{ selectedRef }}</template>
        <template v-else>All commits</template>
      </strong>
      <span
        v-if="compactHistory && loadedCount && historyQueryActive"
        class="git-branches__pane-count"
        :title="`${filteredHistoryCommits.length} of ${loadedCount} commit(s) match`"
        >{{ filteredHistoryCommits.length }} of {{ loadedCount }}</span
      >
      <span v-else-if="loadedCount" class="git-branches__pane-count" :title="`${loadedCount} commit(s) shown`"
        >{{ loadedCount }} {{ loadedCount === 1 ? "commit" : "commits" }}</span
      >
      <span
        v-if="compactHistory && baseBranch"
        class="git-branches__pane-vs"
        :title="`New work is measured against ${baseBranch}`"
        >vs {{ baseBranch }}</span
      >
      <template v-if="compareBase">
        <GitDiffStat v-if="compareDiffStat" :stat="compareDiffStat" />
        <span
          v-if="compareCountsLoading"
          class="git-branches__pane-count git-branches__pane-count--muted"
          title="Computing ahead/behind counts…"
          >ahead/behind …</span
        >
        <template v-else>
          <span
            v-if="compareAhead > 0"
            class="git-branches__pane-count git-branches__pane-count--ahead"
            :title="`Your branch has ${compareAhead} commit(s) that ${compareBase} doesn't.`"
            >{{ compareAhead }} ahead</span
          >
          <span
            v-if="compareBehind > 0"
            class="git-branches__pane-count git-branches__pane-count--behind"
            :title="behindTooltip"
            >{{ compareBehind }} behind</span
          >
        </template>
      </template>
      <span v-if="graphError" class="git-branches__pane-error">— {{ graphError }}</span>
      <Spinner v-if="graphLoadingMore" size="sm" class="git-branches__pane-more" title="Loading more commits…" />
      <span v-if="selectedRef || compareBase || compactHistory" class="git-branches__pane-spacer"></span>
      <button
        v-if="selectedRef && !compareBase"
        type="button"
        class="button button--ghost button--small"
        title="Clear branch filter — show commits from all refs."
        @click="onSelectRef('')"
      >
        Show all
      </button>
      <button
        v-if="compareBase"
        type="button"
        class="button button--ghost button--small"
        title="Exit compare-with-base mode."
        @click="compareBase = ''"
      >
        Exit compare
      </button>
      <span v-if="compactHistory" class="git-branches__pane-fetch" aria-live="polite"
        >Last fetch: {{ snapshot.lastFetchAt ? formatDateLabel(snapshot.lastFetchAt) : "Unknown" }}</span
      >
    </div>
    <GitHistoryFilters
      v-if="!compactHistory"
      v-model:user-filter="userFilter"
      v-model:date-filter="dateFilter"
      v-model:custom-since="customSince"
      v-model:custom-until="customUntil"
      v-model:paths-filter="pathsFilter"
      v-model:topo-order="topoOrder"
      v-model:view-mode="viewMode"
      v-model:graph-limit="graphLimit"
      v-model:compare-base="compareBase"
      v-model:include-base-updates="includeBaseUpdates"
      :known-authors="knownAuthors"
      :base-branch-options="baseBranchOptions"
      :default-branch="branchList.defaultBranch"
      :default-remote="branchList.defaultRemote"
      :remote-names="effectiveRemoteNames"
      :has-active-filters="hasActiveFilters"
      @clear="resetFilters"
    />
    <div v-if="showCompareEmptyState" class="git-branches__compare-empty" role="status" aria-live="polite">
      <span class="git-branches__compare-empty-icon" aria-hidden="true">✓</span>
      <div class="git-branches__compare-empty-text">
        <strong>No commits ahead of {{ compareBase }}.</strong>
        <span>Your branch has nothing this base doesn't already have.</span>
      </div>
      <button
        v-if="!includeBaseUpdates"
        type="button"
        class="button button--ghost button--small"
        title="Switch to walking base...HEAD so you also see commits on the base since fork."
        @click="includeBaseUpdates = true"
      >
        Include base updates
      </button>
    </div>
    <GitTreeGraph
      v-else-if="viewMode === 'graph'"
      :commits="compactHistory ? filteredHistoryCommits : commits"
      :head="head"
      :refs="refs"
      :selected-hash="selectedHash"
      :selected-hashes="selectedHashes"
      :loading="graphLoading"
      :pending="graphPending"
      :error="graphError"
      :flat="graphFlatMode"
      :history="compactHistory"
      :history-layout="true"
      :range-base="compactHistory ? baseBranch : ''"
      :reach-commits="compactHistory ? commits : undefined"
      @select="onSelectCommit"
      @open="onOpenCommitDialog"
      @contextmenu="onCommitContextMenu"
    />
    <div v-else class="git-branches__flat-log">
      <div v-if="graphLoading && !commits.length" class="git-branches__placeholder">
        <Spinner size="sm" label="Loading…" />
      </div>
      <GitCommitLog
        v-else
        :commits="compactHistory ? filteredHistoryCommits : commits"
        :selected-commit="selectedShortHash"
        :ahead-count="0"
        @select="onSelectCommitShort"
        @show-info="onShowCommitInfoFlat"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import GitTreeGraph from "./GitTreeGraph.vue";
import GitCommitLog from "./GitCommitLog.vue";
import GitHistoryFilters from "./GitHistoryFilters.vue";
import GitDiffStat from "./GitDiffStat.vue";
import Spinner from "../../common/Spinner.vue";
import type { GraphCommit } from "./useBranchTree.js";

defineProps<{
  compactHistory: boolean;
  selectedRef: string;
  loadedCount: number;
  historyQueryActive: boolean;
  filteredHistoryCommits: GraphCommit[];
  baseBranch: string;
  compareDiffStat: Record<string, unknown> | null;
  compareCountsLoading: boolean;
  compareAhead: number;
  compareBehind: number;
  behindTooltip: string;
  graphError: string;
  graphLoadingMore: boolean;
  onSelectRef: (ref: string) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  snapshot: Record<string, any>;
  knownAuthors: string[];
  baseBranchOptions: string[];
  branchList: { defaultBranch: string; defaultRemote: string };
  effectiveRemoteNames: string[];
  hasActiveFilters: boolean;
  resetFilters: () => void;
  showCompareEmptyState: boolean;
  commits: GraphCommit[];
  head: string;
  refs: Record<string, string>;
  selectedHash: string;
  selectedHashes: string[];
  graphLoading: boolean;
  graphPending: boolean;
  graphFlatMode: boolean;
  onSelectCommit: (hash: string, mods?: { ctrl: boolean; shift: boolean }) => void;
  onOpenCommitDialog: (hash: string) => void;
  onCommitContextMenu: InstanceType<typeof GitTreeGraph>["$props"]["onContextmenu"];
  selectedShortHash: string;
  onSelectCommitShort: (shortHash: string) => void;
  onShowCommitInfoFlat: (entry: GraphCommit) => void;
}>();
const userFilter = defineModel<string>("userFilter", { required: true });
const dateFilter = defineModel<"all" | "today" | "week" | "month" | "custom">("dateFilter", { required: true });
const customSince = defineModel<string>("customSince", { required: true });
const customUntil = defineModel<string>("customUntil", { required: true });
const pathsFilter = defineModel<string[]>("pathsFilter", { required: true });
const topoOrder = defineModel<boolean>("topoOrder", { required: true });
const viewMode = defineModel<"graph" | "flat">("viewMode", { required: true });
const graphLimit = defineModel<number>("graphLimit", { required: true });
const compareBase = defineModel<string>("compareBase", { required: true });
const includeBaseUpdates = defineModel<boolean>("includeBaseUpdates", { required: true });

function formatDateLabel(value: string | null | undefined): string {
  if (!value) return "Unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
}
</script>

<style scoped src="./git-branches-tab.css"></style>

<style scoped>
.git-branches__pane-vs {
  color: var(--muted);
  font-size: 11px;
}

.git-branches__pane-fetch {
  margin-left: auto;
  color: var(--muted);
  font-size: 11px;
  text-transform: none;
  letter-spacing: 0;
  white-space: nowrap;
}

.git-branches__pane-more {
  opacity: 0.6;
}

.git-branches__pane-head .git-branches__pane-fetch {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.git-branches__pane-count--ahead {
  background: rgba(76, 175, 80, 0.18);
  color: #6dc070;
}

.git-branches__pane-count--behind {
  background: rgba(76, 110, 175, 0.22);
  color: #80a8e0;
}

.git-branches__pane-count--muted {
  background: rgba(var(--tint), 0.06);
  color: var(--muted);
  font-style: italic;
}

.git-branches__pane-spacer {
  flex: 1;
}

.git-branches__flat-log {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0 6px 8px;
}

.git-branches__compare-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex: 1;
  min-height: 0;
  padding: 24px 16px;
  color: var(--text);
  text-align: center;
}

.git-branches__compare-empty-icon {
  width: 36px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: rgba(76, 175, 80, 0.18);
  color: #6dc070;
  font-size: 20px;
  font-weight: 700;
}

.git-branches__compare-empty-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13px;
  max-width: 360px;
}

.git-branches__compare-empty-text span {
  color: var(--muted);
  font-size: 12px;
}
</style>
