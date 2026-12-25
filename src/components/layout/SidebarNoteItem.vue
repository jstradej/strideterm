<template>
  <article
    class="sidebar-notes__note"
    :class="{
      'sidebar-notes__note--open': isOpen(section.collection, note),
      'sidebar-notes__note--popout': canPopout && note.revision > 0,
      'sidebar-notes__note--deletable': note.revision > 0,
      [`sidebar-notes__note--${note.color}`]: !!note.color,
    }"
  >
    <button
      v-if="canPopout && note.revision > 0"
      type="button"
      class="sidebar-notes__popout sidebar-notes__popout--note"
      aria-label="Open in a window"
      title="Open in a window"
      @click="popOutNote(section.collection, note)"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M6.5 3.5h-3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />
      </svg>
    </button>
    <button
      v-if="note.revision > 0"
      type="button"
      class="sidebar-notes__popout sidebar-notes__popout--note sidebar-notes__delete"
      aria-label="Delete note"
      title="Delete note"
      @click="confirmDeleteNote(section.collection, note)"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1l.5-8M7 7v4M9 7v4" />
      </svg>
    </button>
    <button
      class="sidebar-notes__note-title"
      type="button"
      :data-note-toggle="note.id"
      :aria-expanded="isOpen(section.collection, note)"
      :title="
        isOpen(section.collection, note)
          ? 'Collapse this note'
          : 'Open this note to read or edit it. Changes save automatically.'
      "
      @click="toggleEditor(section.collection, note)"
    >
      <svg class="sidebar-notes__chevron" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M6 4l4 4-4 4" />
      </svg>
      <span class="sidebar-notes__note-text">
        <span class="sidebar-notes__note-name">{{ titleOf(note.text) }}</span>
        <span v-if="!isOpen(section.collection, note) && previewOf(note.text)" class="sidebar-notes__note-preview">{{
          previewOf(note.text)
        }}</span>
      </span>
      <span v-if="ageOf(note)" class="sidebar-notes__age" :title="editedTitle(note)">{{ ageOf(note) }}</span>
      <span
        v-if="note.failed || note.text !== note.storedText"
        class="sidebar-notes__unsaved"
        :class="{ 'sidebar-notes__unsaved--failed': note.failed }"
        :title="
          note.failed ? 'Not saved — open the note to retry' : 'Unsaved changes — they save automatically in a moment'
        "
      ></span>
    </button>
    <div v-if="isOpen(section.collection, note)" class="sidebar-notes__editor">
      <textarea
        :data-note-editor="note.id"
        :aria-label="section.label + ' note text'"
        :value="note.text"
        :maxlength="SIDEBAR_NOTE_MAX_LENGTH"
        :readonly="note.pending === 'undo'"
        :placeholder="section.placeholder"
        :style="editorStyle('note')"
        @input="editNote(section.collection, note, ($event.target as HTMLTextAreaElement).value)"
        @blur="flushSave(section.collection, note)"
        @keydown.esc="closeEditor(section.collection, note, $event)"
      />
      <div
        class="sidebar-notes__grip"
        role="separator"
        tabindex="0"
        aria-orientation="horizontal"
        aria-label="Resize note editor"
        :aria-valuenow="editorHeight('note') ?? undefined"
        :aria-valuetext="editorHeight('note') === null ? 'Automatic' : undefined"
        title="Drag to resize, double-click to reset"
        @mousedown.prevent
        @pointerdown="startEditorResize"
        @pointermove="moveEditorResize('note', $event)"
        @pointerup="endEditorResize('note', $event)"
        @pointercancel="endEditorResize('note', $event)"
        @lostpointercapture="endEditorResize('note', $event)"
        @dblclick="setEditorHeight('note', null, true)"
        @keydown="resizeEditorWithKeyboard('note', $event)"
      ></div>
      <div v-if="note.failed" class="sidebar-notes__problem" role="alert">
        <span class="sidebar-notes__error">{{ note.error }}</span>
        <div class="sidebar-notes__problem-actions">
          <button type="button" @click="retry(section.collection, note)">Retry</button>
          <button v-if="!note.latest" type="button" @click="reviewLatest(section.collection, note)">
            Review latest
          </button>
        </div>
      </div>
      <div v-if="note.latest" class="sidebar-notes__recovery">
        <p>Latest saved text</p>
        <pre>{{ note.latest.text || "(Empty)" }}</pre>
        <div class="sidebar-notes__problem-actions">
          <button type="button" @click="resolveDraft(section.collection, note, false)">Use latest</button>
          <button v-if="note.failed === 'save'" type="button" @click="resolveDraft(section.collection, note, true)">
            Save my draft
          </button>
        </div>
      </div>
      <div class="sidebar-notes__editor-actions">
        <span
          v-if="noteStatus(note) === 'saving' || noteStatus(note) === 'undoing'"
          class="sidebar-notes__status"
          role="status"
          :aria-label="noteStatus(note) === 'undoing' ? 'Undoing…' : 'Saving…'"
        >
          <span class="sidebar-notes__spinner" aria-hidden="true"></span>
          {{ noteStatus(note) === "undoing" ? "Undoing…" : "Saving…" }}
        </span>
        <span v-else-if="noteStatus(note) === 'unsaved'" class="sidebar-notes__status" role="status">
          Unsaved changes
        </span>
        <span
          v-else-if="noteStatus(note) === 'saved'"
          class="sidebar-notes__status sidebar-notes__status--saved"
          role="status"
        >
          ✓ Saved
        </span>
        <span v-else-if="noteStatus(note) === 'new'" class="sidebar-notes__status">
          Saves automatically as you type
        </span>
        <span v-else class="sidebar-notes__status"></span>
        <button
          v-if="note.canUndo && !note.failed"
          type="button"
          class="sidebar-notes__link"
          :disabled="!!note.pending || note.text !== note.storedText"
          title="Restore the text this note had before its last save."
          @click="undo(section.collection, note)"
        >
          Undo last save
        </button>
        <button
          v-if="note.revision === 0 && !note.text.trim() && !note.pending"
          type="button"
          class="sidebar-notes__link"
          title="Remove this empty note."
          @click="discardEmpty(section.collection, note)"
        >
          Discard
        </button>
        <span v-if="note.revision > 0" class="sidebar-notes__colors" role="group" aria-label="Note colour">
          <button
            v-for="option in COLOR_OPTIONS"
            :key="option.label"
            type="button"
            class="sidebar-notes__swatch"
            :class="`sidebar-notes__swatch--${option.color ?? 'none'}`"
            :aria-label="option.label"
            :title="option.label"
            :aria-pressed="(note.color ?? null) === option.color"
            @click="setNoteColor(section.collection, note, option.color)"
          ></button>
        </span>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { SIDEBAR_NOTE_MAX_LENGTH, type SidebarNoteColor } from "../../../electron/shared/sidebar-notes.js";
import type { Collection, Draft, EditorKind, SidebarNoteSection, SidebarNoteView } from "./sidebar-notes-types.js";

const props = defineProps<{ note: Draft; section: SidebarNoteSection; canPopout: boolean; view: SidebarNoteView }>();
const { isOpen, titleOf, previewOf, ageOf, editedTitle, noteStatus, editorStyle, editorHeight, COLOR_OPTIONS } =
  props.view;
const emit = defineEmits<{
  popOutNote: [collection: Collection, note: Draft];
  confirmDeleteNote: [collection: Collection, note: Draft];
  toggleEditor: [collection: Collection, note: Draft];
  editNote: [collection: Collection, note: Draft, text: string];
  flushSave: [collection: Collection, note: Draft];
  closeEditor: [collection: Collection, note: Draft, event: KeyboardEvent];
  startEditorResize: [event: PointerEvent];
  moveEditorResize: [kind: EditorKind, event: PointerEvent];
  endEditorResize: [kind: EditorKind, event: PointerEvent];
  setEditorHeight: [kind: EditorKind, height: number | null, persist: boolean];
  resizeEditorWithKeyboard: [kind: EditorKind, event: KeyboardEvent];
  retry: [collection: Collection, note: Draft];
  reviewLatest: [collection: Collection, note: Draft];
  resolveDraft: [collection: Collection, note: Draft, saveDraft: boolean];
  undo: [collection: Collection, note: Draft];
  discardEmpty: [collection: Collection, note: Draft];
  setNoteColor: [collection: Collection, note: Draft, color: SidebarNoteColor | null];
}>();
const popOutNote = (collection: Collection, note: Draft) => emit("popOutNote", collection, note);
const confirmDeleteNote = (collection: Collection, note: Draft) => emit("confirmDeleteNote", collection, note);
const toggleEditor = (collection: Collection, note: Draft) => emit("toggleEditor", collection, note);
const editNote = (collection: Collection, note: Draft, text: string) => emit("editNote", collection, note, text);
const flushSave = (collection: Collection, note: Draft) => emit("flushSave", collection, note);
const closeEditor = (collection: Collection, note: Draft, event: KeyboardEvent) =>
  emit("closeEditor", collection, note, event);
const startEditorResize = (event: PointerEvent) => emit("startEditorResize", event);
const moveEditorResize = (kind: EditorKind, event: PointerEvent) => emit("moveEditorResize", kind, event);
const endEditorResize = (kind: EditorKind, event: PointerEvent) => emit("endEditorResize", kind, event);
const setEditorHeight = (kind: EditorKind, height: number | null, persist: boolean) =>
  emit("setEditorHeight", kind, height, persist);
const resizeEditorWithKeyboard = (kind: EditorKind, event: KeyboardEvent) =>
  emit("resizeEditorWithKeyboard", kind, event);
const retry = (collection: Collection, note: Draft) => emit("retry", collection, note);
const reviewLatest = (collection: Collection, note: Draft) => emit("reviewLatest", collection, note);
const resolveDraft = (collection: Collection, note: Draft, saveDraft: boolean) =>
  emit("resolveDraft", collection, note, saveDraft);
const undo = (collection: Collection, note: Draft) => emit("undo", collection, note);
const discardEmpty = (collection: Collection, note: Draft) => emit("discardEmpty", collection, note);
const setNoteColor = (collection: Collection, note: Draft, color: SidebarNoteColor | null) =>
  emit("setNoteColor", collection, note, color);
</script>

<style scoped src="./sidebar-notes-panel.css"></style>

<style scoped>
.sidebar-notes__note {
  position: relative;
  border-left: 2px solid transparent;
}
.sidebar-notes__note--popout .sidebar-notes__note-title {
  padding-right: 32px;
}
.sidebar-notes__popout--note {
  position: absolute;
  top: 3px;
  right: 6px;
  z-index: 1;
}
.sidebar-notes__note--deletable .sidebar-notes__note-title {
  padding-right: 32px;
}
.sidebar-notes__note--popout.sidebar-notes__note--deletable .sidebar-notes__note-title {
  padding-right: 58px;
}
.sidebar-notes__note--popout .sidebar-notes__delete {
  right: 30px;
}
.sidebar-notes__delete:hover {
  color: var(--danger, var(--text));
}
.sidebar-notes__note--open {
  border-left-color: var(--notes-section-accent);
  background: rgba(var(--tint), 0.04);
}
.sidebar-notes__note--green {
  --note-color: var(--success);
}
.sidebar-notes__note--orange {
  --note-color: var(--status-running, #ffa424);
}
.sidebar-notes__note--red {
  --note-color: var(--danger);
}
.sidebar-notes__note--green,
.sidebar-notes__note--orange,
.sidebar-notes__note--red {
  border-left: 3px solid var(--note-color);
  background: color-mix(in srgb, var(--note-color) 12%, transparent);
}
.sidebar-notes__colors {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
}
.sidebar-notes__swatch {
  box-sizing: border-box;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 1px solid var(--muted);
  border-radius: 50%;
  background: transparent;
}
.sidebar-notes__swatch--green {
  border-color: var(--success);
  background: var(--success);
}
.sidebar-notes__swatch--orange {
  border-color: var(--status-running, #ffa424);
  background: var(--status-running, #ffa424);
}
.sidebar-notes__swatch--red {
  border-color: var(--danger);
  background: var(--danger);
}
.sidebar-notes__swatch[aria-pressed="true"] {
  box-shadow:
    0 0 0 2px var(--base-fill, transparent),
    0 0 0 3.5px var(--text);
}
.sidebar-notes__note-title {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  width: 100%;
  padding: 6px 10px 6px 6px;
  border: 0;
  border-radius: 0;
  font-size: 12px;
  text-align: left;
}
.sidebar-notes__note + .sidebar-notes__note .sidebar-notes__note-title {
  border-top: 1px solid rgba(var(--tint), 0.06);
}
.sidebar-notes__note-title[aria-expanded="true"] .sidebar-notes__chevron {
  transform: rotate(90deg);
}
.sidebar-notes__note-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.sidebar-notes__note-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sidebar-notes__note-preview {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  line-height: 1.45;
  overflow-wrap: anywhere;
  white-space: pre-line;
}
.sidebar-notes__note-name {
  font-weight: 500;
}
.sidebar-notes__note-title[aria-expanded="true"] .sidebar-notes__note-name {
  color: var(--muted);
  font-weight: 400;
}
.sidebar-notes__note-preview {
  color: var(--muted);
  font-size: 11px;
}
.sidebar-notes__unsaved {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--muted);
}
.sidebar-notes__unsaved--failed {
  background: var(--danger);
}
.sidebar-notes__editor {
  padding: 0 10px 8px 24px;
}
.sidebar-notes__editor textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: 110px;
  max-height: var(--notes-editor-max);
  resize: none;
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--base-fill);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  scrollbar-width: thin;
}
.sidebar-notes__editor textarea:focus {
  border-color: var(--accent, var(--text));
  outline: none;
}
</style>
