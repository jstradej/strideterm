<template>
  <button
    type="button"
    class="file-actions-button"
    :aria-label="'Actions for ' + name"
    aria-haspopup="true"
    @click.stop="emit('open', $event)"
    @dblclick.stop
    @keydown.stop
  >
    <Ellipsis :size="18" aria-hidden="true" />
  </button>
</template>

<script setup lang="ts">
import { Ellipsis } from "@lucide/vue";
defineProps<{ name: string }>();
const emit = defineEmits<{ open: [event: MouseEvent] }>();
</script>

<style scoped>
.file-actions-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 36px;
  height: 36px;
  margin-left: auto;
  padding: 0;
  color: var(--muted);
  border: 0;
  border-radius: 6px;
  background: transparent;
}

.file-actions-button:active {
  color: var(--text);
  background: var(--border);
}
</style>
