<template>
  <span
    ref="root"
    class="usage-tip"
    :aria-describedby="visible ? tipId : undefined"
    @mouseenter="scheduleOpen"
    @mouseleave="scheduleClose"
    @focusin="open"
    @focusout="scheduleClose"
  >
    <slot />
    <Teleport to="body">
      <div
        v-if="visible"
        :id="tipId"
        ref="tip"
        class="usage-tip__content"
        :class="{ 'usage-tip__content--placed': placed }"
        role="tooltip"
        :style="style"
        @mouseenter="cancelClose"
        @mouseleave="scheduleClose"
      >
        <template v-if="legend">
          <strong class="usage-tip__title">How to read the bars</strong>
          <ul class="usage-tip__list">
            <li><i class="usage-tip__swatch usage-tip__swatch--used" /><span>Solid: used so far.</span></li>
            <li>
              <i class="usage-tip__swatch usage-tip__swatch--projected" />
              <span>Faint: extra use projected until the reset if you keep this pace.</span>
            </li>
            <li>
              <i class="usage-tip__swatch usage-tip__swatch--pace" />
              <span>Tick: where an even pace would be right now.</span>
            </li>
            <li v-for="item in dots" :key="item.label">
              <i class="usage-tip__swatch usage-tip__swatch--dot" :style="{ '--c': toneColor(item.tone) }" />
              <span
                ><b>{{ item.label }}</b> — {{ item.text }}</span
              >
            </li>
          </ul>
          <p class="usage-tip__foot">Hover a provider for its numbers. Click to open details.</p>
        </template>
        <template v-else-if="help">
          <strong class="usage-tip__title">{{ help.title }}</strong>
          <p v-for="line in help.lines" :key="line" class="usage-tip__note">{{ line }}</p>
          <ul v-if="help.items?.length" class="usage-tip__list usage-tip__marks">
            <li v-for="item in help.items" :key="item.text">
              <i class="usage-tip__swatch" :class="`usage-tip__swatch--${item.mark}`">{{
                item.mark === "credit" ? "↻" : ""
              }}</i>
              <span>{{ item.text }}</span>
            </li>
          </ul>
        </template>
        <template v-else-if="info">
          <strong class="usage-tip__title">{{ info.title }}</strong>
          <p v-if="info.note" class="usage-tip__note">{{ info.note }}</p>
          <ul v-if="info.used !== undefined" class="usage-tip__list">
            <li>
              <i class="usage-tip__swatch usage-tip__swatch--used" />
              <span
                >Used so far <b>{{ formatQuotaPercent(info.used) }}</b></span
              >
            </li>
            <li v-if="info.projectedEnd !== undefined && info.projectedEnd > info.used">
              <i class="usage-tip__swatch usage-tip__swatch--projected" />
              <span
                >At this pace about <b>{{ formatQuotaPercent(info.projectedEnd) }}</b> by the reset</span
              >
            </li>
            <li v-if="info.pace !== undefined">
              <i class="usage-tip__swatch usage-tip__swatch--pace" />
              <span
                >Even pace now <b>{{ formatQuotaPercent(info.pace) }}</b></span
              >
            </li>
            <li v-if="info.statusLabel">
              <i class="usage-tip__swatch usage-tip__swatch--dot" />
              <span
                ><b>{{ info.statusLabel }}</b
                ><template v-if="info.state"> — {{ PACE_MEANING[info.state] }}</template></span
              >
            </li>
          </ul>
          <p v-if="info.resetsAt !== undefined" class="usage-tip__row">
            Resets <b>{{ formatMoment(info.resetsAt, now) }}</b> (in {{ countdown(info.resetsAt, now) }})
          </p>
          <div v-if="info.credits?.available" class="usage-tip__row">
            <span :class="{ 'usage-tip__attention': soon }">
              {{ resetCreditHeadline(info.credits.available)
              }}<template v-if="soon"> · {{ soon.count }} expires in {{ countdown(soon.at, now) }}</template>
            </span>
            <ul v-if="expiries.length" class="usage-tip__expiries">
              <li v-for="at in expiries" :key="at">
                Expires {{ formatMoment(at, now) }} · in {{ countdown(at, now) }}
              </li>
            </ul>
          </div>
          <p v-if="foot" class="usage-tip__foot">{{ foot }}</p>
        </template>
      </div>
    </Teleport>
  </span>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import {
  PACE_MEANING,
  countdown,
  formatMoment,
  resetCreditHeadline,
  soonestCreditExpiry,
  toneColor,
  type UsageHelp,
  type UsageTone,
  type UsageTooltipInfo,
} from "../../../lib/usage-advice.js";
import { formatQuotaPercent } from "../../../lib/usage-pace.js";

const MAX_EXPIRIES = 8;
// A pointer only passing over the panel must not cover it; keyboard focus still opens at once.
const HOVER_OPEN_DELAY_MS = 500;
const tipId = `usage-tip-${Math.random().toString(36).slice(2)}`;
const props = withDefaults(
  defineProps<{
    info?: UsageTooltipInfo;
    help?: UsageHelp;
    legend?: boolean;
    now?: number;
    forceOpen?: boolean;
    foot?: string;
  }>(),
  { now: () => Date.now(), foot: "Click for full usage details." },
);

const dots: Array<{ tone: UsageTone; label: string; text: string }> = [
  { tone: "good", label: "Green", text: "on pace or room to use more." },
  { tone: "warning", label: "Yellow", text: "slow down, the quota would run out early." },
  { tone: "danger", label: "Red", text: "the limit is reached." },
  { tone: "neutral", label: "Grey", text: "no forecast yet." },
];

const root = ref<HTMLElement | null>(null);
const tip = ref<HTMLElement | null>(null);
const visible = ref(false);
const placed = ref(false);
const coords = ref({ top: 0, left: 0 });
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let openTimer: ReturnType<typeof setTimeout> | undefined;

const style = computed(() => ({
  top: `${coords.value.top}px`,
  left: `${coords.value.left}px`,
  "--c": props.legend ? "var(--accent)" : toneColor(props.info?.tone ?? props.help?.tone ?? "neutral"),
}));
const soon = computed(() => soonestCreditExpiry(props.info?.credits, props.now));
const expiries = computed(() =>
  (props.info?.credits?.expiresAt ?? [])
    .filter((at) => at > props.now)
    .sort((a, b) => a - b)
    .slice(0, MAX_EXPIRIES),
);

function place(): void {
  const anchor = root.value?.getBoundingClientRect();
  const box = tip.value?.getBoundingClientRect();
  if (!anchor || !box) return;
  const above = anchor.top - box.height - 8;
  coords.value = {
    top: above >= 8 ? above : Math.min(anchor.bottom + 8, Math.max(8, window.innerHeight - box.height - 8)),
    left: Math.min(
      Math.max(8, anchor.left + anchor.width / 2 - box.width / 2),
      Math.max(8, window.innerWidth - box.width - 8),
    ),
  };
  placed.value = true;
}

function scheduleOpen(): void {
  cancelClose();
  if (visible.value || openTimer) return;
  openTimer = setTimeout(() => {
    openTimer = undefined;
    open();
  }, HOVER_OPEN_DELAY_MS);
}

function cancelOpen(): void {
  if (openTimer) clearTimeout(openTimer);
  openTimer = undefined;
}

function open(): void {
  cancelOpen();
  cancelClose();
  if (visible.value || (!props.info && !props.help && !props.legend)) return;
  if (window.matchMedia?.("(pointer: coarse)").matches) return;
  cancelClose();
  visible.value = true;
  placed.value = false;
  void nextTick(place);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", place);
}

function close(): void {
  visible.value = false;
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("resize", place);
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape" && visible.value) {
    event.stopImmediatePropagation();
    close();
  }
}

function cancelClose(): void {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = undefined;
}

function scheduleClose(): void {
  cancelOpen();
  cancelClose();
  closeTimer = setTimeout(() => {
    if (!props.forceOpen) close();
  }, 120);
}

watch(
  () => props.forceOpen,
  (force) => {
    if (force) open();
    else close();
  },
);
watch(
  () => [props.info, props.help, props.now],
  () => {
    if (visible.value) void nextTick(place);
  },
);
onBeforeUnmount(() => {
  cancelOpen();
  cancelClose();
  close();
});
</script>

<style scoped>
.usage-tip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 3px;
}
.usage-tip__content {
  position: fixed;
  z-index: 11000;
  width: min(300px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  visibility: hidden;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel-elevated);
  color: var(--text);
  box-shadow: 0 8px 24px #0008;
  font-size: 11px;
  font-weight: 400;
  line-height: 1.45;
}
.usage-tip__content--placed {
  visibility: visible;
}
.usage-tip__title {
  display: block;
  margin-bottom: 5px;
  font-size: 12px;
}
.usage-tip__list,
.usage-tip__expiries {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.usage-tip__list li {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  align-items: baseline;
  column-gap: 8px;
}
.usage-tip__swatch {
  position: relative;
  top: 1px;
  flex: none;
  width: 18px;
  height: 6px;
  border-radius: 3px;
  background: rgba(var(--tint), 0.09);
}
.usage-tip__swatch--used {
  background: var(--c, var(--accent));
}
.usage-tip__swatch--projected {
  background: color-mix(in srgb, var(--c, var(--accent)) 35%, transparent);
}
.usage-tip__swatch--pace {
  justify-self: center;
  width: 2px;
  height: 11px;
  border-radius: 1px;
  background: var(--text);
}
.usage-tip__marks .usage-tip__swatch--used,
.usage-tip__marks .usage-tip__swatch--projected {
  height: 0;
  border-top: 2px solid var(--c, var(--accent));
  background: none;
}
.usage-tip__marks .usage-tip__swatch--projected {
  border-top-style: dashed;
}
.usage-tip__swatch--even {
  height: 0;
  border-top: 2px dashed var(--muted);
  background: none;
}
.usage-tip__swatch--limit {
  justify-self: center;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--danger);
}
.usage-tip__swatch--credit {
  justify-self: center;
  width: auto;
  height: auto;
  background: none;
  color: var(--status-paused);
  font-size: 12px;
  font-style: normal;
  line-height: 1;
}
.usage-tip__swatch--dot {
  justify-self: center;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--c);
}
.usage-tip__row,
.usage-tip__note,
.usage-tip__foot {
  margin: 7px 0 0;
}
.usage-tip__expiries {
  margin-top: 3px;
  color: var(--muted);
  font-size: 10.5px;
}
.usage-tip__attention {
  color: var(--status-paused);
  font-weight: 600;
}
.usage-tip__foot {
  color: var(--muted);
  font-size: 10.5px;
}
</style>
