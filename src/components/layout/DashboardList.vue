<template>
  <section
    :class="['dashboard-section', `dashboard-section--${layout}`]"
    :aria-label="heading"
    :data-section="section"
    tabindex="-1"
  >
    <h2>
      <slot />{{ heading }}<span v-if="count !== undefined" class="count" :data-empty="!count">{{ count }}</span>
    </h2>
    <slot name="note" />
    <p v-if="empty && !groups.some((group) => group.rows.length)" class="empty">{{ empty }}</p>
    <template v-for="group in groups" :key="group.key">
      <template v-if="group.rows.length">
        <h3 v-if="group.title">{{ group.title }}</h3>
        <ul>
          <li v-for="row in visible(group)" :key="row.id">
            <button
              type="button"
              class="item"
              :aria-describedby="cardOpen && cardKey === keyOf(group, row) ? cardId : undefined"
              @click="activate(row)"
              @pointerenter="row.card && startCard($event, keyOf(group, row))"
              @pointerleave="closeCard"
              @focus="row.card && focusCard($event, keyOf(group, row))"
              @blur="closeCard"
            >
              <span v-if="row.cue !== undefined" class="dot-slot">
                <span
                  v-if="row.cue"
                  v-heartbeat="row.cue.heartbeat"
                  :class="['workspace-card__status-dot', `workspace-card__status-dot--${row.cue.state}`]"
                  role="img"
                  :aria-label="row.cue.label"
                ></span>
              </span>
              <span class="copy">
                <strong>{{ row.title }}</strong>
                <span v-if="row.detail || row.chips?.length" class="sub">
                  <span v-if="row.detail" class="detail">{{ row.detail }}</span>
                  <span v-if="row.chips?.length" class="chips">
                    <span v-for="chip in row.chips" :key="chip.text" class="chip" :data-tone="chip.tone">{{
                      chip.text
                    }}</span>
                  </span>
                </span>
              </span>
              <!-- A table keeps the age column even when empty, so the other columns stay lined up. -->
              <span v-if="row.age || layout === 'table'" class="age" :data-stale="row.stale || undefined">{{
                row.age
              }}</span>
              <ChevronRight :size="16" aria-hidden="true" />
            </button>
          </li>
        </ul>
        <button
          v-if="group.rows.length > limit"
          class="more"
          type="button"
          :aria-expanded="expanded(group)"
          @click="dashboardView.expanded[stateKey(group)] = !expanded(group)"
        >
          {{ expanded(group) ? "Show less" : `Show ${group.rows.length - limit} more` }}
          <ChevronDown :size="15" aria-hidden="true" />
        </button>
      </template>
    </template>
    <DashboardHoverCard v-if="cardOpen && card" :id="cardId" ref="cardView" :card="card" :position="cardPosition" />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { ChevronRight, ChevronDown } from "@lucide/vue";
import { useHoverCard } from "../../composables/useHoverCard.js";
import DashboardHoverCard, { type DashboardRowCard } from "./DashboardHoverCard.vue";
import { vHeartbeat } from "../../app/heartbeat-directive.js";
import { dashboardView } from "../../app/dashboard-view-state.js";
import type { WorkspaceStatusCue } from "../../app/workspace-status.js";

export interface DashboardRow {
  id: string;
  title: string;
  detail?: string;
  /** Built only while the row's hover card is open. */
  card?: () => DashboardRowCard;
  /** `null` keeps the dot's place empty, so titles stay aligned; leave unset for lists without dots. */
  cue?: WorkspaceStatusCue | null;
  chips?: { text: string; tone?: "danger" | "warning" }[];
  age?: string;
  stale?: boolean;
  open: () => void;
}

export interface DashboardGroup {
  key: string;
  title?: string;
  rows: DashboardRow[];
}

const props = withDefaults(
  defineProps<{
    section: string;
    heading: string;
    empty: string;
    groups: DashboardGroup[];
    count?: number | string;
    limit?: number;
    /** "cells" puts rows side by side, "table" lines their parts up in columns; both only when there is room. */
    layout?: "list" | "cells" | "table";
  }>(),
  { limit: 4, count: undefined, layout: "list" },
);

const stateKey = (group: DashboardGroup) => `${props.section}:${group.key}`;
const expanded = (group: DashboardGroup) => dashboardView.expanded[stateKey(group)] === true;
const visible = (group: DashboardGroup) => (expanded(group) ? group.rows : group.rows.slice(0, props.limit));

// One card for the whole list, for whichever visible row is pointed at or focused.
const keyOf = (group: DashboardGroup, row: DashboardRow) => `${group.key}:${row.id}`;
const cardId = computed(() => `dashboard-card-${props.section}`);
const cardView = ref<InstanceType<typeof DashboardHoverCard>>();
const {
  open: cardOpen,
  key: cardKey,
  position: cardPosition,
  start: startCard,
  focus: focusCard,
  close: closeCard,
  place: placeCard,
} = useHoverCard(
  computed(() => cardView.value?.el),
  { escape: true },
);
const card = computed(() => {
  if (!cardOpen.value) return undefined;
  for (const group of props.groups) {
    const row = visible(group).find((item) => keyOf(group, item) === cardKey.value);
    if (row) return row.card?.();
  }
  return undefined;
});
watch(card, (value) => {
  if (!cardOpen.value) return;
  // The row is gone, or its card changed size.
  if (!value) closeCard();
  else void nextTick(placeCard);
});
function activate(row: DashboardRow): void {
  closeCard();
  row.open();
}
</script>

<style scoped>
.count {
  margin-left: 2px;
  font-size: 13px;
  font-weight: 650;
  color: var(--tone, var(--accent));
}
.count[data-empty="true"] {
  color: var(--muted);
}
h3 {
  margin: 0;
  padding: 10px 0 2px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted);
}
ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.item,
.more {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 46px;
  padding: 9px 4px;
  text-align: left;
}
/* Lines sit between things only, so the panel's own border is never doubled. */
li + li > .item,
.more,
ul + h3,
.more + h3 {
  border-top: 1px solid var(--border);
}
.dot-slot {
  flex: none;
  width: 14px;
  height: 14px;
}
.dot-slot .workspace-card__status-dot {
  position: static;
  width: 14px;
  height: 14px;
  border: 0;
  font-size: 8px;
}
.copy {
  display: grid;
  min-width: 0;
  gap: 3px;
  flex: 1;
}
.copy strong,
.detail {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.copy strong {
  font-weight: 600;
}
.detail {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.35;
}
.sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 8px;
  min-width: 0;
}
.detail,
.chips {
  min-width: 0;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.chip {
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.chip[data-tone="danger"] {
  color: var(--danger-fg);
  border-color: color-mix(in srgb, var(--danger-fg) 45%, transparent);
}
.chip[data-tone="warning"] {
  color: var(--status-paused);
  border-color: color-mix(in srgb, var(--status-paused) 45%, transparent);
}
.age,
.item > svg {
  flex: none;
  color: var(--muted);
  font-size: 12px;
}
.age[data-stale] {
  color: var(--status-paused);
  font-weight: 650;
}
.more {
  justify-content: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--muted);
}
.more[aria-expanded="true"] svg {
  transform: rotate(180deg);
}
.dashboard-section--cells ul {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding-block: 10px;
}
.dashboard-section--cells li > .item {
  height: 100%;
  padding-inline: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.dashboard-section--cells .dot-slot:empty {
  display: none;
}
@container dashboard (min-width: 520px) {
  .dashboard-section--cells ul {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container dashboard (min-width: 700px) {
  .dashboard-section--table .item {
    padding-block: 6px;
  }
  .dashboard-section--table .copy {
    grid-template-columns: minmax(0, 4fr) minmax(0, 3fr) minmax(0, 4fr);
    align-items: center;
    column-gap: 12px;
  }
  .dashboard-section--table .sub {
    display: contents;
  }
  .dashboard-section--table .detail {
    grid-column: 2;
  }
  .dashboard-section--table .chips {
    grid-column: 3;
  }
  .dashboard-section--table .age {
    width: 6em;
    text-align: right;
  }
}
@container dashboard (min-width: 900px) {
  .dashboard-section--cells ul {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
</style>
