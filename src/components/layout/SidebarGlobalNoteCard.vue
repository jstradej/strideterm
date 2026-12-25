<template>
  <div
    class="sidebar-notes__tab-note sidebar-notes__installation"
    :class="{ 'sidebar-notes__tab-note--editing': entry.card.editing }"
    :data-host-note="entry.card.hostId || undefined"
    @focusout="leaveCard(entry.card, $event)"
  >
    <div class="sidebar-notes__tab-heading">
      <span class="sidebar-notes__tab-title" :title="cardOrigin(entry.card)">{{ cardOrigin(entry.card) }}</span>
      <span
        v-if="entry.card.current && ageOf(entry.card.current.draft)"
        class="sidebar-notes__age"
        :title="editedTitle(entry.card.current.draft)"
        >{{ ageOf(entry.card.current.draft) }}</span
      >
      <button
        v-if="canPopout && entry.card.current"
        type="button"
        class="sidebar-notes__popout"
        aria-label="Open in a window"
        title="Open in a window"
        @click="popOutCard(entry.card)"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M6.5 3.5h-3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />
        </svg>
      </button>
    </div>
    <div v-if="entry.card.loadError" class="sidebar-notes__problem" role="alert">
      <span class="sidebar-notes__error">{{ entry.card.loadError }}</span>
      <div class="sidebar-notes__problem-actions">
        <button type="button" @click="loadCard(entry.card)">Retry</button>
      </div>
    </div>
    <p v-else-if="entry.card.unsupported" class="sidebar-notes__hint">{{ entry.card.unsupported }}</p>
    <p v-else-if="!entry.card.current" class="sidebar-notes__hint">Loading…</p>
    <template v-if="entry.card.current">
      <textarea
        v-if="entry.card.editing"
        data-installation-editor
        aria-label="Global note text"
        :value="entry.card.current.draft.text"
        :maxlength="SIDEBAR_NOTE_MAX_LENGTH"
        :readonly="entry.card.current.draft.pending === 'undo'"
        placeholder="A note for every profile of this installation…"
        :style="editorStyle('installation')"
        @input="editCard(entry.card, ($event.target as HTMLTextAreaElement).value)"
        @keydown.esc="escapeCard(entry.card, $event)"
      />
      <div
        v-if="entry.card.editing"
        class="sidebar-notes__grip"
        role="separator"
        tabindex="0"
        aria-orientation="horizontal"
        aria-label="Resize global note editor"
        :aria-valuenow="editorHeight('installation') ?? undefined"
        :aria-valuetext="editorHeight('installation') === null ? 'Automatic' : undefined"
        title="Drag to resize, double-click to reset"
        @mousedown.prevent
        @pointerdown="startEditorResize"
        @pointermove="moveEditorResize('installation', $event)"
        @pointerup="endEditorResize('installation', $event)"
        @pointercancel="endEditorResize('installation', $event)"
        @lostpointercapture="endEditorResize('installation', $event)"
        @dblclick="setEditorHeight('installation', null, true)"
        @keydown="resizeEditorWithKeyboard('installation', $event)"
      ></div>
      <button
        v-else
        type="button"
        class="sidebar-notes__tab-body"
        :class="{ 'sidebar-notes__tab-body--empty': !entry.card.current.draft.text.trim() }"
        title="Edit the global note, shared by every profile of this computer and readable by its phones, browser sessions and attached desktops. Esc closes the editor."
        @click="openCard(entry.card, $event)"
      >
        <span class="sidebar-notes__tab-text">{{
          entry.card.current.draft.text.trim() || "Add a note for every profile…"
        }}</span>
      </button>
      <div v-if="entry.card.current.draft.failed" class="sidebar-notes__problem" role="alert">
        <span class="sidebar-notes__error">{{ entry.card.current.draft.error }}</span>
        <div class="sidebar-notes__problem-actions">
          <button type="button" @click="retryCard(entry.card)">Retry</button>
          <button v-if="!entry.card.current.draft.latest" type="button" @click="reviewLatestCard(entry.card)">
            Review latest
          </button>
        </div>
      </div>
      <div v-if="entry.card.current.draft.latest" class="sidebar-notes__recovery">
        <p>Latest saved text</p>
        <pre>{{ entry.card.current.draft.latest.text || "(Empty)" }}</pre>
        <div class="sidebar-notes__problem-actions">
          <button type="button" @click="resolveCard(entry.card, false)">Use latest</button>
          <button
            v-if="entry.card.current.draft.failed === 'save'"
            type="button"
            @click="resolveCard(entry.card, true)"
          >
            Save my draft
          </button>
        </div>
      </div>
      <div v-if="entry.card.editing" class="sidebar-notes__editor-actions">
        <span
          v-if="noteStatus(entry.card.current.draft) === 'saving' || noteStatus(entry.card.current.draft) === 'undoing'"
          class="sidebar-notes__status"
          role="status"
          :aria-label="noteStatus(entry.card.current.draft) === 'undoing' ? 'Undoing…' : 'Saving…'"
        >
          <span class="sidebar-notes__spinner" aria-hidden="true"></span>
          {{ noteStatus(entry.card.current.draft) === "undoing" ? "Undoing…" : "Saving…" }}
        </span>
        <span
          v-else-if="noteStatus(entry.card.current.draft) === 'unsaved'"
          class="sidebar-notes__status"
          role="status"
        >
          Unsaved changes
        </span>
        <span
          v-else-if="noteStatus(entry.card.current.draft) === 'saved'"
          class="sidebar-notes__status sidebar-notes__status--saved"
          role="status"
        >
          ✓ Saved
        </span>
        <span v-else-if="noteStatus(entry.card.current.draft) === 'new'" class="sidebar-notes__status">
          Saves automatically as you type
        </span>
        <span v-else class="sidebar-notes__status"></span>
        <button
          v-if="entry.card.current.draft.canUndo && !entry.card.current.draft.failed"
          type="button"
          class="sidebar-notes__link"
          :disabled="
            !!entry.card.current.draft.pending || entry.card.current.draft.text !== entry.card.current.draft.storedText
          "
          title="Restore the text this note had before its last save."
          @click="mutateCard(entry.card, 'undo')"
        >
          Undo last save
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { SIDEBAR_NOTE_MAX_LENGTH } from "../../../electron/shared/sidebar-notes.js";
import type { EditorKind, GlobalCard, GlobalCardView, Mutation } from "./sidebar-notes-types.js";

const props = defineProps<{ entry: { card: GlobalCard }; canPopout: boolean; view: GlobalCardView }>();
const { cardOrigin, ageOf, editedTitle, noteStatus, editorStyle, editorHeight } = props.view;
const emit = defineEmits<{
  popOutCard: [card: GlobalCard];
  loadCard: [card: GlobalCard];
  editCard: [card: GlobalCard, text: string];
  escapeCard: [card: GlobalCard, event: KeyboardEvent];
  leaveCard: [card: GlobalCard, event: FocusEvent];
  startEditorResize: [event: PointerEvent];
  moveEditorResize: [kind: EditorKind, event: PointerEvent];
  endEditorResize: [kind: EditorKind, event: PointerEvent];
  setEditorHeight: [kind: EditorKind, height: number | null, persist: boolean];
  resizeEditorWithKeyboard: [kind: EditorKind, event: KeyboardEvent];
  openCard: [card: GlobalCard, event: Event];
  retryCard: [card: GlobalCard];
  reviewLatestCard: [card: GlobalCard];
  resolveCard: [card: GlobalCard, saveDraft: boolean];
  mutateCard: [card: GlobalCard, action: Mutation];
}>();
const popOutCard = (card: GlobalCard) => emit("popOutCard", card);
const loadCard = (card: GlobalCard) => emit("loadCard", card);
const editCard = (card: GlobalCard, text: string) => emit("editCard", card, text);
const escapeCard = (card: GlobalCard, event: KeyboardEvent) => emit("escapeCard", card, event);
const leaveCard = (card: GlobalCard, event: FocusEvent) => emit("leaveCard", card, event);
const startEditorResize = (event: PointerEvent) => emit("startEditorResize", event);
const moveEditorResize = (kind: EditorKind, event: PointerEvent) => emit("moveEditorResize", kind, event);
const endEditorResize = (kind: EditorKind, event: PointerEvent) => emit("endEditorResize", kind, event);
const setEditorHeight = (kind: EditorKind, height: number | null, persist: boolean) =>
  emit("setEditorHeight", kind, height, persist);
const resizeEditorWithKeyboard = (kind: EditorKind, event: KeyboardEvent) =>
  emit("resizeEditorWithKeyboard", kind, event);
const openCard = (card: GlobalCard, event: Event) => emit("openCard", card, event);
const retryCard = (card: GlobalCard) => emit("retryCard", card);
const reviewLatestCard = (card: GlobalCard) => emit("reviewLatestCard", card);
const resolveCard = (card: GlobalCard, saveDraft: boolean) => emit("resolveCard", card, saveDraft);
const mutateCard = (card: GlobalCard, action: Mutation) => emit("mutateCard", card, action);
</script>

<style scoped src="./sidebar-notes-panel.css"></style>

<style scoped>
.sidebar-notes__tab-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 18px;
  margin: 0 -8px 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--border);
  background: rgba(var(--tint), 0.07);
  font-size: 11px;
}
.sidebar-notes__tab-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
