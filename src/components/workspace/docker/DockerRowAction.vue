<template>
  <button type="button" :class="['dr-icon-btn', danger && 'dr-icon-btn--danger']" :title="label" :aria-label="label">
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      aria-hidden="true"
    >
      <template v-if="icon === 'open'">
        <path d="M9.5 2.5h4v4M13.5 2.5 8 8M6.5 3.5h-3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />
      </template>
      <template v-else-if="icon === 'pull'">
        <path d="M8 2.5v8M4.5 7.5 8 11l3.5-3.5M3 13.5h10" />
      </template>
      <template v-else>
        <path d="M4 4l8 8M12 4l-8 8" />
      </template>
    </svg>
  </button>
</template>

<script setup lang="ts">
/** Square icon button for a docker table's row-actions cell. The caller passes the accessible name/tooltip as `label`. */
defineProps<{ icon: "open" | "pull" | "remove"; label: string; danger?: boolean }>();
</script>

<style>
.dr-icon-btn {
  width: 24px;
  height: 24px;
  display: inline-grid;
  place-items: center;
  padding: 0;
  vertical-align: middle;
  border: 1px solid rgba(var(--tint), 0.1);
  border-radius: 4px;
  background: rgba(var(--tint), 0.04);
  color: var(--text);
  cursor: pointer;
  transition:
    background 0.12s,
    border-color 0.12s,
    color 0.12s;
}
.dr-icon-btn:hover:not(:disabled) {
  background: rgba(var(--tint), 0.12);
  border-color: rgba(var(--tint), 0.2);
}
.dr-icon-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.dr-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dr-icon-btn--danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 35%, transparent);
}
.dr-icon-btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 16%, transparent);
  border-color: color-mix(in srgb, var(--danger) 55%, transparent);
}
</style>
