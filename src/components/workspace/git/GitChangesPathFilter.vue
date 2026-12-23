<template>
  <input
    v-model="query"
    class="git-changes__path-filter"
    type="search"
    aria-label="Filter changed files"
    placeholder="Filter files by name or path"
    title="Filter the list by name or path (Ctrl+F / Cmd+F). Commit and stash still include checked files hidden by the filter."
    autocomplete="off"
    spellcheck="false"
    @keydown.esc.stop.prevent="query = ''"
  />
</template>

<script setup lang="ts">
const query = defineModel<string>({ required: true });
</script>

<style scoped>
.git-changes__path-filter {
  flex: none;
  min-width: 0;
  padding: 5px 8px;
  height: 28px;
}

@media (any-pointer: coarse) {
  .git-changes__path-filter {
    font-size: 16px;
    height: 34px;
  }
}
</style>
