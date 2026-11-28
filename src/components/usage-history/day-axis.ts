import { computed, onBeforeUnmount, ref, watch, type Ref } from "vue";

export interface DayAxisTick {
  label: string | null;
  pin: "start" | "end" | null;
}

/** Must match the `gap` of the plot and axis flex rows. */
export const DAY_COLUMN_GAP = 2;
// Axis labels use a 10px monospace font, roughly 0.6em per glyph.
const CHAR_WIDTH = 6.2;
const LABEL_SPACING = 16;

/**
 * Labels every day when the columns are wide enough, otherwise every n-th day counted back from
 * the newest, so today always keeps its label. A label near a chart edge is pinned to that edge
 * instead of centred, so it never spills past the chart.
 */
export function dayAxisTicks(labels: string[], width: number): DayAxisTick[] {
  const n = labels.length;
  if (!n) return [];
  const textWidth = Math.max(...labels.map((label) => label.length)) * CHAR_WIDTH;
  const pitch = width > 0 ? (width + DAY_COLUMN_GAP) / n : 0;
  // A pinned label moves up to (textWidth - pitch) / 2 towards its neighbour; leave room for that.
  const span = Math.max(textWidth, 1.5 * textWidth - pitch / 2) + LABEL_SPACING;
  const step = pitch > 0 ? Math.max(1, Math.ceil(span / pitch)) : Math.max(1, Math.ceil((n - 1) / 2));
  return labels.map((label, i) => {
    if ((n - 1 - i) % step !== 0) return { label: null, pin: null };
    if (pitch <= 0) return { label, pin: i === n - 1 && n > 1 ? "end" : i === 0 ? "start" : null };
    const centre = i * pitch + (pitch - DAY_COLUMN_GAP) / 2;
    const pin = centre < textWidth / 2 ? "start" : centre > width - textWidth / 2 ? "end" : null;
    return { label, pin };
  });
}

export function useDayAxis(labels: Ref<string[]>) {
  const axis = ref<HTMLElement | null>(null);
  const width = ref(0);
  let observer: ResizeObserver | undefined;
  watch(
    axis,
    (el) => {
      observer?.disconnect();
      observer = undefined;
      if (!el) return;
      width.value = el.clientWidth;
      if (typeof ResizeObserver === "undefined") return;
      observer = new ResizeObserver((entries) => {
        width.value = Math.floor(entries[0]?.contentRect.width ?? 0);
      });
      observer.observe(el);
    },
    { flush: "post" },
  );
  onBeforeUnmount(() => observer?.disconnect());
  const ticks = computed(() => dayAxisTicks(labels.value, width.value));
  return { axis, ticks };
}
