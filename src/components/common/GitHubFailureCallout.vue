<template>
  <div
    v-if="message"
    class="github-callout"
    :class="{ 'github-callout--inset': inset, 'github-callout--limit': view.rateLimited }"
    :role="view.rateLimited ? 'status' : 'alert'"
    :title="view.detail"
    data-testid="github-failure-callout"
  >
    <span class="github-callout__icon" aria-hidden="true"></span>
    <div class="github-callout__body">
      <p class="github-callout__text">{{ text }}</p>
      <details v-if="view.detail" class="disclosure github-callout__details">
        <summary>Details</summary>
        <p class="github-callout__detail">{{ view.detail }}</p>
      </details>
    </div>
    <div v-if="$slots.actions" class="github-callout__actions"><slot name="actions" /></div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { describeGitHubFailure, parseGitHubFailure } from "../../lib/github-failure.js";

/**
 * One calm warning for a failed GitHub request, in the app's warning colours. A rate limit says when
 * to try again, in local time (with `autoRetry`, a countdown that keeps running); the status and the exact reset
 * time are in "Details" and the tooltip.
 */
const props = withDefaults(
  defineProps<{
    /** The failure text as the backend or a rejected request produced it. */
    message: string;
    /** What the user calls the connection, for a rate limit. */
    subject?: string;
    /** A leading sentence, e.g. "Pull requests could not be refreshed." Not used for a rate limit. */
    lead?: string;
    /** A closing sentence, e.g. that an earlier list is still shown. */
    note?: string;
    /** Side inset of the inbox panes (20px). */
    inset?: boolean;
    /** Only for a pane that refreshes by itself: a rate limit then says strIDEterm tries again. */
    autoRetry?: boolean;
  }>(),
  { subject: "", lead: "", note: "", inset: false, autoRetry: false },
);

const now = ref(Date.now());
const view = computed(() =>
  describeGitHubFailure(props.message, { subject: props.subject, now: now.value, autoRetry: props.autoRetry }),
);
const text = computed(() =>
  [props.lead && !view.value.rateLimited ? props.lead : "", view.value.message, props.note].filter(Boolean).join(" "),
);

let timer: ReturnType<typeof setInterval> | undefined;
function stop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
watch(
  () => props.message,
  () => {
    stop();
    now.value = Date.now();
    const failure = parseGitHubFailure(props.message);
    if (!props.autoRetry || !failure.rateLimited || failure.retryAt === null || failure.retryAt <= now.value) return;
    timer = setInterval(() => {
      now.value = Date.now();
      if (failure.retryAt === null || failure.retryAt <= now.value) stop();
    }, 1000);
  },
  { immediate: true },
);
onBeforeUnmount(stop);
</script>

<style scoped>
.github-callout {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--warning, #ffb86c), transparent 50%);
  border-radius: 4px;
  background: color-mix(in srgb, var(--warning, #ffb86c), transparent 91%);
  color: var(--text);
  font-size: 12px;
  line-height: 1.45;
}

.github-callout--inset {
  margin: 10px 20px 0;
}

@media (max-width: 768px), (max-height: 500px) {
  .github-callout--inset {
    margin: 10px 12px 0;
  }
}

.github-callout__icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  border-radius: 50%;
  background: var(--warning, #ffb86c);
  color: #1b1b1b;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.github-callout__icon::before {
  content: "!";
}

.github-callout__body {
  flex: 1 1 auto;
  min-width: 0;
}

.github-callout__text,
.github-callout__detail {
  margin: 0;
  overflow-wrap: anywhere;
}

.github-callout__details {
  margin-top: 2px;
}

.github-callout__details > summary {
  display: inline-flex;
  font-size: 11px;
}

.github-callout__details[open] > summary {
  margin-bottom: 2px;
}

.github-callout__detail {
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.github-callout__actions {
  flex: 0 0 auto;
  display: flex;
  gap: 6px;
}
</style>
