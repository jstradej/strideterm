<template>
  <p v-if="target?.stale" class="git-card__hint github-review-patch__hint" role="status">
    This comment refers to an older version of the diff.
  </p>
  <p
    v-else-if="complete && target?.line != null && targetRow < 0"
    class="git-card__hint github-review-patch__hint"
    role="status"
  >
    The comment’s line is outside the displayed patch.
  </p>
  <div v-if="complete" class="github-review-patch__actions">
    <button
      v-if="!readOnly"
      type="button"
      class="github-review-patch__toggle"
      :aria-pressed="selectRange"
      :title="
        selectRange
          ? 'Stop choosing lines and keep the comment on a single line'
          : 'Choose two lines in the same hunk to comment on the lines between them'
      "
      @click="toggleRange"
    >
      {{ selectRange ? "Cancel range selection" : "Comment on a range" }}
    </button>
    <p v-if="selectRange" class="github-review-patch__status" role="status">
      {{ rangeStart ? "Choose the other end in the same hunk and diff side." : "Choose the first line of the range." }}
    </p>
    <div class="github-review-patch__view">
      <button
        type="button"
        class="github-review-patch__toggle"
        :aria-pressed="split"
        title="Show the old and new version side by side"
        @click="split = !split"
      >
        Split diff
      </button>
      <button
        type="button"
        class="github-review-patch__toggle"
        :aria-pressed="hideWhitespace"
        title="Hide lines whose only change is whitespace"
        @click="hideWhitespace = !hideWhitespace"
      >
        Hide whitespace-only changes
      </button>
      <button
        type="button"
        class="github-review-patch__toggle"
        :aria-pressed="wrapLines"
        title="Wrap long lines instead of scrolling sideways"
        @click="wrap = !wrapLines"
      >
        Wrap lines
      </button>
    </div>
  </div>
  <div
    v-if="complete && parsed && !split"
    ref="patchRoot"
    class="github-review-patch"
    :class="{ 'github-review-patch--wrap': wrapLines }"
    :aria-label="`${providerLabel} diff for ${file.path}`"
  >
    <div
      v-for="(row, index) in parsed.lines"
      v-show="!hiddenWhitespaceRows.has(row)"
      :key="index"
      class="github-review-patch__row"
      :class="{ 'github-review-patch__target': index === targetRow }"
    >
      <button
        v-if="row.oldLine && !readOnly"
        type="button"
        class="github-review-patch__line"
        :aria-label="`Draft comment on original line ${row.oldLine}`"
        :title="lineTitle"
        :aria-current="index === targetRow && target?.side === 'old' ? 'location' : undefined"
        @click="pickLine(row.oldLine, 'old', row.hunk)"
      >
        {{ row.oldLine }}
      </button>
      <span v-else>{{ readOnly ? row.oldLine : "" }}</span>
      <button
        v-if="row.newLine && !readOnly"
        type="button"
        class="github-review-patch__line"
        :aria-label="`Draft comment on modified line ${row.newLine}`"
        :title="lineTitle"
        :aria-current="index === targetRow && target?.side === 'new' ? 'location' : undefined"
        @click="pickLine(row.newLine, 'new', row.hunk)"
      >
        {{ row.newLine }}
      </button>
      <span v-else>{{ readOnly ? row.newLine : "" }}</span>
      <code :class="row.text.startsWith('+') ? 'diff-add' : row.text.startsWith('-') ? 'diff-del' : ''">{{
        row.text
      }}</code>
    </div>
  </div>
  <div
    v-else-if="complete && parsed"
    ref="patchRoot"
    class="github-review-patch github-review-patch--split"
    :class="{ 'github-review-patch--wrap': wrapLines }"
    :aria-label="`Split ${providerLabel} diff for ${file.path}`"
  >
    <template v-for="(row, index) in splitRows" :key="index">
      <code v-if="row.header !== undefined" class="github-review-patch__hunk">{{ row.header }}</code>
      <template v-else>
        <div
          v-for="cell in row.cells"
          :key="cell.side"
          class="github-review-patch__cell"
          :class="{
            'github-review-patch__target': isTarget(cell.line, cell.side),
            'diff-add': cell.added,
            'diff-del': cell.deleted,
          }"
        >
          <button
            v-if="cell.line != null && !readOnly"
            type="button"
            class="github-review-patch__line"
            :aria-label="`Draft comment on ${cell.side === 'old' ? 'original' : 'modified'} line ${cell.line}`"
            :title="lineTitle"
            :aria-current="isTarget(cell.line, cell.side) ? 'location' : undefined"
            @click="pickLine(cell.line, cell.side, cell.hunk)"
          >
            {{ cell.line }}
          </button>
          <span v-else>{{ readOnly ? cell.line : "" }}</span>
          <code>{{ cell.text }}</code>
        </div>
      </template>
    </template>
  </div>
  <template v-else>
    <p class="git-card__hint">
      This file's diff is too large or incomplete to comment on here. Open the pull request on GitHub to comment on this
      file.
    </p>
    <DiffViewer v-if="file.patch" :diff="file.patch" />
  </template>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { parseGitHubPatch } from "../../../../electron/shared/github-patch.js";
import DiffViewer from "../DiffViewer.vue";

const props = defineProps<{
  file: { path: string; patch?: string; additions?: number; deletions?: number };
  providerLabel?: string;
  readOnly?: boolean;
  target?: { line: number | null; side: "old" | "new"; stale: boolean } | null;
  /** A draft's anchor is being moved: a line click places the draft instead of starting a comment. */
  moveMode?: boolean;
}>();
const lineTitle = computed(() => (props.moveMode ? "Move the draft here" : "Comment on this line"));
const providerLabel = computed(() => props.providerLabel || "GitHub");
const emit = defineEmits<{
  "request-comment": [location: { line: number; side: "old" | "new"; startLine?: number }];
}>();
const split = defineModel<boolean>("split", { default: false });
const hideWhitespace = defineModel<boolean>("hideWhitespace", { default: false });
const wrap = defineModel<boolean | undefined>("wrap", { default: undefined });
const wrapLines = computed(() => wrap.value ?? split.value);
const patchRoot = ref<HTMLElement | null>(null);
const selectRange = ref(false);
const rangeStart = ref<{ line: number; side: "old" | "new"; hunk: number } | null>(null);
function toggleRange() {
  selectRange.value = !selectRange.value;
  rangeStart.value = null;
}
function pickLine(line: number, side: "old" | "new", hunk: number) {
  if (!selectRange.value) {
    emit("request-comment", { line, side });
    return;
  }
  const first = rangeStart.value;
  if (!first || first.side !== side || first.hunk !== hunk || first.line === line) {
    rangeStart.value = { line, side, hunk };
    return;
  }
  toggleRange();
  emit("request-comment", { line: Math.max(first.line, line), side, startLine: Math.min(first.line, line) });
}
watch(
  () => props.file,
  () => {
    selectRange.value = false;
    rangeStart.value = null;
  },
);
const parsed = computed(() => parseGitHubPatch(props.file.patch || ""));
const complete = computed(
  () =>
    parsed.value &&
    parsed.value.additions === props.file.additions &&
    parsed.value?.deletions === props.file.deletions &&
    parsed.value.lines.length <= 2000,
);
type PatchLine = NonNullable<ReturnType<typeof parseGitHubPatch>>["lines"][number];
function splitCell(side: "old" | "new", row?: PatchLine) {
  return {
    side,
    line: side === "old" ? row?.oldLine : row?.newLine,
    hunk: row?.hunk ?? 0,
    text: row?.text.slice(1) ?? "",
    added: row?.text.startsWith("+"),
    deleted: row?.text.startsWith("-"),
  };
}

const pairedRows = computed(() => {
  if ((!split.value && !hideWhitespace.value) || !complete.value || !parsed.value) return [];
  const rows: Array<{ header: string } | { header?: never; left?: PatchLine; right?: PatchLine }> = [];
  let removed: PatchLine[] = [];
  let added: PatchLine[] = [];
  const flush = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index++) {
      rows.push({ left: removed[index], right: added[index] });
    }
    removed = [];
    added = [];
  };
  for (const row of parsed.value.lines) {
    if (row.text.startsWith("-")) {
      removed.push(row);
    } else if (row.text.startsWith("+")) {
      added.push(row);
    } else {
      flush();
      if (row.text.startsWith(" ")) rows.push({ left: row, right: row });
      else rows.push({ header: row.text });
    }
  }
  flush();
  return rows;
});

const hiddenWhitespaceRows = computed(() => {
  const hidden = new Set<PatchLine>();
  if (!hideWhitespace.value || selectRange.value) return hidden;
  for (const row of pairedRows.value) {
    if (row.header !== undefined) continue;
    const { left, right } = row;
    if (!left || !right || left === right || isTarget(left.oldLine, "old") || isTarget(right.newLine, "new")) continue;
    if (left.text.slice(1).replace(/\s/g, "") === right.text.slice(1).replace(/\s/g, "")) {
      hidden.add(left);
      hidden.add(right);
    }
  }
  return hidden;
});

const splitRows = computed(() =>
  pairedRows.value.flatMap(
    (row): Array<{ header: string } | { header?: never; cells: Array<ReturnType<typeof splitCell>> }> => {
      if (row.header !== undefined) return [{ header: row.header }];
      if (row.left && hiddenWhitespaceRows.value.has(row.left)) return [];
      return [{ cells: [splitCell("old", row.left), splitCell("new", row.right)] }];
    },
  ),
);

function isTarget(line: number | undefined, side: "old" | "new") {
  return line != null && !props.target?.stale && props.target?.side === side && props.target.line === line;
}

const targetRow = computed(() => {
  const target = props.target;
  if (!complete.value || !parsed.value || target?.line == null || target.stale) return -1;
  return parsed.value.lines.findIndex((row) => (target.side === "old" ? row.oldLine : row.newLine) === target.line);
});
watch(
  [patchRoot, targetRow, split, () => props.target],
  () => patchRoot.value?.querySelector('[aria-current="location"]')?.scrollIntoView?.({ block: "nearest" }),
  { flush: "post" },
);
</script>

<style scoped>
.github-review-patch__hint {
  margin: 0;
  padding: 4px 8px;
  font-size: 12px;
}

/* Same toolbar as the Monaco diff (MonacoDiffPanel `.mdp__toolbar`). */
.github-review-patch__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  font-size: 11px;
}

.github-review-patch__view {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.github-review-patch__status {
  margin: 0;
  color: var(--muted);
}

.github-review-patch__toggle {
  background: none;
  border: 1px solid var(--border);
  color: var(--muted);
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 4px;
  cursor: pointer;
}

.github-review-patch__toggle:hover {
  background: var(--border);
  color: var(--text);
}

.github-review-patch__toggle[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--accent);
  border-color: var(--accent);
}

.github-review-patch {
  padding: 4px 8px;
  display: grid;
  grid-template-columns: 4ch 4ch minmax(max-content, 1fr);
  column-gap: 6px;
  overflow: auto;
  font: 12px/1.5 var(--font-mono, monospace);
}

.github-review-patch--split {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  min-width: 0;
}

.github-review-patch__hunk {
  grid-column: 1 / -1;
}

.github-review-patch__cell {
  display: grid;
  grid-template-columns: 4ch minmax(0, 1fr);
  gap: 6px;
  min-width: 0;
}

.github-review-patch--wrap:not(.github-review-patch--split) {
  grid-template-columns: 4ch 4ch minmax(0, 1fr);
}

.github-review-patch.github-review-patch--wrap code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.github-review-patch__row {
  display: contents;
}

.github-review-patch__line {
  background: transparent;
  border: 0;
  color: var(--muted);
  cursor: pointer;
  font: inherit;
  padding: 0;
  text-align: end;
}

.github-review-patch__line:hover,
.github-review-patch__line:focus-visible {
  color: var(--accent);
  text-decoration: underline;
}

.github-review-patch__target > *,
.github-review-patch__cell.github-review-patch__target {
  background: var(--selection-bg, var(--panel-elevated));
}

.github-review-patch code {
  white-space: pre;
}

/* Phone layouts (the app's mobile query): 34px touch targets. */
@media (max-width: 768px), (max-height: 500px) {
  .github-review-patch__toggle {
    min-height: 34px;
    padding: 3px 10px;
    white-space: nowrap;
  }

  .github-review-patch__view {
    flex-wrap: wrap;
  }
}
</style>
