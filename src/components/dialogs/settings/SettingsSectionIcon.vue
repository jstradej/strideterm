<template>
  <svg
    v-if="section === 'general'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 5h12M4 10h12M4 15h12" />
    <circle cx="7" cy="5" r="1.5" />
    <circle cx="13" cy="10" r="1.5" />
    <circle cx="9" cy="15" r="1.5" />
  </svg>
  <svg
    v-else-if="section === 'terminal'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="2" y="3" width="16" height="14" rx="2" />
    <path d="m5 7 3 3-3 3m5 0h4" />
  </svg>
  <svg
    v-else-if="section === 'isolation'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M10 2 17 5v4c0 4-2.5 7-7 9-4.5-2-7-5-7-9V5Z" />
    <path d="m7 10 2 2 4-4" />
  </svg>
  <svg
    v-else-if="section === 'automations'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <circle cx="10" cy="10" r="7.5" />
    <path d="M10 5.5V10l3 2" />
  </svg>
  <svg
    v-else-if="section === 'agents'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="3.5" y="6" width="13" height="10" rx="3" />
    <path d="M10 3v3M1.5 10v3m17-3v3M7 10v1m6-1v1" />
  </svg>
  <svg
    v-else-if="section === 'notifications'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M15.5 8a5.5 5.5 0 0 0-11 0c0 6-2 6.5-2 8h15c0-1.5-2-2-2-8Z" />
    <path d="M8 18h4" />
  </svg>
  <svg
    v-else-if="section === 'diagnostics'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M3 16.5h14M5 14V9m5 5V4m5 10v-3" />
    <circle cx="5" cy="7" r="1" />
    <circle cx="10" cy="2.5" r="1" />
    <circle cx="15" cy="9" r="1" />
  </svg>
  <svg
    v-else-if="section === 'templates'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="3" y="3" width="8" height="10" rx="1.5" />
    <path d="M7 16h8a2 2 0 0 0 2-2V6" />
  </svg>
  <svg
    v-else-if="section === 'git'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <circle cx="5" cy="4" r="2" />
    <circle cx="5" cy="16" r="2" />
    <circle cx="15" cy="6" r="2" />
    <path d="M5 6v8a4 4 0 0 0 4-4V6a4 4 0 0 1 4-4" />
  </svg>
  <svg
    v-else-if="section === 'jira'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="m10 2.5 7 7.5-7 7.5L3 10l7-7.5Z" />
    <path d="M7.5 8.5h5m-4 3h4" />
  </svg>
  <!-- Lucide "square-terminal" (ISC), on its 24 grid like the key below. -->
  <svg
    v-else-if="section === 'ssh'"
    class="settings-tab-btn__icon"
    style="stroke-width: 1.9"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path d="m7 11 2-2-2-2" />
    <path d="M11 13h4" />
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
  </svg>
  <!-- Lucide "key-round" (ISC). Drawn on a 24 grid: the stroke is scaled to match the 20-grid icons beside it. -->
  <svg
    v-else-if="section === 'credentials'"
    class="settings-tab-btn__icon"
    style="stroke-width: 1.9"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"
    />
    <circle cx="16.5" cy="7.5" r=".5" style="fill: currentColor" />
  </svg>
  <svg v-else-if="section === 'github'" class="settings-tab-btn__icon" viewBox="0 0 20 20" aria-hidden="true">
    <path
      d="M7 18v-2c-3 1-3-1-4-2m10 4v-3c0-1-.3-1.6-1-2 3-.4 5-1.8 5-5a5 5 0 0 0-1.4-3.5L15.5 2 12 3.3a10 10 0 0 0-4 0L4.5 2l-.1 2.5A5 5 0 0 0 3 8c0 3.2 2 4.6 5 5-.7.4-1 1-1 2v1"
    />
  </svg>
  <svg v-else-if="section === 'gitlab'" class="settings-tab-btn__icon" viewBox="0 0 20 20" aria-hidden="true">
    <path d="m2 11 2.5-9 2 6h7l2-6 2.5 9-8 7zM2 11l4.5-3L10 18l3.5-10 4.5 3" />
  </svg>
  <svg v-else-if="section === 'gitea'" class="settings-tab-btn__icon" viewBox="0 0 20 20" aria-hidden="true">
    <path d="M5 5h13l-2 10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 5Zm0 1H4a2.5 2.5 0 0 0 0 5h2M10 5v4l3 2" />
    <circle cx="10" cy="12" r="1" />
    <path d="M10 9v2" />
  </svg>
  <svg v-else-if="section === 'azure-devops'" class="settings-tab-btn__icon" viewBox="0 0 20 20" aria-hidden="true">
    <path d="m2 7 9-5v3l7 2v9l-7 2-5-4h7V7L6 9v5l-4-2z" />
  </svg>
  <svg
    v-else-if="section === 'telegram'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="m2.5 9 15-6-4.8 14-3.1-5.2L2.5 9Z" />
    <path d="m9.6 11.8 5-5" />
  </svg>
  <svg
    v-else-if="section === 'remote-access'"
    class="settings-tab-btn__icon"
    viewBox="0 0 20 20"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 11a6 6 0 0 1 12 0v4H4v-4Z" />
    <path d="M7 15v2m6-2v2" />
  </svg>
  <svg v-else class="settings-tab-btn__icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
    <circle cx="10" cy="10" r="7.5" />
    <path d="M10 9v5m0-8h.01" />
  </svg>
</template>

<script setup lang="ts">
defineProps<{ section: string }>();
</script>

<style scoped>
.settings-tab-btn__icon {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
