<template>
  <!-- Informational only (pointer-events off); teleported so that no panel clips it. -->
  <Teleport to="body">
    <div
      :id="id"
      ref="el"
      class="hover-card dashboard-hover-card"
      role="tooltip"
      :style="{ top: `${position.top}px`, left: `${position.left}px` }"
    >
      <p class="title">{{ card.title }}</p>
      <p v-if="card.text" class="text">{{ card.text }}</p>
      <dl v-if="card.facts.length">
        <template v-for="fact in card.facts" :key="fact.label">
          <dt>{{ fact.label }}</dt>
          <dd :class="{ mono: fact.mono }" :data-tone="fact.tone">{{ fact.value }}</dd>
        </template>
      </dl>
      <div v-if="card.list?.items.length" class="list">
        <p class="label">{{ card.list.label }}</p>
        <ul>
          <li v-for="(item, index) in card.list.items" :key="index">{{ item }}</li>
        </ul>
        <p v-if="card.list.more" class="label">+{{ card.list.more }} more</p>
      </div>
      <p v-if="card.hint" class="hint">{{ card.hint }}</p>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref } from "vue";

/** What the hover card of a dashboard row says: only facts the row itself does not show. */
export interface DashboardRowCard {
  title: string;
  text?: string;
  facts: { label: string; value: string; tone?: "danger" | "warning" | "success"; mono?: boolean }[];
  list?: { label: string; items: string[]; more?: number };
  hint?: string;
}

defineProps<{ id: string; card: DashboardRowCard; position: { top: number; left: number } }>();
const el = ref<HTMLElement>();
defineExpose({ el });
</script>

<style scoped>
.dashboard-hover-card {
  max-height: calc(100vh - 16px);
  overflow: hidden;
  overflow-wrap: anywhere;
}
p,
dl,
dd,
ul {
  margin: 0;
}
.title {
  font-size: 13px;
  font-weight: 600;
}
.text {
  display: -webkit-box;
  -webkit-line-clamp: 8;
  -webkit-box-orient: vertical;
  flex: none;
  overflow: hidden;
  white-space: pre-line;
}
dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 3px 12px;
}
dt,
.label,
.hint {
  color: var(--muted);
}
dd {
  white-space: pre-line;
}
dd.mono {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
}
dd[data-tone="danger"] {
  color: var(--danger-fg);
}
dd[data-tone="warning"] {
  color: var(--status-paused);
}
dd[data-tone="success"] {
  color: var(--success-fg);
}
ul {
  padding-left: 16px;
}
.list,
.hint {
  padding-top: 8px;
  border-top: 1px solid rgba(var(--tint), 0.08);
}
</style>
