<template>
  <div class="jira-batch-controls">
    <button
      type="button"
      class="button button--ghost button--small"
      :aria-pressed="selecting"
      :disabled="preparing"
      @click="$emit('toggle')"
    >
      {{ selecting ? "Cancel selection" : "Select issues" }}
    </button>
    <template v-if="selecting">
      <button type="button" class="button button--small" :disabled="preparing || count < 2" @click="$emit('configure')">
        {{ preparing ? "Loading issue…" : `Configure batch (${count})` }}
      </button>
      <span>Select issues from one Jira project.</span>
    </template>
  </div>
</template>

<script setup lang="ts">
defineProps<{ selecting: boolean; count: number; preparing: boolean }>();
defineEmits<{ toggle: []; configure: [] }>();
</script>

<style scoped>
.jira-batch-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.jira-batch-controls span {
  color: var(--muted);
  font-size: 12px;
}
</style>
