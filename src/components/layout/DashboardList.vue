<template>
  <section class="dashboard-card" :aria-label="heading">
    <h2>
      <slot />{{ heading }}<span class="count">{{ rows.length }}</span>
    </h2>
    <p v-if="!rows.length" class="empty">{{ empty }}</p>
    <button
      v-for="row in expanded ? rows : rows.slice(0, limit)"
      :key="row.id"
      type="button"
      class="item"
      :title="[row.title, row.detail].filter(Boolean).join(' · ')"
      @click="row.open()"
    >
      <span class="copy">
        <strong>{{ row.title }}</strong>
        <span v-if="row.detail" class="detail">{{ row.detail }}</span>
      </span>
      <span v-if="row.age" class="age">{{ row.age }}</span>
      <ChevronRight :size="16" aria-hidden="true" />
    </button>
    <button
      v-if="rows.length > limit"
      class="more"
      type="button"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      {{ expanded ? "Show less" : `Show ${rows.length - limit} more` }}
      <ChevronDown :size="15" aria-hidden="true" />
    </button>
  </section>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { ChevronRight, ChevronDown } from "@lucide/vue";

defineProps<{
  heading: string;
  empty: string;
  rows: { id: string; title: string; detail?: string; age?: string; open: () => void }[];
}>();
const expanded = ref(false);
const limit = 4;
</script>

<style scoped>
.count {
  padding: 2px 7px;
  min-width: 22px;
  text-align: center;
  font-size: 12px;
  font-weight: 650;
  border-radius: 12px;
  background: color-mix(in srgb, var(--tone) 13%, transparent);
  color: var(--tone);
}
.item,
.more {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 46px;
  text-align: left;
  padding: 11px var(--inset);
  border-top: 1px solid var(--border);
}
.copy {
  display: grid;
  min-width: 0;
  gap: 4px;
  flex: 1;
}
.copy strong {
  font-weight: 600;
  overflow: hidden;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.detail {
  color: var(--secondary);
  font-size: 13px;
  line-height: 1.35;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.age,
.item svg {
  flex: none;
  color: var(--secondary);
  font-size: 12px;
}
.more {
  justify-content: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--secondary);
}
.more[aria-expanded="true"] svg {
  transform: rotate(180deg);
}
</style>
