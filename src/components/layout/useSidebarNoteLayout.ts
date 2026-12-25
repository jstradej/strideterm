import { computed, type ComputedRef, type Ref } from "vue";
import type { InstallationNote, SidebarNote } from "../../../electron/shared/sidebar-notes.js";
import type { Draft, GlobalCard, Mutation, PanelWeights, ResizableKind, SectionKind } from "./sidebar-notes-types.js";

export interface SidebarNoteLayoutCtx {
  props: { embedded: boolean };
  shared: { dragPointer: number | null };
  split: Ref<HTMLElement | null>;
  weights: Ref<PanelWeights | null>;
  minimumPanelSize: Ref<number>;
  sections: ComputedRef<{ kind: SectionKind; resizeIndex: number }[]>;
  collapsedSections: Set<SectionKind>;
  cardCalls: (card: GlobalCard) => { get: () => Promise<InstallationNote> };
  mutateCard: (card: GlobalCard, action: Mutation) => Promise<void>;
  flushCard: (card: GlobalCard) => void;
  updateStored: (note: Draft, stored: SidebarNote) => void;
}

export function useSidebarNoteLayout(ctx: SidebarNoteLayoutCtx) {
  const { props, shared, split, weights, minimumPanelSize, sections, collapsedSections } = ctx;
  const { cardCalls, mutateCard, flushCard, updateStored } = ctx;
  const RESIZABLE_KINDS: readonly ResizableKind[] = ["workspace", "global", "installation"];
  const DEFAULT_WEIGHTS: PanelWeights = { workspace: 40, global: 30, installation: 30 };
  let dragGrabOffset = 0;

  function retryCard(card: GlobalCard) {
    const action = card.current?.draft.failed;
    if (action && !card.current?.draft.pending) void mutateCard(card, action);
  }

  async function reviewLatestCard(card: GlobalCard) {
    const note = card.current?.draft;
    const action = note?.failed;
    if (!note) return;
    try {
      const latest = await cardCalls(card).get();
      if (note.pending || !note.failed || action !== note.failed) return;
      note.latest = latest.note;
    } catch {
      if (note.failed === action) note.error = "Couldn't load the latest saved note.";
    }
  }

  function resolveCard(card: GlobalCard, saveDraft: boolean) {
    const note = card.current?.draft;
    if (!note || note.pending || !note.latest) return;
    updateStored(note, note.latest);
    note.latest = null;
    note.failed = null;
    if (saveDraft) flushCard(card);
    else note.text = note.storedText;
  }

  const expandedKinds = () => RESIZABLE_KINDS.filter((kind) => !collapsedSections.has(kind));

  function boundaryAround(divider: number) {
    const expanded = expandedKinds();
    const above = expanded.filter((kind) => RESIZABLE_KINDS.indexOf(kind) <= divider).pop();
    const below = expanded.find((kind) => RESIZABLE_KINDS.indexOf(kind) > divider);
    return above && below ? { above, below } : null;
  }

  const dividerActive = (divider: number) => boundaryAround(divider) !== null;

  function dividerValue(divider: number): number | undefined {
    const current = weights.value;
    const boundary = boundaryAround(divider);
    if (!current || !boundary) return undefined;
    const expanded = expandedKinds();
    const total = expanded.reduce((sum, kind) => sum + current[kind], 0);
    const above = expanded
      .filter((kind) => RESIZABLE_KINDS.indexOf(kind) <= RESIZABLE_KINDS.indexOf(boundary.above))
      .reduce((sum, kind) => sum + current[kind], 0);
    return Math.round((above * 100) / total);
  }

  const splitStyle = computed(() => {
    const rows: string[] = [];
    const current = weights.value;
    const expanded = expandedKinds();
    const filler = expanded.includes("global") ? "global" : expanded[expanded.length - 1];
    for (const section of sections.value) {
      if (section.resizeIndex > 0) rows.push("9px");
      const kind = section.kind;
      if (props.embedded) rows.push("auto");
      else if (collapsedSections.has(kind)) rows.push("auto");
      else if (kind === "tab") rows.push("fit-content(30%)");
      else if (current) rows.push(`minmax(var(--notes-pane-minimum), ${current[kind]}fr)`);
      else if (kind === filler) rows.push("minmax(0, 1fr)");
      else rows.push(kind === "workspace" ? "fit-content(45%)" : "fit-content(35%)");
    }
    return { gridTemplateRows: rows.join(" ") };
  });

  function fixedHeight(before?: Element) {
    let height = 0;
    for (const child of Array.from(split.value?.children ?? [])) {
      if (child === before) break;
      if (!child.classList.contains("sidebar-notes__section--flex")) height += (child as HTMLElement).offsetHeight;
    }
    return height;
  }

  function flexibleHeight() {
    const bounds = split.value?.getBoundingClientRect();
    return bounds ? bounds.height - fixedHeight() : 0;
  }

  function measuredWeights(minimum: number): PanelWeights {
    const expanded = expandedKinds();
    const heights = expanded.map(
      (kind) => split.value?.querySelector<HTMLElement>(".sidebar-notes__section--" + kind)?.offsetHeight ?? 0,
    );
    const measured = heights.reduce((sum, height) => sum + height, 0);
    if (heights.some((height) => height <= 0)) return { ...DEFAULT_WEIGHTS };
    const total = expanded.reduce((sum, kind) => sum + DEFAULT_WEIGHTS[kind], 0);
    const next = { ...DEFAULT_WEIGHTS };
    expanded.forEach((kind, index) => {
      next[kind] = Math.round(Math.max((minimum * total) / 100, (heights[index] * total) / measured));
    });
    return next;
  }

  function ensureWeights(height: number): PanelWeights {
    minimumPanelSize.value = height > 0 ? Math.min(20, Math.ceil((44 * 100) / height)) : 20;
    weights.value ??= measuredWeights(minimumPanelSize.value);
    return weights.value;
  }

  function moveBoundary(index: number, height: number, percent: number) {
    const current = ensureWeights(height);
    const boundary = boundaryAround(index);
    if (!boundary) return;
    const expanded = expandedKinds();
    const total = expanded.reduce((sum, kind) => sum + current[kind], 0);
    const minimum = (minimumPanelSize.value * total) / 100;
    const pair = current[boundary.above] + current[boundary.below];
    const before = expanded
      .filter((kind) => RESIZABLE_KINDS.indexOf(kind) < RESIZABLE_KINDS.indexOf(boundary.above))
      .reduce((sum, kind) => sum + current[kind], 0);
    const above = Math.round(Math.max(minimum, Math.min(pair - minimum, (percent * total) / 100 - before)));
    weights.value = { ...current, [boundary.above]: above, [boundary.below]: pair - above };
  }

  function startResize(event: PointerEvent, index: number) {
    if (event.button !== 0 || shared.dragPointer !== null || !dividerActive(index)) return;
    shared.dragPointer = event.pointerId;
    const divider = event.currentTarget as HTMLElement;
    dragGrabOffset = event.clientY - divider.getBoundingClientRect().top;
    divider.focus();
    divider.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function moveResize(event: PointerEvent, index: number) {
    if (shared.dragPointer !== event.pointerId) return;
    const bounds = split.value?.getBoundingClientRect();
    if (!bounds) return;
    const divider = event.currentTarget as HTMLElement;
    const height = flexibleHeight();
    if (height > 0) {
      moveBoundary(
        index,
        height,
        (100 * (event.clientY - bounds.top - dragGrabOffset - fixedHeight(divider))) / height,
      );
    }
  }

  function endResize(event: PointerEvent) {
    if (event.pointerId === shared.dragPointer) shared.dragPointer = null;
  }

  function resizeWithKeyboard(event: KeyboardEvent, index: number) {
    if (!dividerActive(index)) return;
    const keys = ["ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const height = flexibleHeight();
    ensureWeights(height);
    const boundary = dividerValue(index) ?? 0;
    const target =
      event.key === "ArrowUp"
        ? boundary - 5
        : event.key === "ArrowDown"
          ? boundary + 5
          : event.key === "Home"
            ? 0
            : 100;
    moveBoundary(index, height, target);
    event.preventDefault();
  }

  return {
    retryCard,
    reviewLatestCard,
    resolveCard,
    dividerActive,
    dividerValue,
    splitStyle,
    startResize,
    moveResize,
    endResize,
    resizeWithKeyboard,
  };
}
