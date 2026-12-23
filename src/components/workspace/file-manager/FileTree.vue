<template>
  <div ref="tree" class="file-tree" role="tree" aria-label="Workspace files">
    <div class="file-tree__root">
      <span class="file-tree__root-icon">▣</span>
      <strong>{{ rootName }}</strong>
      <span class="file-tree__root-path" :title="store.rootPath">{{ store.rootPath }}</span>
      <button
        class="file-tree__collapse"
        type="button"
        aria-label="Collapse all folders"
        title="Collapse all folders"
        @click="store.collapseAllFolders()"
      >
        <ChevronsDownUp :size="15" aria-hidden="true" />
      </button>
    </div>
    <FileTreeNode
      v-for="child in visibleChildren"
      :key="child.entry.relativePath"
      :node="child"
      :depth="0"
      :editor-layout="editorLayout"
      @select-file="$emit('select-file', $event)"
      @navigate-directory="$emit('navigate-directory', $event)"
    />
    <div v-if="!visibleChildren.length" class="file-tree__empty">
      {{ emptyMessage }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { ChevronsDownUp } from "@lucide/vue";
import { computed, watch, ref, nextTick } from "vue";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import FileTreeNode from "./FileTreeNode.vue";
import { normalizeTreeFilter, visibleTreeChildren } from "./tree-filter.js";

const props = withDefaults(defineProps<{ editorLayout?: boolean }>(), { editorLayout: false });
defineEmits<{
  (event: "select-file", entry: { name: string; relativePath: string; kind: string }): void;
  (event: "navigate-directory", entry: { name: string; relativePath: string; kind: string }): void;
}>();
const store = useFileManagerStore();
const tree = ref<HTMLElement>();
watch(
  [() => store.selectedEntry, () => props.editorLayout],
  async ([entry, editor]) => {
    if (!editor || entry?.kind !== "file") return;
    await store.revealTreeFile(entry);
    await nextTick();
    if (store.selectedEntry === entry)
      tree.value
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  },
  { immediate: true },
);
const rootName = computed(() => store.rootPath.split(/[/\\]/).filter(Boolean).at(-1) || "Workspace");

const rootChildren = computed(() => {
  const root = store.treeNodes.get("");
  return root?.children || [];
});
const visibleChildren = computed(() =>
  visibleTreeChildren(
    rootChildren.value,
    {
      filter: normalizeTreeFilter(store.filterText),
      editorLayout: props.editorLayout,
      treeNodes: store.treeNodes,
    },
    false,
  ),
);
const emptyMessage = computed(() => {
  if (store.filterText) return props.editorLayout ? "No matching files" : "No matching folders";
  return props.editorLayout ? "This folder is empty" : "No folders";
});
</script>

<style scoped>
.file-tree {
  font-size: 13px;
  user-select: none;
}

.file-tree__root {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 29px;
  padding: 0 9px 0 10px;
  margin-bottom: 3px;
  color: var(--text);
  font-size: 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border), transparent 25%);
}

.file-tree__root strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-tree__root-icon {
  color: var(--accent);
  font-size: 13px;
}

.file-tree__root-path {
  overflow: hidden;
  margin-left: auto;
  color: var(--muted);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-tree__collapse {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 3px;
  border: 0;
  border-radius: 4px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}
.file-tree__collapse:hover,
.file-tree__collapse:focus-visible {
  color: var(--text);
  background: var(--surface-hover, color-mix(in srgb, var(--text), transparent 92%));
}
@media (any-pointer: coarse) {
  .file-tree__collapse {
    width: 40px;
    height: 40px;
  }
}
.file-tree__empty {
  padding: 12px;
  color: var(--muted);
  font-size: 11px;
  text-align: center;
}
</style>
