<template>
  <div class="file-preview">
    <div class="file-preview__header">
      <span class="file-preview__name">
        <span
          v-if="gitStatus"
          class="file-preview__status"
          :style="{ background: statusColor(gitStatus), color: '#fff' }"
          :title="statusTitle(gitStatus)"
        >
          {{ statusBadge(gitStatus) }} {{ statusLabel(gitStatus) }}
        </span>
        <span class="file-preview__filename">{{ entry.name }}</span>
      </span>
      <span class="file-preview__meta">{{ formatSize(entry.size) }} · {{ formatDate(entry.modifiedAt) }}</span>
      <div class="file-preview__actions">
        <div
          v-if="store.editMode && isMarkdown"
          class="file-preview__view-modes"
          role="group"
          aria-label="Markdown editor view"
        >
          <button
            type="button"
            class="button button--ghost file-preview__btn"
            :class="{ 'file-preview__btn--active': !markdownEditPreview }"
            :aria-pressed="!markdownEditPreview"
            title="Edit the Markdown source. Unsaved changes stay in the editor."
            @click="markdownEditPreview = false"
          >
            Edit
          </button>
          <button
            type="button"
            class="button button--ghost file-preview__btn"
            :class="{ 'file-preview__btn--active': markdownEditPreview }"
            :aria-pressed="markdownEditPreview"
            title="Render the current Markdown buffer, including unsaved changes."
            @click="markdownEditPreview = true"
          >
            Preview
          </button>
        </div>
        <div
          v-if="!store.editMode && preview?.kind === 'text' && isMarkdown"
          class="file-preview__view-modes"
          role="group"
          aria-label="Markdown view"
        >
          <button
            type="button"
            class="button button--ghost file-preview__btn"
            :class="{ 'file-preview__btn--active': markdownPreview }"
            :aria-pressed="markdownPreview"
            title="Render this Markdown file for reading."
            @click="markdownPreview = true"
          >
            Preview
          </button>
          <button
            type="button"
            class="button button--ghost file-preview__btn"
            :class="{ 'file-preview__btn--active': !markdownPreview }"
            :aria-pressed="!markdownPreview"
            title="Show the Markdown source as plain text."
            @click="markdownPreview = false"
          >
            Source
          </button>
        </div>
        <button
          v-if="gitStatus && entry?.kind === 'file'"
          type="button"
          class="button button--ghost file-preview__btn"
          title="Compare the saved working-tree version against HEAD or another Git source in the inline Monaco diff. Unsaved editor drafts are not included."
          @click="store.openDiff(entry as any)"
        >
          Diff
        </button>
        <button
          v-if="isEditable && !store.editMode"
          type="button"
          class="button button--ghost file-preview__btn"
          title="Switch this file into the inline editor — type changes, then Save or Discard changes. The file stays in the preview pane the whole time."
          @click="store.startEdit()"
        >
          Edit
        </button>
        <template v-if="store.editMode">
          <button
            type="button"
            class="button button--ghost file-preview__btn"
            aria-label="Column selection"
            :aria-pressed="store.columnSelection"
            :class="{ 'file-preview__btn--active': store.columnSelection }"
            :disabled="isMarkdown && markdownEditPreview"
            :title="
              isMarkdown && markdownEditPreview
                ? 'Column selection is available in the Edit view.'
                : 'Toggle rectangular selection. With this on, drag across lines to select a block.'
            "
            @click="store.columnSelection = !store.columnSelection"
          >
            <TextSelect class="file-preview__column-icon" :size="16" aria-hidden="true" />
            <span class="file-preview__column-label">Column selection</span>
          </button>
          <button
            type="button"
            class="button file-preview__btn file-preview__save"
            :disabled="!store.editDirty"
            title="Write the editor's contents back to disk. Disabled when there are no unsaved changes."
            @mousedown.prevent
            @click="store.saveEdit()"
          >
            Save
          </button>
        </template>
        <button
          v-if="store.editMode && store.editDirty"
          type="button"
          class="button button--ghost file-preview__btn"
          title="Discard unsaved changes and restore the last saved file contents in the editor."
          @click="store.discardEdit()"
        >
          Discard changes
        </button>
        <button
          v-if="!remote"
          type="button"
          class="button button--ghost file-preview__btn"
          :title="revealLabel"
          @click="$emit('open-in-explorer')"
        >
          Reveal
        </button>
      </div>
    </div>

    <div class="file-preview__body" :class="gitStatus ? `file-preview__body--git-${gitStatus}` : ''">
      <div v-if="store.editMode" class="file-preview__edit-stage">
        <FileEditor
          v-show="!markdownEditPreview || !isMarkdown"
          :key="entry.relativePath"
          class="file-preview__editor"
        />
        <MarkdownContent
          v-if="isMarkdown && markdownEditPreview"
          class="file-preview__markdown file-preview__markdown--edit"
          :text="store.editContent"
        />
      </div>

      <!-- Text preview -->
      <template v-else-if="preview?.kind === 'text'">
        <MarkdownContent v-if="isMarkdown && markdownPreview" class="file-preview__markdown" :text="preview.content" />
        <pre v-else class="file-preview__text">{{ preview.content }}</pre>
      </template>

      <!-- Image preview -->
      <template v-else-if="preview?.kind === 'image'">
        <img
          v-if="preview.imageSrc && !imageFailed"
          :key="preview.imageSrc"
          :src="preview.imageSrc"
          :alt="entry.name"
          class="file-preview__image"
          @error="imageFailed = true"
        />
        <div v-else class="file-preview__binary">Image preview unavailable</div>
      </template>

      <!-- Binary fallback -->
      <template v-else-if="preview?.kind === 'binary'">
        <div class="file-preview__binary">
          <p>Binary file · {{ formatSize(entry.size) }}</p>
          <button
            v-if="!remote"
            type="button"
            class="button button--ghost"
            :title="revealLabel"
            @click="$emit('open-in-explorer')"
          >
            {{ revealLabel }}
          </button>
        </div>
      </template>

      <!-- Empty file -->
      <template v-else-if="preview?.kind === 'empty'">
        <div class="file-preview__binary">
          <p>Empty file</p>
          <button
            v-if="isEditable"
            type="button"
            class="button button--ghost"
            title="Start typing into this empty file — Save when you're ready to write the contents to disk."
            @click="store.startEdit()"
          >
            Edit
          </button>
        </div>
      </template>

      <!-- Error -->
      <template v-else-if="preview?.kind === 'error'">
        <div class="file-preview__binary">
          <p>{{ preview.content }}</p>
        </div>
      </template>

      <!-- Loading -->
      <template v-else>
        <div class="file-preview__binary"><p>Loading preview...</p></div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { revealLabel } from "./file-shortcuts.js";
import { computed, inject, ref, watch } from "vue";
import { TextSelect } from "@lucide/vue";
import { apiKey } from "../../../types/keys.js";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import FileEditor from "./FileEditor.vue";
import { statusBadge, statusColor, statusLabel, statusTitle } from "./git-status-helpers.js";
import { formatSize } from "./file-format.js";
import MarkdownContent from "../azure/MarkdownContent.vue";
import { isMarkdownFile } from "../azure/markdown-renderer.js";

defineEmits<{ (e: "open-in-explorer"): void }>();

const store = useFileManagerStore();
const remote = inject(apiKey, null)?.isRemote;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const entry = computed<Record<string, any>>(() => store.selectedEntry || {});
const preview = computed(() => store.preview);
const imageFailed = ref(false);
watch(preview, () => {
  imageFailed.value = false;
});
const isMarkdown = computed(() => isMarkdownFile(entry.value?.name || ""));
const markdownPreview = ref(true);
const markdownEditPreview = ref(false);
watch(
  () => store.editorRevealPosition,
  (position) => {
    if (position) markdownEditPreview.value = false;
  },
);
watch(
  () => entry.value?.relativePath,
  () => {
    markdownPreview.value = true;
    markdownEditPreview.value = false;
  },
);
watch(
  () => store.editMode,
  (editing) => {
    if (editing) markdownEditPreview.value = false;
  },
);

const isEditable = computed(() => {
  const kind = preview.value?.kind;
  return kind === "text" || kind === "empty";
});

const gitStatus = computed(() => {
  if (!store.gitIsRepo) return null;
  const rel = entry.value?.relativePath as string | undefined;
  if (!rel) return null;
  return store.getStatusFor(rel)?.status || null;
});

function formatDate(iso: string) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleDateString() + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
</script>

<style scoped>
.file-preview {
  container: file-preview / inline-size;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.file-preview__header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  font-size: 12px;
  flex-wrap: wrap;
}

.file-preview__name {
  flex: 1 1 160px;
  min-width: 0;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.file-preview__filename {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-preview__status {
  flex: 0 0 auto;
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 3px;
  letter-spacing: 0.3px;
}

.file-preview__meta {
  color: var(--muted);
  font-size: 11px;
  flex-shrink: 0;
}

.file-preview__actions {
  margin-left: auto;
  display: flex;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: thin;
}

.file-preview__view-modes {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
}

.file-preview__btn {
  font-size: 11px !important;
  padding: 2px 8px !important;
  min-height: 32px;
  white-space: nowrap;
}

.file-preview__btn--active {
  color: var(--accent, #8ab4f8) !important;
  background: color-mix(in srgb, var(--accent, #8ab4f8) 14%, transparent) !important;
}

.file-preview__column-icon {
  display: none;
}

@media (max-width: 680px), (pointer: coarse) and (max-height: 500px) {
  .file-preview__save {
    order: -1;
  }

  .file-preview__column-label {
    display: none;
  }

  .file-preview__column-icon {
    display: block;
  }
}

@container file-preview (max-width: 480px) {
  .file-preview__header {
    gap: 4px 8px;
    padding: 6px 8px;
  }

  .file-preview__meta {
    display: none;
  }

  .file-preview__actions {
    flex: 1 0 100%;
    margin-left: 0;
  }

  .file-preview__btn {
    min-height: 36px;
  }
}

.file-preview__body {
  flex: 1;
  overflow: auto;
  min-height: 0;
  position: relative;
}

.file-preview__edit-stage {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: auto;
}

.file-preview__editor {
  flex: 1 1 auto;
  min-height: 0;
}

.file-preview__body--git-modified::before,
.file-preview__body--git-staged::before,
.file-preview__body--git-untracked::before,
.file-preview__body--git-conflict::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  pointer-events: none;
}

.file-preview__body--git-modified::before {
  background: var(--fm-status-modified, #d8a14b);
}
.file-preview__body--git-staged::before {
  background: var(--fm-status-staged, #6cb478);
}
.file-preview__body--git-untracked::before {
  background: var(--fm-status-untracked, #5e9bd6);
}
.file-preview__body--git-conflict::before {
  background: var(--fm-status-conflict, #e26b6b);
}

.file-preview__text {
  margin: 0;
  padding: 8px 12px;
  font-family: "Cascadia Code", "Fira Code", "JetBrains Mono", monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  tab-size: 2;
  color: var(--text);
}

.file-preview__markdown {
  display: block;
  padding: 10px 14px;
}

.file-preview__markdown--edit {
  flex: 1 0 auto;
}

.file-preview__image {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  display: block;
  margin: 8px auto;
}

.file-preview__binary {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  gap: 8px;
  color: var(--muted);
  font-size: 13px;
}

.file-preview__binary p {
  margin: 0;
}
</style>
