import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { clampGitPaneSizes, getGitPaneSizes } from "./git-pane-sizing.js";

export function useGitPaneLayout(props: {
  readonly workspaceId: string;
  readonly activeRootPath: string;
  readonly profileId: string;
  readonly compactHistory: boolean;
}) {
  const gitPanesRoot = ref<HTMLElement | null>(null);
  const paneSizes = ref<number[]>([24, 44, 32]);
  const paneMinSizes = ref<number[]>([18, 28, 20]);
  const paneWidth = ref(0);
  const treeIntrinsicWidth = ref(280);
  const treeIntrinsicWidths = new Map<string, number>();
  const manualPaneSizes = new Map<string, number[]>();
  let paneResizeObserver: ResizeObserver | null = null;
  let currentPaneKey = "";
  const paneMode = computed(() => (props.compactHistory ? "history" : "branches"));
  const paneStateKey = computed(
    () =>
      `${encodeURIComponent(props.profileId || "default")}:${encodeURIComponent(props.workspaceId)}:${encodeURIComponent(props.activeRootPath || "")}:${paneMode.value}`,
  );
  function applyDefaultPaneSizes() {
    if (!paneWidth.value) {
      paneSizes.value = paneMode.value === "branches" ? [24, 44, 32] : [55, 45];
      paneMinSizes.value = paneMode.value === "branches" ? [18, 28, 20] : [30, 20];
      return;
    }
    const layout = getGitPaneSizes(paneWidth.value, paneMode.value, treeIntrinsicWidth.value);
    paneSizes.value = layout.sizes;
    paneMinSizes.value = layout.minSizes;
  }
  function updatePaneConstraints(width: number) {
    paneWidth.value = width;
    if (!width) return;
    const layout = getGitPaneSizes(width, paneMode.value, treeIntrinsicWidth.value);
    paneMinSizes.value = layout.minSizes;
    if (!manualPaneSizes.has(paneStateKey.value)) {
      paneSizes.value = layout.sizes;
      return;
    }
    const current = manualPaneSizes.get(paneStateKey.value) || paneSizes.value;
    const clamped = clampGitPaneSizes(current, layout.minSizes);
    paneSizes.value = clamped;
    manualPaneSizes.set(paneStateKey.value, clamped);
  }
  function onGitPaneResize(event: {
    panes?: Array<{ size: number }>;
    index?: number;
    prevPane?: { size: number };
    nextPane?: { size: number };
  }) {
    const sizes = event.panes?.map((pane) => pane.size);
    if (!sizes?.length) return;
    const clamped = clampGitPaneSizes(sizes, paneMinSizes.value);
    // Splitpanes can leave a gap at its combined minimum. Its event exposes the
    // active pane records; keep those in sync even when the corrected prop is
    // unchanged and Vue therefore would not notify the pane's prop watcher.
    if (event.index !== undefined && event.prevPane && event.nextPane) {
      event.prevPane.size = clamped[event.index] ?? event.prevPane.size;
      event.nextPane.size = clamped[event.index + 1] ?? event.nextPane.size;
    }
    paneSizes.value = clamped;
    manualPaneSizes.set(paneStateKey.value, clamped);
  }
  function measureTreeIntrinsicWidth(): number {
    const rows = gitPanesRoot.value?.querySelectorAll(".branch-node__row");
    if (!rows?.length) return 0;
    let widest = 0;
    for (const row of rows) {
      const style = getComputedStyle(row);
      let contentWidth = 2 + parseFloat(style.paddingLeft || "0") + parseFloat(style.paddingRight || "0");
      const children = Array.from(row.children) as HTMLElement[];
      for (const child of children) {
        if (child.classList.contains("branch-node__spacer")) continue;
        if (child.classList.contains("branch-node__label")) {
          const range = document.createRange();
          range.selectNodeContents(child);
          if (typeof range.getBoundingClientRect !== "function") return 0;
          contentWidth += range.getBoundingClientRect().width;
        } else {
          contentWidth += child.getBoundingClientRect().width;
        }
      }
      contentWidth += Math.max(0, children.length - 1) * (parseFloat(style.columnGap || style.gap || "0") || 0);
      widest = Math.max(widest, contentWidth);
    }
    return widest ? Math.min(340, Math.max(220, widest)) : 0;
  }
  async function measureInitialTreeWidth() {
    const key = paneStateKey.value;
    if (paneMode.value !== "branches" || treeIntrinsicWidths.has(key) || manualPaneSizes.has(key)) return;
    await nextTick();
    const width = measureTreeIntrinsicWidth();
    if (!width || paneStateKey.value !== key || manualPaneSizes.has(key)) return;
    treeIntrinsicWidths.set(key, width);
    treeIntrinsicWidth.value = width;
    applyDefaultPaneSizes();
  }
  watch(
    paneStateKey,
    (key) => {
      if (key === currentPaneKey) return;
      currentPaneKey = key;
      treeIntrinsicWidth.value = treeIntrinsicWidths.get(key) || 280;
      const saved = manualPaneSizes.get(key);
      if (saved) {
        paneSizes.value = [...saved];
        if (paneWidth.value) {
          const layout = getGitPaneSizes(paneWidth.value, paneMode.value, treeIntrinsicWidth.value);
          paneMinSizes.value = layout.minSizes;
          paneSizes.value = clampGitPaneSizes(saved, layout.minSizes);
        }
      } else {
        applyDefaultPaneSizes();
      }
      void measureInitialTreeWidth();
    },
    { immediate: true },
  );
  watch(
    gitPanesRoot,
    (root) => {
      paneResizeObserver?.disconnect();
      paneResizeObserver = null;
      if (typeof ResizeObserver === "undefined" || !root) return;
      paneResizeObserver = new ResizeObserver((entries) => {
        updatePaneConstraints(entries[0]?.contentRect.width || root.clientWidth || 0);
      });
      paneResizeObserver.observe(root);
      updatePaneConstraints(root.clientWidth);
      void measureInitialTreeWidth();
    },
    { flush: "post" },
  );
  onBeforeUnmount(() => paneResizeObserver?.disconnect());

  return { gitPanesRoot, paneSizes, paneMinSizes, paneMode, onGitPaneResize, measureInitialTreeWidth };
}
