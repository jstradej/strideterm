<template>
  <section class="dashboard-section" :aria-label="heading" :data-section="section" tabindex="-1">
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
            <button type="button" class="item" :title="row.tooltip" @click="row.open()">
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
                <span v-if="row.detail" class="detail">{{ row.detail }}</span>
                <span v-if="row.chips?.length" class="chips">
                  <span v-for="chip in row.chips" :key="chip.text" class="chip" :data-tone="chip.tone">{{
                    chip.text
                  }}</span>
                </span>
              </span>
              <span v-if="row.age" class="age" :data-stale="row.stale || undefined" :title="row.ageTitle">{{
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
  </section>
</template>

<script setup lang="ts">
import { ChevronRight, ChevronDown } from "@lucide/vue";
import { vHeartbeat } from "../../app/heartbeat-directive.js";
import { dashboardView } from "../../app/dashboard-view-state.js";
import type { WorkspaceStatusCue } from "../../app/workspace-status.js";

export interface DashboardRow {
  id: string;
  title: string;
  detail?: string;
  tooltip?: string;
  /** `null` keeps the dot's place empty, so titles stay aligned; leave unset for lists without dots. */
  cue?: WorkspaceStatusCue | null;
  chips?: { text: string; tone?: "danger" | "warning" }[];
  age?: string;
  ageTitle?: string;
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
  }>(),
  { limit: 4, count: undefined },
);

const stateKey = (group: DashboardGroup) => `${props.section}:${group.key}`;
const expanded = (group: DashboardGroup) => dashboardView.expanded[stateKey(group)] === true;
const visible = (group: DashboardGroup) => (expanded(group) ? group.rows : group.rows.slice(0, props.limit));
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
  border-bottom: 1px solid var(--border);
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
</style>
