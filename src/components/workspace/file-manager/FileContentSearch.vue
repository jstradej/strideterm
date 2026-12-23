<template>
  <button
    v-if="contentSearchAvailable"
    type="button"
    class="fc__content-search-open"
    title="Search file contents in workspace"
    aria-label="Search contents"
    @click="openContentSearch"
  >
    <SearchCode :size="15" aria-hidden="true" />
  </button>
  <dialog
    ref="dialog"
    v-if="contentSearchOpen"
    @keydown.stop
    @cancel.prevent="closeContentSearch"
    class="fc__content-search"
    role="dialog"
    aria-label="Search file contents"
  >
    <header>
      <strong>Search file contents</strong><button type="button" @click="closeContentSearch">Close</button>
    </header>
    <form @submit.prevent="runContentSearch">
      <input
        v-model="contentQuery"
        autofocus
        maxlength="512"
        aria-label="Text to find"
        placeholder="Text or regular expression"
      />
      <input
        v-model="contentGlob"
        maxlength="256"
        aria-label="Filename or glob filter"
        placeholder="Filename / glob (optional)"
      />
      <label><input v-model="contentRegex" type="checkbox" /> Regex</label>
      <label><input v-model="contentCaseSensitive" type="checkbox" /> Match case</label>
      <button type="submit" :disabled="contentSearching || !contentQuery">Search</button>
    </form>
    <p v-if="contentError" role="alert">{{ contentError }}</p>
    <p v-else-if="contentSearching" role="status">Searching…</p>
    <p v-else-if="contentMatches.length === 0 && contentSearched && !contentPartial">No matches found.</p>
    <div v-for="[file, matches] in contentGroups" :key="file" class="fc__content-file">
      <strong>{{ file }}</strong>
      <button v-for="match in matches" :key="match.line" type="button" @click="openContentMatch(match)">
        <span>{{ match.line }}</span> {{ match.preview }}
      </button>
    </div>
    <small v-if="contentPartial"
      >Partial results. Search stops after 500 matches or 30 seconds and skips oversized lines.</small
    >
  </dialog>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { SearchCode } from "@lucide/vue";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { isPeerWindow } from "../../../window-backend.js";
const store = useFileManagerStore();
const appStore = useAppStore();
const notifications = useNotificationStore();
const dialog = ref<HTMLDialogElement | null>(null);
onBeforeUnmount(() => contentSearchToken++);
const contentSearchOpen = ref(false);
const contentQuery = ref("");
const contentGlob = ref("");
const contentRegex = ref(false);
const contentCaseSensitive = ref(false);
const contentSearching = ref(false);
const contentSearched = ref(false);
const contentError = ref("");
const contentMatches = ref<Array<{ path: string; line: number; preview: string }>>([]);
const contentPartial = ref(false);
let contentSearchToken = 0;
const contentSearchAvailable = computed(() => {
  const api = appStore.getApi();
  return (
    !appStore.isRemoteTransport &&
    !isPeerWindow() &&
    !api?.isRemote &&
    !!store.rootPath &&
    !appStore.activeWorkspace?.sandboxEnabled &&
    typeof api?.fileContentSearch === "function"
  );
});
const contentGroups = computed(() => {
  const grouped = new Map<string, typeof contentMatches.value>();
  for (const match of contentMatches.value) {
    const group = grouped.get(match.path);
    if (group) group.push(match);
    else grouped.set(match.path, [match]);
  }
  return [...grouped.entries()];
});
function clearContentSearch() {
  contentSearchToken++;
  contentSearching.value = false;
  contentSearched.value = false;
  contentError.value = "";
  contentMatches.value = [];
  contentPartial.value = false;
}
async function openContentSearch() {
  clearContentSearch();
  contentSearchOpen.value = true;
  await nextTick();
  dialog.value?.showModal();
}
function closeContentSearch() {
  dialog.value?.close();
  contentSearchOpen.value = false;
  clearContentSearch();
}
watch(
  () => store.rootPath,
  () => {
    closeContentSearch();
    contentQuery.value = "";
    contentGlob.value = "";
  },
);
async function runContentSearch() {
  if (!contentSearchAvailable.value) return;
  const token = ++contentSearchToken;
  contentMatches.value = [];
  contentPartial.value = false;
  contentSearching.value = true;
  contentSearched.value = false;
  contentError.value = "";
  try {
    const result = await appStore.getApi()!.fileContentSearch!({
      rootPath: store.rootPath,
      query: contentQuery.value,
      glob: contentGlob.value,
      regex: contentRegex.value,
      caseSensitive: contentCaseSensitive.value,
    });
    if (token !== contentSearchToken) return;
    contentMatches.value = result.matches;
    contentPartial.value = result.partial;
  } catch (error) {
    if (token !== contentSearchToken) return;
    contentError.value = (error as Error).message || "Search failed";
    notifications.showError("File content search failed", contentError.value);
  } finally {
    if (token === contentSearchToken) {
      contentSearching.value = false;
      contentSearched.value = true;
    }
  }
}
async function openContentMatch(match: { path: string; line: number }) {
  const separator = store.rootPath.includes("\\") ? "\\" : "/";
  const absolute = store.rootPath.replace(/[\\/]$/, "") + separator + match.path.replace(/[\\/]/g, separator);
  try {
    if (await store.openFileAbsPath(absolute, { line: match.line })) closeContentSearch();
    else if (contentSearchOpen.value)
      notifications.showError("Could not open search result", new Error("The file is no longer available."));
  } catch (error) {
    notifications.showError("Could not open search result", (error as Error).message || String(error));
  }
}
</script>
<style scoped>
.fc__content-search {
  width: min(840px, 92vw);
  max-height: 80vh;
  margin: auto;
  overflow: auto;
  padding: 1rem;
  border: 1px solid var(--border-color, #666);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text, inherit);
  box-shadow: 0 8px 32px #0008;
}
.fc__content-search-open {
  display: inline-flex;
  padding: 3px 8px;
  border: 1px solid transparent;
  background: none;
  color: var(--muted);
  cursor: pointer;
  border-radius: 4px;
}
.fc__content-search input,
.fc__content-search button {
  color: var(--text, inherit);
  background: var(--panel);
  border-color: var(--border, #666);
}
.fc__content-search header,
.fc__content-search form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.8rem;
}
.fc__content-search header strong {
  flex: 1;
}
.fc__content-search input:not([type="checkbox"]) {
  min-width: 10rem;
  flex: 1;
}
.fc__content-file {
  display: grid;
  gap: 0.25rem;
  margin: 0.7rem 0;
}
.fc__content-file > strong {
  font-family: var(--font-mono, monospace);
}
.fc__content-file button {
  text-align: left;
  overflow-wrap: anywhere;
}
.fc__content-file button span {
  opacity: 0.7;
  margin-right: 0.5rem;
}
@media (max-width: 650px) {
  .fc__content-search {
    padding: 0.65rem;
  }
  .fc__content-search form {
    align-items: stretch;
    flex-direction: column;
  }
  .fc__content-search input:not([type="checkbox"]) {
    min-width: 0;
    width: 100%;
  }
}
.fc__content-search-open:hover {
  background: var(--border);
  color: var(--text);
}
.fc__content-search::backdrop {
  background: #0006;
}
.fc__content-file button:hover {
  background: var(--border);
}
.fc__content-search button,
.fc__content-search input {
  font: inherit;
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 5px 8px;
}
.fc__content-search button {
  cursor: pointer;
}
</style>
