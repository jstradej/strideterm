<template>
  <div class="file-editor">
    <MonacoEditor
      :model-value="store.editContent"
      :language="language"
      :column-selection="store.columnSelection"
      :auto-focus="store.focusNextEditor"
      :reveal-position="store.editorRevealPosition"
      :focus-on-reveal="store.layoutMode !== 'browser'"
      :copy-line-link="copyLineLink"
      @update:model-value="onChange"
      @save="store.saveEdit()"
      @ready="onEditorReady"
      @position-change="store.setActiveEditorCursor"
      @revealed="store.editorRevealPosition = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { guessLanguageFromPath } from "./language-map.js";

const MonacoEditor = defineAsyncComponent(() => import("../../shared/MonacoEditor.vue"));

const store = useFileManagerStore();

const language = computed(() =>
  guessLanguageFromPath(store.selectedEntry?.name || store.selectedEntry?.relativePath || ""),
);

async function copyLineLink(first: number, last: number) {
  const relativePath = store.selectedEntry?.relativePath;
  if (!relativePath) return;
  const notifications = useNotificationStore();
  try {
    const path = relativePath.replaceAll("\\", "/");
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
    const reference = path + "#L" + first + (last > first ? "-L" + last : "");
    const quote = /[\s'()]/.test(path) || !/[^/]+\.[a-z][a-z0-9]{0,9}$/i.test(path);
    await navigator.clipboard.writeText(quote ? '"' + reference + '"' : reference);
    notifications.pushEphemeralToast({ title: "Copied file reference", body: "", durationMs: 1600 });
  } catch (error) {
    notifications.showError("Could not copy file reference", error);
  }
}

function onChange(value: string) {
  if (value === store.editContent) return;
  store.editContent = value;
  store.editDirty = true;
}

function onEditorReady() {
  if (store.focusNextEditor) store.focusNextEditor = false;
}
</script>

<style scoped>
.file-editor {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.file-editor :deep(.monaco-editor-container) {
  flex: 1;
  min-height: 0;
  border: none;
  border-radius: 0;
}
</style>
