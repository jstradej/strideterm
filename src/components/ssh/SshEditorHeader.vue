<template>
  <header class="dialog__header" :class="{ 'ssh-editor-header--embedded': embedded }">
    <button
      v-if="embedded"
      type="button"
      class="ssh-editor-header__back"
      :aria-label="backLabel"
      :title="backLabel"
      :disabled="disabled"
      @click="$emit('back')"
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M20 12H4m7-7-7 7 7 7" />
      </svg>
    </button>
    <div>
      <p v-if="!embedded" class="eyebrow">SSH</p>
      <h2>{{ title }}</h2>
    </div>
  </header>
</template>

<script setup lang="ts">
defineProps<{ title: string; embedded: boolean; backLabel: string; disabled: boolean }>();
defineEmits<{ back: [] }>();
</script>

<style scoped>
.ssh-editor-header--embedded {
  justify-content: flex-start;
  gap: 8px;
}
.ssh-editor-header--embedded h2 {
  font-size: 18px;
}
.ssh-editor-header__back {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.ssh-editor-header__back:hover:not(:disabled) {
  background: rgba(var(--tint), 0.08);
  color: var(--text);
}
.ssh-editor-header__back:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
