<template>
  <div class="git-branches__toolbar">
    <div class="git-branches__search">
      <input
        v-model="search"
        type="search"
        class="git-branches__search-input"
        placeholder="Filter branches / commits…"
        aria-label="Filter branches and commits"
      />
      <span v-if="search" class="git-branches__search-clear" role="button" tabindex="0" @click="search = ''">×</span>
    </div>
    <!-- Tree section chips (Local / Remote / Tags). Replace the older
           Remotes checkbox — chips read cleaner and let us add Tags in the
           same control row now that the Tags tab is gone. -->
    <div v-if="!isMobile" class="git-branches__chips" role="group" aria-label="Tree sections">
      <button
        type="button"
        :class="['git-branches__chip', showLocal && 'git-branches__chip--on']"
        title="Show local branches in the tree."
        @click="showLocal = !showLocal"
      >
        Local
      </button>
      <button
        type="button"
        :class="['git-branches__chip', showRemotes && 'git-branches__chip--on']"
        title="Show remote-tracking branches in the tree (and walk them when loading the graph)."
        @click="showRemotes = !showRemotes"
      >
        Remote
      </button>
      <button
        type="button"
        :class="['git-branches__chip', showTags && 'git-branches__chip--on']"
        title="Show tags as a section in the tree."
        @click="showTags = !showTags"
      >
        Tags
      </button>
    </div>
    <label v-if="!isMobile" class="git-branches__filter" title="Show only branches whose tip is reachable from HEAD.">
      <input v-model="showMerged" type="checkbox" />
      Merged only
    </label>
    <CustomSelect
      v-if="!isMobile"
      v-model="branchDateFilter"
      :options="branchDateSelectOptions"
      class="git-branches__cselect git-branches__cselect--date"
    />
    <input
      v-if="!isMobile && branchDateFilter === 'custom'"
      v-model="branchCustomSince"
      type="date"
      class="git-branches__filter-date"
      title="Show only branches updated on or after this date."
    />
    <button
      v-if="jiraBranchSuggestion && !newBranchName"
      type="button"
      class="button button--ghost button--small"
      @click="newBranchName = jiraBranchSuggestion"
    >
      Use {{ jiraBranchSuggestion }}
    </button>
    <CustomSelect
      v-if="!isMobile"
      v-model="branchSort"
      :options="branchSortSelectOptions"
      class="git-branches__cselect git-branches__cselect--sort"
    />
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";

defineProps<{
  isMobile: boolean;
  jiraBranchSuggestion: string;
}>();
const search = defineModel<string>("search", { required: true });
const showLocal = defineModel<boolean>("showLocal", { required: true });
const showRemotes = defineModel<boolean>("showRemotes", { required: true });
const showTags = defineModel<boolean>("showTags", { required: true });
const showMerged = defineModel<boolean>("showMerged", { required: true });
const branchDateFilter = defineModel<"all" | "day" | "week" | "month" | "custom">("branchDateFilter", {
  required: true,
});
const branchCustomSince = defineModel<string>("branchCustomSince", { required: true });
const branchSort = defineModel<"name" | "newest" | "oldest">("branchSort", { required: true });
const newBranchName = defineModel<string>("newBranchName", { required: true });

const branchDateSelectOptions = [
  { value: "all", label: "Updated: Any time" },
  { value: "day", label: "Last day" },
  { value: "week", label: "Last week" },
  { value: "month", label: "Last month" },
  { value: "custom", label: "Since…" },
];

const branchSortSelectOptions = [
  { value: "name", label: "Sort: Name" },
  { value: "newest", label: "Sort: Newest" },
  { value: "oldest", label: "Sort: Oldest" },
];
</script>

<style scoped>
.git-branches__toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  flex: 0 0 auto;
}

.git-branches--mobile .git-branches__toolbar {
  padding: 4px 6px;
  gap: 6px;
}

.git-branches__search {
  position: relative;
  flex: 1 1 180px;
  max-width: 360px;
  min-width: 140px;
}

.git-branches--mobile .git-branches__search {
  max-width: none;
}

.git-branches__search-input {
  width: 100%;
  padding: 4px 26px 4px 8px;
  font-size: 12px;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 3px;
  outline: none;
}

.git-branches__search-input:focus {
  border-color: var(--accent);
}

.git-branches__search-clear {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
}

.git-branches__search-clear:hover {
  color: var(--text);
}

.git-branches__filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  flex: 0 0 auto;
}

.git-branches__chips {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.git-branches__chip {
  font-size: 11px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--muted);
  border-radius: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color 0.12s ease,
    color 0.12s ease,
    border-color 0.12s ease;
}

.git-branches__chip:hover {
  background: rgba(var(--tint), 0.06);
  color: var(--text);
}

.git-branches__chip--on {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
}

.git-branches__chip--on:hover {
  background: color-mix(in srgb, var(--accent) 25%, transparent);
}

.git-branches__filter input {
  margin: 0;
}

.git-branches__filter-date {
  font-size: 12px;
  height: 24px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: rgba(0, 0, 0, 0.25);
  color: var(--text);
  width: 130px;
  font-variant-numeric: tabular-nums;
}

/* Tighten CustomSelect button when used as a filter chip — the component
   defaults to width:100% which would let it grab the whole flex row. */
.git-branches__cselect {
  flex: 0 0 auto;
  width: auto;
}

.git-branches__cselect :deep(.custom-select__button) {
  padding: 3px 8px;
  font-size: 12px;
  background: rgba(0, 0, 0, 0.25);
  height: 24px;
  line-height: 1;
}

.git-branches__cselect--date :deep(.custom-select__button) {
  min-width: 110px;
}

.git-branches__cselect--sort :deep(.custom-select__button) {
  min-width: 110px;
}
</style>
