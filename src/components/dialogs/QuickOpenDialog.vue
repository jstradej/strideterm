<template>
  <dialog
    ref="dialog"
    class="project-search"
    aria-label="Find file in project"
    @cancel.prevent="close"
    @click.self="close"
  >
    <section>
      <SearchSources
        v-if="hasOtherSources"
        ref="searchSources"
        active="files"
        :disabled="opening"
        @choose="switchSource"
      />
      <header>
        <Search :size="17" />
        <input
          ref="input"
          v-model="query"
          maxlength="512"
          autofocus
          aria-label="Find file"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="quick-files"
          :aria-activedescendant="matches.length ? 'quick-file-' + selected : undefined"
          placeholder="File name or path  ·  :line:column"
          autocomplete="off"
          spellcheck="false"
          @keydown="onKey"
        />
        <button
          type="button"
          title="Refresh files"
          aria-label="Refresh files"
          :disabled="!!completedPath || (!parsed.query && !browse) || opening"
          @click="load"
        >
          <RefreshCw :size="14" />
        </button>
        <button type="button" aria-label="Close" @click="close"><X :size="16" /></button>
      </header>
      <div class="summary" role="status">
        <span :title="root">{{ label }}</span>
        <div v-if="!parsed.query" class="modes" role="group" aria-label="Show files">
          <button type="button" :aria-pressed="!browse" @click="setBrowse(false)">Recent files</button>
          <button type="button" :aria-pressed="browse" @click="setBrowse(true)">All files</button>
        </div>
        <span v-else-if="loading">Searching… {{ scanned.toLocaleString() }} checked</span>
        <span v-else
          >{{ count > matches.length ? "Top " + matches.length + " of " : "" }}{{ count.toLocaleString() }}
          {{ count === 1 ? "file" : "files" }}{{ partial ? " · Some folders skipped" : "" }}</span
        >
      </div>
      <div v-if="browse" class="pages" role="status">
        <span>{{ loading ? "Scanning…" : partial ? "Some folders skipped" : "Project files" }}</span>
        <button type="button" aria-label="Previous page" :disabled="pending || !offset" @click="pageBy(-1)">
          <ChevronLeft :size="15" />
        </button>
        <span
          >{{
            matches.length
              ? (offset + 1).toLocaleString() + "–" + (offset + matches.length).toLocaleString() + " of "
              : ""
          }}{{ count.toLocaleString() }}</span
        >
        <button
          type="button"
          aria-label="Next page"
          :disabled="pending || offset + pageSize >= count"
          @click="pageBy(1)"
        >
          <ChevronRight :size="15" />
        </button>
      </div>
      <div id="quick-files" ref="list" role="listbox" aria-label="Files" :aria-busy="loading || pending">
        <div
          v-for="(row, i) in rows"
          :id="'quick-file-' + i"
          :key="row.path"
          role="option"
          :aria-selected="selected === i"
          :title="row.path"
          @click="!pending && open(i)"
          @mousedown.prevent
        >
          <File :size="15" />
          <span class="filename"
            ><template v-for="(part, j) in row.name" :key="j"
              ><mark v-if="part.hit">{{ part.text }}</mark
              ><template v-else>{{ part.text }}</template></template
            ></span
          >
          <span class="folder"
            ><template v-for="(part, j) in row.folder" :key="j"
              ><mark v-if="part.hit">{{ part.text }}</mark
              ><template v-else>{{ part.text }}</template></template
            ></span
          >
          <CornerDownLeft v-if="selected === i" :size="13" />
        </div>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="!loading && !pending && !count">
        {{
          parsed.query
            ? "No matching files. Try a shorter name or part of the path."
            : browse
              ? "No files found in this project."
              : "Type to search or press ↓ to browse all files."
        }}
      </p>
      <div v-if="matches[selected]" class="selected-path-row">
        <div class="selected-path" :title="matches[selected].path">{{ matches[selected].path }}</div>
        <button
          type="button"
          class="copy-path"
          :aria-label="copied ? 'Path copied' : 'Copy selected path'"
          :title="copied ? 'Copied' : 'Copy selected path'"
          @mousedown.prevent
          @click="copySelectedPath"
        >
          <Check v-if="copied" :size="15" aria-hidden="true" />
          <ClipboardCopy v-else :size="15" aria-hidden="true" />
        </button>
      </div>
      <p v-if="copyError" class="copy-error" role="alert">{{ copyError }}</p>
      <footer>
        <span v-if="hasOtherSources" class="source-hint">Shift+Tab Next source</span>
        <span v-if="matches.length">↑ ↓ Navigate</span>
        <span v-if="matches.length && !completedPath">→ Complete path</span>
        <span v-if="completedPath && !parsed.line">Type a line number</span>
        <span v-if="matches.length"
          >↵ Open{{
            parsed.line ? " at line " + parsed.line + (parsed.column ? ", column " + parsed.column : "") : ""
          }}</span
        ><span>Esc Close</span>
      </footer>
    </section>
  </dialog>
</template>
<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { FILE_SEARCH_PAGE_SIZE as pageSize } from "../../../electron/shared/file-search.js";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  CornerDownLeft,
  File,
  RefreshCw,
  Search,
  X,
} from "@lucide/vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import SearchSources from "../common/SearchSources.vue";
import { parseFileQuery, quickOpenKey, searchSourcesKey, type FileMatch } from "../../app/quick-open.js";
import { ensureFilesTab } from "../../app/ensure-files-tab.js";
import { openPathInFilesTab } from "../../app/open-in-files-tab.js";
import { rlog } from "../../lib/renderer-log.js";
import { userFacingMessage } from "../../lib/error-message.js";

const props = defineProps<{ workspaceId: string; root: string; label: string; recent: string[] }>();
const emit = defineEmits<{ close: []; opened: [path: string] }>();
const openSearch = inject(quickOpenKey, null);
const sources = inject(searchSourcesKey, null);
const hasOtherSources = computed(() => (sources?.value.length ?? 0) > 1);
function switchSource(source: string) {
  if (source === "files") return input.value?.focus();
  if (!openSearch) return;
  close();
  openSearch(source);
}
const api = inject(apiKey);
const app = useAppStore();
const dialog = ref<HTMLDialogElement>();
const input = ref<HTMLInputElement>();
const list = ref<HTMLElement>();
const query = ref("");
const browse = ref(false);
const offset = ref(0);
const completedPath = ref("");
const parsed = computed(() => {
  if (!completedPath.value) return parseFileQuery(query.value);
  const suffix = query.value.slice(completedPath.value.length);
  const position = parseFileQuery(suffix.endsWith(":") ? suffix.slice(0, -1) : suffix);
  return { ...position, query: completedPath.value };
});
const matches = shallowRef<FileMatch[]>([]);
const selected = ref(0),
  count = ref(0);
const scanned = ref(0);
const loading = ref(false),
  pending = ref(false),
  partial = ref(false),
  opening = ref(false);
const error = ref("");
const copied = ref(false);
const copyError = ref("");
let session = "";
let pinned = "";
let id = 0;
let disposed = false;
let openFirst = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let copyTimer: ReturnType<typeof setTimeout> | undefined;

const selectedPath = computed(() => matches.value[selected.value]?.path);
watch(selectedPath, () => {
  copied.value = false;
  copyError.value = "";
});

async function copySelectedPath() {
  const path = selectedPath.value;
  if (!path) return;
  copyError.value = "";
  input.value?.focus();
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(path);
    } else {
      // The remote HTTP client can lack the Clipboard API. Keep the selection inside the modal.
      const field = document.createElement("textarea");
      field.value = path;
      field.style.cssText = "position:fixed;opacity:0";
      dialog.value?.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error("Could not copy the path.");
      } finally {
        field.remove();
        input.value?.focus();
      }
    }
    if (disposed || selectedPath.value !== path) return;
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied.value = false), 1800);
  } catch (reason) {
    if (disposed || selectedPath.value !== path) return;
    copied.value = false;
    copyError.value = userFacingMessage(reason, "Could not copy the path.");
  }
}

function parts(path: string, hits: Set<number>, from: number, end: number) {
  const result: { text: string; hit: boolean }[] = [];
  for (let i = from; i < end; i++) {
    const hit = hits.has(i);
    const prev = result.at(-1);
    if (prev && prev.hit === hit) prev.text += path[i];
    else result.push({ text: path[i], hit });
  }
  return result;
}
const rows = computed(() =>
  matches.value.map(({ path, hits }) => {
    const base = path.lastIndexOf("/") + 1;
    const marked = new Set(hits);
    return { path, name: parts(path, marked, base, path.length), folder: parts(path, marked, 0, base - 1) };
  }),
);
function close() {
  cancelSearch();
  dialog.value?.close();
  emit("close");
}
function fail(reason: unknown) {
  error.value = userFacingMessage(reason, "Could not find files.");
  rlog("error", "[quick-open] " + error.value);
  pending.value = false;
  openFirst = false;
}
function cancelSearch() {
  id++;
  clearTimeout(timer);
  if (session && api?.fileSearch) {
    api
      .fileSearch({ rootPath: props.root, session, action: "cancel" })
      .catch((e: unknown) => rlog("warn", "[quick-open] cancel failed", { error: String(e) }));
  }
  session = "";
  pending.value = loading.value = false;
  openFirst = false;
}
async function search(version: number) {
  try {
    if (!api?.fileSearch) throw new Error("Update the host to enable project file search.");
    const request = {
      rootPath: props.root,
      offset: offset.value,
      query: parsed.value.query,
      recent: [...props.recent],
    };
    while (!disposed && id === version) {
      const action = session ? "next" : "start";
      if (!session) session = crypto.randomUUID();
      const result = await api.fileSearch({ ...request, session, action });
      if (disposed || id !== version) return;
      if (result.expired) {
        session = "";
        // Preserve the requested page if a dormant search has to be restarted.
        continue;
      }
      if (browse.value && result.done && offset.value && offset.value >= result.count) {
        request.offset = offset.value = Math.max(0, Math.floor((result.count - 1) / pageSize) * pageSize);
        continue;
      }
      const rows = result.matches;
      // Preserve the keyboard selection while later batches change the order.
      if (pinned && !rows.some((row) => row.path === pinned)) {
        const previous = matches.value.find((row) => row.path === pinned);
        if (previous) rows.splice(Math.min(selected.value, rows.length), 0, previous);
      }
      matches.value = rows;
      selected.value = Math.max(
        0,
        rows.findIndex((row) => row.path === pinned),
      );
      scanned.value = result.scanned;
      loading.value = !result.done;
      pending.value = false;
      partial.value = result.partial;
      count.value = result.count;
      if (pinned) {
        await nextTick();
        list.value?.children[selected.value]?.scrollIntoView({ block: "nearest" });
      }
      if (result.done) {
        if (openFirst && rows.length) await open(0);
        openFirst = false;
        return;
      }
    }
  } catch (e) {
    if (version === id && !disposed) {
      cancelSearch();
      fail(e);
    }
  }
}
function schedule() {
  clearTimeout(timer);
  const version = ++id;
  pinned = "";
  openFirst = false;
  error.value = "";
  selected.value = scanned.value = 0;
  partial.value = false;
  if (list.value) list.value.scrollTop = 0;
  if (!parsed.value.query && !browse.value) {
    cancelSearch();
    matches.value = props.recent.map((path) => ({ path, hits: [] }));
    count.value = matches.value.length;
    return;
  }
  pending.value = loading.value = true;
  matches.value = [];
  count.value = 0;
  timer = setTimeout(() => void search(version), 65);
}
function setBrowse(value: boolean) {
  input.value?.focus();
  if (browse.value === value) return;
  browse.value = value;
  offset.value = 0;
  schedule();
}
function pageBy(direction: number) {
  if (pending.value || !browse.value) return;
  const next = offset.value + direction * pageSize;
  if (next < 0 || next >= count.value) return;
  offset.value = next;
  input.value?.focus();
  schedule();
}
function load() {
  offset.value = 0;
  cancelSearch();
  input.value?.focus();
  schedule();
}
watch(
  query,
  (value, previous) => {
    if (completedPath.value) {
      const prefix = completedPath.value + ":";
      if (value.startsWith(prefix)) {
        const coordinates = value.slice(prefix.length).split(":");
        if (coordinates.length <= 2 && coordinates.every((part) => /^\d*$/.test(part))) return;
      }
      completedPath.value = "";
    } else if (parseFileQuery(previous).query === parsed.value.query) return;
    browse.value = false;
    offset.value = 0;
    schedule();
  },
  { flush: "sync" },
);
async function open(index: number) {
  if (opening.value || disposed) return;
  if (pending.value || (loading.value && !matches.value.length)) {
    openFirst = true;
    return;
  }
  const row = matches.value[index];
  if (!row) return;
  cancelSearch();
  opening.value = true;
  try {
    await ensureFilesTab(props.workspaceId);
    if (disposed) return;
    const { line, column } = parsed.value;
    const result = await openPathInFilesTab(props.workspaceId, props.root.replace(/[\\/]+$/, "") + "/" + row.path, {
      line: line ?? 1,
      column,
    });
    if (result !== "opened") throw new Error("File unavailable. Refresh to update the list.");
    emit("opened", row.path);
    close();
    await nextTick();
    document.querySelector<HTMLElement>("[data-active-files] .file-editor .monaco-editor textarea")?.focus();
  } catch (e) {
    fail(e);
  } finally {
    opening.value = false;
  }
}
const searchSources = ref<InstanceType<typeof SearchSources> | null>(null);
async function onKey(event: KeyboardEvent) {
  if (searchSources.value?.cycle(event)) return;
  if (event.isComposing) return;
  const key = event.key;
  const field = input.value;
  const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
  if (plain && key === "ArrowDown" && !query.value && !browse.value && !matches.value.length) {
    event.preventDefault();
    setBrowse(true);
    return;
  }
  if (
    plain &&
    key === "ArrowRight" &&
    field &&
    field.selectionStart === query.value.length &&
    field.selectionEnd === query.value.length &&
    !pending.value &&
    !opening.value
  ) {
    const row = matches.value[selected.value];
    if (!row) return;
    if (completedPath.value) {
      if (!/^:\d+$/.test(query.value.slice(completedPath.value.length))) return;
      event.preventDefault();
      query.value += ":";
    } else {
      event.preventDefault();
      const { line, column } = parsed.value;
      cancelSearch();
      browse.value = false;
      offset.value = selected.value = 0;
      partial.value = false;
      error.value = "";
      matches.value = [row];
      count.value = 1;
      completedPath.value = row.path;
      query.value = row.path + ":" + (line ?? "") + (column ? ":" + column : "");
    }
    await nextTick();
    field.setSelectionRange(query.value.length, query.value.length);
    field.scrollLeft = field.scrollWidth;
    return;
  }
  if (browse.value && (key === "PageUp" || key === "PageDown")) {
    event.preventDefault();
    pageBy(key === "PageUp" ? -1 : 1);
    return;
  }
  if (key === "Enter") {
    event.preventDefault();
    await open(selected.value);
    return;
  }
  const delta = ({ ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 } as Record<string, number>)[key];
  if (!delta || pending.value || !matches.value.length) return;
  event.preventDefault();
  const length = matches.value.length;
  selected.value =
    Math.abs(delta) === 1
      ? (selected.value + delta + length) % length
      : Math.max(0, Math.min(length - 1, selected.value + delta));
  openFirst = false;
  pinned = matches.value[selected.value].path;
  await nextTick();
  list.value?.children[selected.value]?.scrollIntoView({ block: "nearest" });
}
watch(
  () => [app.activeWorkspace?.id, app.activeWorkspace?.cwd],
  () => {
    if (app.activeWorkspace?.id !== props.workspaceId || app.activeWorkspace?.cwd !== props.root) close();
  },
);
onMounted(() => {
  window.addEventListener("pagehide", close);
  dialog.value?.showModal();
  input.value?.focus();
  schedule();
});
onBeforeUnmount(() => {
  window.removeEventListener("pagehide", close);
  disposed = true;
  clearTimeout(copyTimer);
  cancelSearch();
  dialog.value?.close();
});
</script>
<style scoped>
dialog {
  position: fixed;
  inset: var(--search-top) 0 auto;
  margin: 0 auto;
  width: min(660px, 94vw);
  max-width: 94vw;
  max-height: var(--search-space);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-elevated, var(--bg));
  color: var(--text);
  box-shadow: 0 18px 70px #0006;
}
dialog::backdrop {
  background: #080b124d;
}
section {
  display: flex;
  flex-direction: column;
  max-height: calc(var(--search-space) - 2px);
}
header,
footer,
.summary,
[role="option"] {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
}
header {
  min-height: 48px;
  border-bottom: 1px solid var(--border);
}
input {
  flex: 1;
  min-width: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 15px;
  outline: none;
  border: none;
}
button {
  display: grid;
  place-items: center;
  background: none;
  border: 0;
  color: var(--muted);
  padding: 6px;
  border-radius: 4px;
  cursor: pointer;
}
button:hover,
[role="option"]:hover {
  background: var(--border);
}
.summary,
footer {
  font-size: 12px;
  color: var(--muted);
  min-height: 32px;
}
.summary {
  justify-content: space-between;
}
.modes,
.pages {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.modes {
  margin: 4px 0;
  background: var(--bg);
  border-radius: 6px;
  padding: 2px;
}
.modes button {
  font: inherit;
  padding: 5px 8px;
}
.modes button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--text);
  font-weight: 600;
}
.pages {
  padding: 0 10px 4px 14px;
  color: var(--muted);
  font-size: 12px;
  flex-wrap: wrap;
}
.pages span:first-child {
  margin-right: auto;
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
.summary span:first-child,
.folder,
.filename {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.summary span:last-child,
svg {
  flex-shrink: 0;
}
[role="listbox"] {
  overflow: auto;
  max-height: 52dvh;
  min-height: 0;
  padding: 0 6px;
}
[role="option"] {
  min-height: 34px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 14px;
  cursor: pointer;
}
[role="option"][aria-selected="true"] {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 2px 0 var(--accent);
}
.folder {
  color: var(--muted);
  font-size: 12px;
  flex: 1;
  min-width: 20%;
}
.filename {
  max-width: 65%;
  font-weight: 500;
}
mark {
  color: var(--accent);
  font-weight: 700;
  background: transparent;
}
.selected-path-row {
  display: flex;
  align-items: center;
  min-width: 0;
}
.selected-path {
  flex: 1;
  min-width: 0;
  padding: 7px 0 2px 14px;
  color: var(--muted);
  font: 12px/1.45 monospace;
  overflow-wrap: anywhere;
  max-height: 5em;
  overflow: auto;
}
.copy-path {
  flex: 0 0 auto;
  margin: 0 8px;
}
.copy-error {
  margin: 2px 14px 4px;
  color: var(--danger, #e66);
  font-size: 12px;
}
@media (max-width: 540px) {
  .source-hint {
    display: none;
  }
  input {
    font-size: 16px;
  }
  button {
    min-height: 40px;
  }
  [role="option"] {
    min-height: 44px;
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr) 14px;
    gap: 2px 8px;
    padding: 7px 9px;
  }
  .filename {
    max-width: 100%;
  }
  .folder {
    grid-row: 2;
    grid-column: 2;
  }
  .selected-path {
    font-size: 11px;
  }
  footer {
    flex-wrap: wrap;
  }
}
footer {
  flex-wrap: wrap;
  border-top: 1px solid var(--border);
  margin-top: 6px;
  gap: 18px;
}
p {
  padding: 10px 16px;
  color: var(--muted);
  font-size: 14px;
}
@media (pointer: coarse), (max-height: 440px) {
  footer {
    display: none;
  }
  input {
    font-size: 16px;
  }
  [role="listbox"]:has([role="option"]) {
    min-height: 44px;
  }
  [role="option"] {
    min-height: 44px;
  }
}
@media (max-height: 440px) {
  .selected-path-row {
    display: none;
  }
  header {
    min-height: 40px;
  }
  .summary:has(+ [role="listbox"]:not(:empty)) {
    display: none;
  }
}
</style>
