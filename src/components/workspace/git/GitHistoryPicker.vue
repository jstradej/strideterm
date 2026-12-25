<template>
  <div class="git-history-picker">
    <div class="git-history-picker__search git-history-picker__search--commits">
      <input
        v-model="historyCommitSearch"
        type="search"
        placeholder="Message, author, or hash…"
        aria-label="Search commits"
      />
    </div>
    <button
      v-if="isMobile"
      type="button"
      class="button button--ghost button--small git-history-picker__toggle"
      :class="{ 'git-history-picker__toggle--active': activeFilterCount > 0 }"
      :aria-expanded="filtersOpen ? 'true' : 'false'"
      aria-controls="git-history-filters"
      @click="filtersOpen = !filtersOpen"
    >
      Filters<span v-if="activeFilterCount" class="git-history-picker__toggle-count">{{ activeFilterCount }}</span>
      <span
        :class="['disclosure-chevron', 'disclosure-chevron--down', filtersOpen && 'disclosure-chevron--open']"
        aria-hidden="true"
      />
    </button>
    <div
      v-if="!isMobile || filtersOpen"
      id="git-history-filters"
      class="git-history-picker__filters"
      :class="{ 'git-history-picker__filters--mobile': isMobile }"
    >
      <div class="git-history-picker__select">
        <HistoryRangePicker
          :model-value="selectedRef || '__ALL__'"
          :current="branchList.current"
          :favorites="historyPreferences.favorites"
          :recent="historyPreferences.recent"
          :local="historyLocalNames"
          :remotes="historyRemoteNames"
          :remote-names="effectiveRemoteNames"
          :tags="historyTagNames"
          :default-branch="branchList.defaultBranch"
          :default-remote="branchList.defaultRemote"
          :loading-ref="historyLoadingRef"
          @change="onHistoryRefChange"
          @toggle-favorite="toggleHistoryFavorite"
        />
      </div>
      <GitHistoryFilters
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
        compact
        @clear="resetFilters"
      />
      <span class="git-history-picker__spacer"></span>
      <button
        v-if="hasActiveFilters || historyCommitSearch || selectedRef || compareBase"
        type="button"
        class="button button--ghost button--small"
        title="Clear the search, branch and all commit filters"
        @click="clearHistoryFilters"
      >
        Clear filters
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import GitHistoryFilters from "./GitHistoryFilters.vue";
import HistoryRangePicker from "./HistoryRangePicker.vue";

defineProps<{
  isMobile: boolean;
  activeFilterCount: number;
  selectedRef: string;
  branchList: { current: string; defaultBranch: string; defaultRemote: string };
  historyPreferences: { favorites: string[]; recent: string[] };
  historyLocalNames: string[];
  historyRemoteNames: string[];
  effectiveRemoteNames: string[];
  historyTagNames: string[];
  historyLoadingRef: string;
  onHistoryRefChange: (value: string) => void;
  toggleHistoryFavorite: (ref: string) => void;
  knownAuthors: string[];
  baseBranchOptions: string[];
  hasActiveFilters: boolean;
  resetFilters: () => void;
  clearHistoryFilters: () => void;
}>();
const historyCommitSearch = defineModel<string>("historyCommitSearch", { required: true });
const filtersOpen = defineModel<boolean>("filtersOpen", { required: true });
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
</script>

<style scoped>
.git-history-picker {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  flex-wrap: wrap;
  font-size: 12px;
}

.git-history-picker__select,
.git-history-picker__search {
  display: flex;
  align-items: center;
}

.git-history-picker__search input {
  min-width: 220px;
  max-width: 34vw;
  padding: 5px 8px;
  font-size: 13px;
  line-height: 1.2;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--panel);
  color: var(--text);
}

.git-history-picker__search--commits input {
  min-width: 260px;
}

.git-history-picker__filters {
  display: contents;
}

.git-history-picker__filters--mobile {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  flex: 1 0 100%;
}

.git-history-picker__toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.git-history-picker__toggle--active {
  color: var(--accent);
}

.git-history-picker__toggle-count {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  font-size: 10px;
  text-align: center;
}

.git-branches--mobile .git-history-picker {
  padding: 4px 6px;
  gap: 6px;
}

.git-branches--mobile .git-history-picker__search {
  flex: 1 1 0;
  min-width: 0;
}

.git-branches--mobile .git-history-picker__search input,
.git-branches--mobile .git-history-picker__search--commits input {
  min-width: 0;
  max-width: none;
  width: 100%;
}

.git-history-picker__spacer {
  flex: 1 1 0;
}

.git-history-picker__sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  flex: 0 0 auto;
}

.git-history-picker .button,
.git-history-picker :deep(.history-range-picker__button),
.git-history-picker__search input {
  height: 28px;
  box-sizing: border-box;
}
</style>
