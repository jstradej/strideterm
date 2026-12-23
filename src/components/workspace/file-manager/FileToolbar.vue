<template>
  <div class="file-toolbar">
    <button
      type="button"
      class="file-toolbar__btn"
      :title="
        layoutMode === 'commander'
          ? 'Create a file in the active panel and open it for editing (Shift+F4)'
          : `Create and edit a file in this folder (${fileShortcut('N')})`
      "
      aria-label="+ File"
      @click="$emit('create-file')"
    >
      <FilePlus :size="14" aria-hidden="true" /> File
    </button>
    <button
      type="button"
      class="file-toolbar__btn"
      :title="
        layoutMode === 'commander'
          ? `Create a folder in the active panel (${newFolderKeys})`
          : 'Create a folder in the current directory'
      "
      aria-label="+ Folder"
      @click="$emit('create-dir')"
    >
      <FolderPlus :size="14" aria-hidden="true" /> Folder
    </button>
    <button
      v-if="showUpload"
      type="button"
      class="file-toolbar__btn"
      :disabled="uploadDisabled"
      title="Choose files to upload to the active folder or drop them onto a folder. Existing files are kept."
      @click="$emit('upload')"
    >
      <Upload :size="14" aria-hidden="true" /> Upload
    </button>
    <button
      type="button"
      class="file-toolbar__btn"
      :title="
        layoutMode === 'commander' ? `Refresh both panels (${fileShortcut('R')})` : 'Refresh the current folder (F5)'
      "
      aria-label="Refresh"
      @click="$emit('refresh')"
    >
      <RefreshCw :size="14" aria-hidden="true" />
    </button>

    <button
      v-if="quickOpen"
      type="button"
      class="file-toolbar__btn"
      title="Find file in project (press Ctrl twice)"
      aria-label="Find file in project"
      @click="quickOpen()"
    >
      <Search :size="14" aria-hidden="true" />
    </button>
    <slot name="content-search" />
    <div class="file-toolbar__search">
      <input
        ref="filterInput"
        type="search"
        :value="filterText"
        placeholder="Filter…"
        :title="
          layoutMode === 'commander'
            ? `Filter the active panel by name (${fileShortcut('F')}). Escape clears the filter and returns focus to the list.`
            : `Filter the file list and expanded folders by name (${fileShortcut('F')}). Escape clears the filter and returns focus to the list.`
        "
        class="file-toolbar__search-input"
        @input="$emit('filter', ($event.target as HTMLInputElement).value)"
        @focus="$emit('filter-focus', $event.relatedTarget)"
        @keydown.escape="onFilterEscape"
      />
    </div>

    <span
      v-if="gitIsRepo"
      class="file-toolbar__legend"
      :title="`Git status legend for this directory. M = modified, S = staged, U = untracked. ${dirtyCount} file${dirtyCount === 1 ? '' : 's'} currently dirty.`"
    >
      <span class="file-toolbar__legend-item" :style="{ color: 'var(--fm-status-modified, #d8a14b)' }">M</span>
      <span class="file-toolbar__legend-item" :style="{ color: 'var(--fm-status-staged, #6cb478)' }">S</span>
      <span class="file-toolbar__legend-item" :style="{ color: 'var(--fm-status-untracked, #5e9bd6)' }">U</span>
      <span v-if="dirtyCount" class="file-toolbar__count">{{ dirtyCount }} dirty</span>
      <span v-else class="file-toolbar__count file-toolbar__count--clean">clean</span>
    </span>

    <div class="file-toolbar__spacer"></div>

    <button
      type="button"
      class="file-toolbar__btn file-toolbar__btn--utility"
      :class="{ 'file-toolbar__btn--active': showHidden }"
      :title="
        showHidden
          ? 'Hide files and folders that start with a dot (.git, .env, …) — they will be filtered out of the listing.'
          : 'Show files and folders that start with a dot (.git, .env, …) — currently hidden.'
      "
      aria-label="Toggle hidden files"
      @click="$emit('toggle-hidden')"
    >
      <Regex :size="14" aria-hidden="true" />
    </button>
    <button
      v-if="layoutMode === 'browser'"
      type="button"
      class="file-toolbar__btn file-toolbar__btn--utility"
      :title="
        viewMode === 'list'
          ? 'Switch the file list to grid view — large icons in a wrap layout, easier for quick visual scanning of media folders.'
          : 'Switch the file list back to list view — one entry per row with name, size, and git status, easier to read and filter.'
      "
      @click="$emit('toggle-view')"
    >
      <component :is="viewMode === 'list' ? LayoutGrid : List" :size="14" aria-hidden="true" />
    </button>
    <div class="file-toolbar__layouts" role="group" aria-label="File manager layout">
      <button
        v-for="option in layoutOptions"
        :key="option.mode"
        type="button"
        class="file-toolbar__btn file-toolbar__btn--utility"
        :class="{ 'file-toolbar__btn--active': layoutMode === option.mode }"
        :title="option.title"
        :aria-label="option.label"
        :aria-pressed="layoutMode === option.mode"
        @click="$emit('set-layout', option.mode)"
      >
        <component :is="option.icon" :size="14" aria-hidden="true" /><span
          v-if="option.mode === 'commander'"
          class="file-toolbar__commander"
        >
          Commander</span
        >
      </button>
      <button
        v-if="openWindow"
        type="button"
        class="file-toolbar__btn file-toolbar__btn--utility"
        aria-label="Open Commander in New Window"
        :title="`Open Commander in a separate window for this workspace (${fileShortcut('Alt+J')})`"
        @click="openWindow"
      >
        <ExternalLink :size="14" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { fileShortcut, newFolderKeys } from "./file-shortcuts.js";
import { inject, ref } from "vue";
import {
  Search,
  ExternalLink,
  FilePlus,
  FolderPlus,
  Upload,
  RefreshCw,
  LayoutGrid,
  List,
  PanelLeft,
  Columns2,
  FilePenLine,
  Regex,
} from "@lucide/vue";
import { commanderWindowKey } from "../../../app/open-commander.js";
import { quickOpenKey } from "../../../app/quick-open.js";
const quickOpen = inject(quickOpenKey, null);
const openWindow = inject(commanderWindowKey, null);
const filterInput = ref<HTMLInputElement | null>(null);
function focusFilter() {
  filterInput.value?.focus();
  filterInput.value?.select();
}
defineExpose({ focusFilter });

type LayoutMode = "editor" | "browser" | "commander";

const layoutOptions: { mode: LayoutMode; icon: typeof Columns2; label: string; title: string }[] = [
  {
    mode: "editor",
    icon: FilePenLine,
    label: "Editor layout",
    title: "Explorer tree and tabbed editor.",
  },
  {
    mode: "browser",
    icon: PanelLeft,
    label: "Browser layout",
    title: "Folder tree, file list and a preview.",
  },
  {
    mode: "commander",
    icon: Columns2,
    label: "Commander layout",
    title: "Browse two folders side by side. Tab switches panels.",
  },
];

withDefaults(
  defineProps<{
    showHidden?: boolean;
    showUpload?: boolean;
    uploadDisabled?: boolean;
    viewMode?: string;
    filterText?: string;
    gitIsRepo?: boolean;
    dirtyCount?: number;
    layoutMode?: LayoutMode;
  }>(),
  { showHidden: false, viewMode: "list", filterText: "", gitIsRepo: false, dirtyCount: 0 },
);
const emit = defineEmits<{
  (e: "create-file"): void;
  (e: "upload"): void;
  (e: "create-dir"): void;
  (e: "refresh"): void;
  (e: "toggle-hidden"): void;
  (e: "toggle-view"): void;
  (e: "set-layout", mode: LayoutMode): void;
  (e: "filter", value: string): void;
  (e: "filter-focus", previous: EventTarget | null): void;
  (e: "filter-escape"): void;
}>();

function onFilterEscape(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  emit("filter", "");
  emit("filter-escape");
}
</script>

<style scoped>
.file-toolbar {
  container: file-toolbar / inline-size;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.file-toolbar__btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: none;
  border: 1px solid transparent;
  color: var(--muted);
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}

.file-toolbar__btn:hover {
  background: var(--border);
  color: var(--text);
}

.file-toolbar__btn--active {
  color: var(--accent);
}

.file-toolbar__search {
  display: flex;
  align-items: center;
  margin-left: 4px;
}

.file-toolbar__search-input {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 3px 8px;
  color: var(--text);
  font-size: 12px;
  width: 140px;
  outline: none;
}

.file-toolbar__search-input:focus {
  border-color: var(--accent);
}

.file-toolbar__legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 6px;
  font-size: 11px;
}

.file-toolbar__legend-item {
  font-weight: 700;
}

.file-toolbar__count {
  color: var(--muted);
  font-size: 11px;
  margin-left: 4px;
}

.file-toolbar__count--clean {
  color: var(--fm-status-staged, #6cb478);
}

.file-toolbar__spacer {
  flex: 1;
}

.file-toolbar__layouts {
  display: inline-flex;
  gap: 2px;
}

@container file-toolbar (max-width: 720px) {
  .file-toolbar__commander {
    display: none;
  }
}
@container file-toolbar (max-width: 560px) {
  .file-toolbar__btn {
    min-width: 36px;
    min-height: 36px;
    padding: 5px 9px;
  }

  .file-toolbar__search {
    order: 1;
    flex: 1 0 100%;
    margin: 0;
  }

  .file-toolbar__search-input {
    width: 100%;
    min-height: 36px;
  }

  .file-toolbar__legend {
    order: 2;
    flex: 1 1 auto;
    min-width: 100px;
    margin-left: 0;
  }

  .file-toolbar__spacer {
    display: none;
  }

  .file-toolbar__btn--utility,
  .file-toolbar__layouts {
    order: 2;
  }
}
</style>
