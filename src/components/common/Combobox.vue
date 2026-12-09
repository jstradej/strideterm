<template>
  <div ref="rootRef" :class="['combobox', attrs.class]" :style="attrs.style as StyleValue">
    <div ref="fieldRef" :class="['combobox__field', { 'combobox__field--invalid': invalid }]">
      <input
        v-bind="inputAttrs"
        ref="inputRef"
        :value="text"
        type="text"
        class="combobox__input"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        :aria-expanded="listVisible ? 'true' : 'false'"
        :aria-controls="listId"
        :aria-activedescendant="activeOptionId"
        :aria-label="ariaLabel || undefined"
        :aria-invalid="invalid ? 'true' : undefined"
        :placeholder="placeholder"
        :disabled="disabled"
        spellcheck="false"
        autocomplete="off"
        @focus="openList"
        @click="openList"
        @input="onInput"
        @keydown="onKeydown"
        @blur="onBlur"
      />
      <button
        type="button"
        :class="['combobox__toggle', toggleClass]"
        tabindex="-1"
        :disabled="disabled"
        :aria-label="toggleLabel"
        @mousedown.prevent
        @click="toggle"
      >
        <span class="disclosure-chevron disclosure-chevron--down" aria-hidden="true" />
      </button>
    </div>
    <Teleport to="body">
      <div v-if="listVisible" ref="listRef" class="combobox__list custom-select__list" :style="listStyle">
        <ul :id="listId" class="combobox__options" role="listbox" :aria-label="ariaLabel || undefined">
          <li v-if="loading" class="combobox__status" role="presentation">{{ loadingText }}</li>
          <li
            v-for="(opt, idx) in rows"
            :id="`${listId}-opt-${idx}`"
            :key="opt.kind + opt.value"
            :class="[
              'combobox__option',
              {
                'combobox__option--selected': opt.kind === 'option' && opt.value === modelValue,
                'combobox__option--active': idx === activeIndex,
                'combobox__option--custom': opt.kind === 'custom',
              },
            ]"
            role="option"
            :aria-selected="opt.kind === 'option' && opt.value === modelValue ? 'true' : 'false'"
            @mousedown.prevent="select(opt.value)"
            @mouseenter="activeIndex = idx"
          >
            <span class="combobox__label">{{ opt.label }}</span><span v-if="opt.hint" class="combobox__hint">{{
              opt.hint
            }}</span>
          </li>
          <li v-if="statusText" class="combobox__status" role="presentation">{{ statusText }}</li>
          <li v-if="showEmpty" class="combobox__empty">{{ emptyText }}</li>
        </ul>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch, useAttrs, type StyleValue } from "vue";
import { useDismissable } from "../../composables/useDismissable.js";
import type { ComboboxOption } from "./combobox-options.js";

/**
 * An editable text field with a suggestion list (ARIA combobox). The value is
 * always the typed text; the list only fills it in. `class` and `style` go to
 * the root, every other attribute (maxlength, required, data-testid…) to the
 * input. Hosts size the field through the `--combobox-*` custom properties.
 */
defineOptions({ inheritAttrs: false });

interface Props {
  modelValue?: string;
  options?: ComboboxOption[];
  placeholder?: string;
  ariaLabel?: string;
  /** Accessible name of the arrow button. */
  toggleLabel?: string;
  /** Extra class on the arrow button, for hosts that address it. */
  toggleClass?: string;
  disabled?: boolean;
  /** Marks the field invalid; an invalid value is not committed on blur. */
  invalid?: boolean;
  /** Shows a status row while the options load. */
  loading?: boolean;
  loadingText?: string;
  /** A muted, non-selectable row under the options (for example a failed load). */
  statusText?: string;
  /** Row shown when nothing matches. Empty: the list closes instead. */
  emptyText?: string;
  /** Rows while typing; defaults to a case-insensitive substring match ranked exact, prefix, rest. */
  filterOptions?: (_options: ComboboxOption[], _query: string) => ComboboxOption[];
  /** Label of an extra row that uses the typed text as is; return "" for none. */
  customLabel?: (_text: string) => string;
  /**
   * true: opening highlights the current or first row, typing highlights the first match, and Enter
   * always stays in the field. false: nothing is highlighted until the user arrows into the list, and
   * Enter without a highlighted row keeps the typed text and reaches the form (submit).
   */
  autoActivate?: boolean;
  /** Most option rows rendered. */
  maxRows?: number;
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: "",
  options: () => [],
  placeholder: "",
  ariaLabel: "",
  toggleLabel: "Show options",
  toggleClass: "",
  disabled: false,
  invalid: false,
  loading: false,
  loadingText: "Loading…",
  statusText: "",
  emptyText: "No matches",
  filterOptions: undefined,
  customLabel: undefined,
  autoActivate: true,
  maxRows: Infinity,
});

const emit = defineEmits<{
  "update:modelValue": [value: string];
  /**
   * The user finished choosing: picked a row ("pick"), or pressed Enter or left the field with
   * changed text ("text").
   */
  commit: [value: string, reason: "pick" | "text"];
  /** The list opened. */
  open: [];
}>();

const attrs = useAttrs();
const inputAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([name]) => name !== "class" && name !== "style")),
);

interface Row extends ComboboxOption {
  kind: "option" | "custom";
}

const listId = `combobox-${Math.random().toString(36).slice(2, 10)}`;
let committed = props.modelValue;

const open = ref(false);
const activeIndex = ref(-1);
const filtering = ref(false);
const text = ref(props.modelValue);
const rootRef = ref<HTMLElement | null>(null);
const fieldRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);
const listStyle = ref<Record<string, string>>({});

function rankOptions(options: ComboboxOption[], query: string): ComboboxOption[] {
  const q = query.toLowerCase();
  if (!q) return options;
  const rank = (o: ComboboxOption) => {
    const value = o.value.toLowerCase();
    const label = o.label.toLowerCase();
    if (value === q || label === q) return 0;
    if (value.startsWith(q) || label.startsWith(q)) return 1;
    return value.includes(q) || label.includes(q) ? 2 : -1;
  };
  return options
    .map((option, index) => ({ option, index, rank: rank(option) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.option);
}

const rows = computed<Row[]>(() => {
  const matches = filtering.value ? (props.filterOptions ?? rankOptions)(props.options, text.value) : props.options;
  const result: Row[] = matches.slice(0, props.maxRows).map((o) => ({ ...o, kind: "option" }));
  const custom = filtering.value && text.value ? props.customLabel?.(text.value) : "";
  return custom ? [...result, { kind: "custom", value: text.value, label: custom }] : result;
});

const showEmpty = computed(() => rows.value.length === 0 && !props.loading && !props.statusText && !!props.emptyText);
const listVisible = computed(
  () => open.value && (rows.value.length > 0 || props.loading || !!props.statusText || showEmpty.value),
);

const activeOptionId = computed(() =>
  listVisible.value && activeIndex.value >= 0 && activeIndex.value < rows.value.length
    ? `${listId}-opt-${activeIndex.value}`
    : undefined,
);

const MAX_LIST_HEIGHT = 260;

function updateListPosition() {
  if (!fieldRef.value) return;
  const rect = fieldRef.value.getBoundingClientRect();
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  const spaceBelow = Math.max(0, vh - rect.bottom - 8);
  const spaceAbove = Math.max(0, rect.top - 8);
  const flipAbove = spaceBelow < Math.min(MAX_LIST_HEIGHT, 160) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(0, Math.min(MAX_LIST_HEIGHT, flipAbove ? spaceAbove : spaceBelow));
  const availableWidth = Math.max(0, vw - 16);
  const width = Math.min(Math.max(rect.width, 160), availableWidth);
  const left = Math.max(8, Math.min(rect.left, vw - 8 - width));
  listStyle.value = {
    position: "fixed",
    left: `${left}px`,
    right: "auto",
    minWidth: `${rect.width}px`,
    maxWidth: `${availableWidth}px`,
    width: "max-content",
    maxHeight: `${maxHeight}px`,
    top: flipAbove ? "auto" : `${rect.bottom + 3}px`,
    bottom: flipAbove ? `${vh - rect.top + 3}px` : "auto",
  };
  nextTick(keepListInViewport);
}

// The list is as wide as its longest row; once rendered, shift it left so a wide list stays on screen.
function keepListInViewport() {
  const list = listRef.value;
  if (!list) return;
  const vw = window.innerWidth;
  const { left, width } = list.getBoundingClientRect();
  if (left + width > vw - 8) listStyle.value = { ...listStyle.value, left: `${Math.max(8, vw - 8 - width)}px` };
}

function scrollActiveIntoView() {
  const el = listRef.value?.querySelectorAll<HTMLElement>("[role=option]")[activeIndex.value];
  if (el?.scrollIntoView) el.scrollIntoView({ block: "nearest" });
}

function refreshList() {
  nextTick(() => {
    updateListPosition();
    scrollActiveIntoView();
  });
}

function openList() {
  if (props.disabled || open.value) return;
  open.value = true;
  filtering.value = false;
  if (props.autoActivate) {
    const selIdx = rows.value.findIndex((r) => r.value === props.modelValue);
    activeIndex.value = selIdx >= 0 ? selIdx : 0;
  } else activeIndex.value = -1;
  emit("open");
  refreshList();
}

function closeList() {
  if (!open.value) return;
  open.value = false;
  activeIndex.value = -1;
  filtering.value = false;
}

function toggle() {
  if (open.value) closeList();
  else {
    inputRef.value?.focus();
    openList();
  }
}

function setValue(value: string) {
  text.value = value;
  emit("update:modelValue", value);
}

function commitText() {
  if (props.invalid || text.value === committed) return;
  committed = text.value;
  emit("commit", text.value, "text");
}

function select(value: string) {
  setValue(value);
  committed = value;
  emit("commit", value, "pick");
  closeList();
}

function onInput(e: Event) {
  setValue((e.target as HTMLInputElement).value);
  if (!open.value) {
    open.value = true;
    emit("open");
  }
  filtering.value = true;
  activeIndex.value = props.autoActivate && rows.value.length ? 0 : -1;
  refreshList();
}

function moveActive(dir: number) {
  const n = rows.value.length;
  if (n === 0) return;
  activeIndex.value = activeIndex.value < 0 ? (dir > 0 ? 0 : n - 1) : (activeIndex.value + dir + n) % n;
  nextTick(scrollActiveIntoView);
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!open.value) openList();
    else moveActive(e.key === "ArrowDown" ? 1 : -1);
  } else if (e.key === "Enter") {
    const row = listVisible.value ? rows.value[activeIndex.value] : undefined;
    if (row) {
      e.preventDefault();
      select(row.value);
    } else if (props.autoActivate) {
      if (open.value) {
        e.preventDefault();
        closeList();
      }
    } else {
      // Free text: Enter keeps what was typed and lets the form submit, like a plain input.
      closeList();
      commitText();
    }
  } else if (e.key === "Escape") {
    if (listVisible.value) {
      // Keep ESC from reaching the dialog's backdrop-close listener: the first ESC only closes the list.
      e.preventDefault();
      e.stopPropagation();
    }
    closeList();
  } else if (e.key === "Tab") {
    closeList();
  }
}

function onBlur() {
  closeList();
  commitText();
}

useDismissable(open, [rootRef, listRef], { onDismiss: closeList, eventName: "mousedown" });

function onReposition() {
  if (open.value) updateListPosition();
}

onMounted(() => {
  window.addEventListener("resize", onReposition);
  window.addEventListener("scroll", onReposition, true);
});

onBeforeUnmount(() => {
  window.removeEventListener("resize", onReposition);
  window.removeEventListener("scroll", onReposition, true);
});

// The parent may change the value (a provider switch auto-selects a model). While the user is
// typing, the parent's echo of that text (possibly trimmed) is not a new baseline: leaving the
// field must still commit it.
watch(
  () => props.modelValue,
  (value) => {
    if (value !== text.value) text.value = value;
    if (document.activeElement !== inputRef.value) committed = value;
  },
);

// Options that arrive while the list is open (a lazy load) need a new position.
watch(
  () => [props.options, props.loading, props.statusText],
  () => {
    if (open.value) refreshList();
  },
);

defineExpose({ focus: () => inputRef.value?.focus() });
</script>

<style scoped>
.combobox {
  position: relative;
  width: 100%;
}
.combobox__field {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  height: var(--combobox-height, auto);
  background: var(--combobox-bg, rgba(var(--tint), 0.04));
  border: 1px solid var(--border);
  border-radius: var(--combobox-radius, 3px);
}
.combobox__field:focus-within {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.combobox__field--invalid {
  border-color: var(--danger, #e5534b);
}
.combobox__field .combobox__input {
  flex: 1;
  align-self: stretch;
  min-width: 0;
  width: auto;
  height: auto;
  border: 0;
  border-radius: 0;
  background: transparent;
  outline: none;
  padding: var(--combobox-padding-y, 8px) 0 var(--combobox-padding-y, 8px) var(--combobox-padding-x, 10px);
  color: var(--text);
  font: inherit;
  font-size: var(--combobox-font-size, var(--font-size-body, 13px));
  line-height: var(--combobox-line-height, 1.2);
}
.combobox__toggle {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  padding: 0 var(--combobox-padding-x, 10px);
  align-self: stretch;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.combobox__toggle:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.combobox__list {
  z-index: 10050;
  display: flex;
  flex-direction: column;
  margin: 0;
  background: var(--menu-bg);
  border: 1px solid rgba(var(--tint), 0.16);
  border-radius: 4px;
  box-shadow: var(--menu-shadow);
  font-size: var(--font-size-body, 13px);
  overflow: hidden;
}
.combobox__options {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 0;
  padding: 4px 0;
  list-style: none;
}
.combobox__option {
  padding: 6px 10px;
  cursor: pointer;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.combobox__hint {
  margin-left: 12px;
  color: var(--muted);
  font-size: 0.92em;
}
.combobox__option--custom {
  font-style: italic;
}
.combobox__option--active:not(.combobox__option--selected) {
  background: rgba(var(--tint), 0.12);
}
.combobox__option--selected {
  background: var(--accent);
  color: var(--on-accent);
  font-weight: 600;
}
.combobox__option--selected .combobox__hint {
  color: inherit;
  font-weight: normal;
  opacity: 0.8;
}
.combobox__option--selected.combobox__option--active {
  filter: brightness(0.92);
}
.combobox__empty,
.combobox__status {
  padding: 8px 10px;
  color: var(--muted);
  font-style: italic;
}
@media (pointer: coarse), (any-pointer: coarse) {
  .combobox__option {
    display: flex;
    align-items: center;
    min-height: 44px;
  }
  .combobox__label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .combobox__hint {
    flex: none;
  }
}
</style>
