<template>
  <div ref="rootRef" class="model-combobox">
    <div ref="fieldRef" :class="['model-combobox__field', { 'model-combobox__field--invalid': !!error }]">
      <input
        ref="inputRef"
        :value="text"
        type="text"
        class="model-combobox__input"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        :aria-expanded="open ? 'true' : 'false'"
        :aria-controls="listId"
        :aria-activedescendant="activeOptionId"
        :aria-label="ariaLabel || undefined"
        :aria-invalid="error ? 'true' : undefined"
        :placeholder="placeholder"
        :maxlength="MODEL_ID_MAX_LENGTH"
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
        class="model-combobox__toggle"
        tabindex="-1"
        :disabled="disabled"
        aria-label="Show models"
        @mousedown.prevent
        @click="toggle"
      >
        <span class="disclosure-chevron disclosure-chevron--down" aria-hidden="true" />
      </button>
    </div>
    <p v-if="error" class="model-combobox__error" role="alert">{{ error }}</p>
    <Teleport to="body">
      <div v-if="open" ref="listRef" class="model-combobox__list custom-select__list" :style="listStyle">
        <ul :id="listId" class="model-combobox__options" role="listbox" :aria-label="ariaLabel || undefined">
          <li
            v-for="(opt, idx) in rows"
            :id="`${listId}-opt-${idx}`"
            :key="opt.kind + opt.value"
            :class="[
              'model-combobox__option',
              {
                'model-combobox__option--selected': opt.kind === 'option' && opt.value === modelValue,
                'model-combobox__option--active': idx === activeIndex,
                'model-combobox__option--custom': opt.kind === 'custom',
              },
            ]"
            role="option"
            :aria-selected="opt.kind === 'option' && opt.value === modelValue ? 'true' : 'false'"
            @mousedown.prevent="select(opt.value)"
            @mouseenter="activeIndex = idx"
          >
            {{ opt.label }}
          </li>
          <li v-if="rows.length === 0" class="model-combobox__empty">No matches</li>
        </ul>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from "vue";
import { useDismissable } from "../../composables/useDismissable.js";
import { MODEL_ID_MAX_LENGTH, MODEL_ID_RULE, isValidModelId } from "../../lib/agent-providers.js";

interface ModelOption {
  id: string;
  name: string;
}

interface Props {
  modelValue?: string;
  options?: ModelOption[];
  /** Label of the explicit empty option. */
  emptyLabel?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: "",
  options: () => [],
  emptyLabel: "Default (the CLI picks the model)",
  disabled: false,
  ariaLabel: "",
});

const emit = defineEmits<{
  "update:modelValue": [value: string];
  /** The user finished choosing: picked a row, pressed Enter, or left the field. */
  commit: [value: string];
}>();

interface Row {
  kind: "option" | "custom";
  value: string;
  label: string;
}

const listId = `model-combobox-${Math.random().toString(36).slice(2, 10)}`;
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

const placeholder = computed(() => props.emptyLabel);
const error = computed(() => (isValidModelId(text.value) ? "" : MODEL_ID_RULE));

const allRows = computed<Row[]>(() => [
  { kind: "option", value: "", label: props.emptyLabel },
  ...props.options
    .filter((o) => o.id !== "")
    .map((o): Row => ({ kind: "option", value: o.id, label: o.name === o.id ? o.id : `${o.name} (${o.id})` })),
]);

const rows = computed<Row[]>(() => {
  if (!filtering.value) return allRows.value;
  const q = text.value.toLowerCase();
  const matches = q
    ? allRows.value.filter(
        (r) => r.value !== "" && (r.value.toLowerCase().includes(q) || r.label.toLowerCase().includes(q)),
      )
    : allRows.value;
  const typed = text.value;
  const known = props.options.some((o) => o.id === typed);
  return typed && !known && isValidModelId(typed)
    ? [...matches, { kind: "custom", value: typed, label: `Use "${typed}"` }]
    : matches;
});

const activeOptionId = computed(() =>
  open.value && activeIndex.value >= 0 && activeIndex.value < rows.value.length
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
}

function scrollActiveIntoView() {
  const el = listRef.value?.querySelectorAll<HTMLElement>("[role=option]")[activeIndex.value];
  if (el?.scrollIntoView) el.scrollIntoView({ block: "nearest" });
}

function openList() {
  if (props.disabled || open.value) return;
  open.value = true;
  filtering.value = false;
  const selIdx = allRows.value.findIndex((r) => r.value === props.modelValue);
  activeIndex.value = selIdx >= 0 ? selIdx : 0;
  nextTick(() => {
    updateListPosition();
    scrollActiveIntoView();
  });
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

function select(value: string) {
  setValue(value);
  committed = value;
  emit("commit", value);
  closeList();
}

function onInput(e: Event) {
  setValue((e.target as HTMLInputElement).value);
  if (!open.value) open.value = true;
  filtering.value = true;
  activeIndex.value = rows.value.length ? 0 : -1;
  nextTick(() => {
    updateListPosition();
    scrollActiveIntoView();
  });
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
    if (open.value) {
      e.preventDefault();
      const row = rows.value[activeIndex.value];
      if (row) select(row.value);
      else closeList();
    }
  } else if (e.key === "Escape") {
    if (open.value) {
      // Keep ESC from reaching the dialog's backdrop-close listener: the first ESC only closes the list.
      e.preventDefault();
      e.stopPropagation();
      closeList();
    }
  } else if (e.key === "Tab") {
    closeList();
  }
}

function onBlur() {
  closeList();
  if (!error.value && text.value !== committed) {
    committed = text.value;
    emit("commit", text.value);
  }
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

// The parent may change the value (a provider switch auto-selects a model).
watch(
  () => props.modelValue,
  (value) => {
    if (value !== text.value) text.value = value;
    committed = value;
  },
);

defineExpose({ focus: () => inputRef.value?.focus() });
</script>

<style scoped>
.model-combobox {
  position: relative;
  width: 100%;
}
.model-combobox__field {
  display: flex;
  align-items: center;
  width: 100%;
  background: rgba(var(--tint), 0.04);
  border: 1px solid var(--border);
  border-radius: 3px;
}
.model-combobox__field:focus-within {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.model-combobox__field--invalid {
  border-color: var(--danger, #e5534b);
}
.model-combobox__field .model-combobox__input {
  flex: 1;
  min-width: 0;
  width: auto;
  border: 0;
  background: transparent;
  outline: none;
  padding: 8px 0 8px 10px;
  color: var(--text);
  font: inherit;
  font-size: var(--font-size-body, 13px);
  line-height: 1.2;
}
.model-combobox__toggle {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  padding: 0 10px;
  align-self: stretch;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.model-combobox__toggle:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.model-combobox__error {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--danger, #e5534b);
  text-transform: none;
  letter-spacing: normal;
}
.model-combobox__list {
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
.model-combobox__options {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 0;
  padding: 4px 0;
  list-style: none;
}
.model-combobox__option {
  padding: 6px 10px;
  cursor: pointer;
  color: var(--text);
  white-space: nowrap;
}
.model-combobox__option--custom {
  font-style: italic;
}
.model-combobox__option--active:not(.model-combobox__option--selected) {
  background: rgba(var(--tint), 0.12);
}
.model-combobox__option--selected {
  background: var(--accent);
  color: var(--on-accent);
  font-weight: 600;
}
.model-combobox__option--selected.model-combobox__option--active {
  filter: brightness(0.92);
}
.model-combobox__empty {
  padding: 8px 10px;
  color: var(--muted);
  font-style: italic;
}
@media (pointer: coarse), (any-pointer: coarse) {
  .model-combobox__option {
    display: flex;
    align-items: center;
    min-height: 44px;
  }
}
</style>
