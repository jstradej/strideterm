import { nextTick, reactive, type ComputedRef, type Ref } from "vue";
import type { SidebarNote, SidebarNoteColor, SidebarNotesScope } from "../../../electron/shared/sidebar-notes.js";
import { userFacingMessage } from "../../lib/error-message.js";
import type { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { Collection, Draft, Mutation, SectionKind, TabDraft } from "./sidebar-notes-types.js";

export interface SidebarNoteMutationsCtx {
  props: { host: HTMLElement | null };
  shared: { disposed: boolean };
  appStore: ReturnType<typeof useAppStore>;
  getApi: () => ReturnType<ReturnType<typeof useAppStore>["getApi"]> | undefined;
  split: Ref<HTMLElement | null>;
  workspace: ComputedRef<Collection | null>;
  global: ComputedRef<Collection>;
  tabDraft: Ref<TabDraft | null>;
  loading: Ref<boolean>;
  loadError: Ref<string>;
  saveDelayMs: number;
  isOpen: (collection: Collection, note: Draft) => boolean;
  setOpen: (collection: Collection, note: Draft, open: boolean) => void;
  isCollapsed: (kind: SectionKind) => boolean;
  toggleSection: (kind: SectionKind) => void;
  saveTabDraft: (draft: TabDraft) => Promise<void>;
  flushCards: () => void;
}

export function useSidebarNoteMutations(ctx: SidebarNoteMutationsCtx) {
  const { props, shared, appStore, getApi, split, workspace, global, tabDraft, loading, loadError } = ctx;
  const { saveDelayMs: SAVE_DELAY_MS, isOpen, setOpen, isCollapsed, toggleSection, saveTabDraft, flushCards } = ctx;
  const saveTimers = new Map<Draft, ReturnType<typeof setTimeout>>();
  let refreshGeneration = 0;
  let mutationGeneration = 0;

  function makeDraft(note: SidebarNote): Draft {
    return reactive({
      ...note,
      storedText: note.text,
      colorPending: false,
      pending: null,
      failed: null,
      error: "",
      latest: null,
    });
  }

  function noteStatus(note: Draft): "saving" | "undoing" | "unsaved" | "saved" | "new" | "" {
    if (note.pending === "undo") return "undoing";
    if (note.pending) return "saving";
    if (note.failed) return "";
    const empty = note.revision === 0 && !note.text.trim();
    if (note.text !== note.storedText && !empty) return "unsaved";
    return note.revision === 0 ? "new" : "saved";
  }

  function updateStored(note: Draft, stored: SidebarNote) {
    note.storedText = stored.text;
    note.revision = stored.revision;
    note.canUndo = stored.canUndo;
    note.updatedAt = stored.updatedAt;
    if (!note.colorPending) note.color = stored.color;
  }

  function merge(collection: Collection, stored: SidebarNote[]) {
    const byId = new Map(collection.notes.map((note) => [note.id, note]));
    const merged = stored.map((record) => {
      const note = byId.get(record.id);
      byId.delete(record.id);
      if (!note) return makeDraft(record);
      if (!note.pending && !note.failed && note.text === note.storedText) {
        updateStored(note, record);
        note.text = record.text;
      } else if (!note.colorPending) {
        note.color = record.color;
      }
      return note;
    });
    collection.notes = [
      ...[...byId.values()].filter((note) => !note.revision || note.pending || note.text !== note.storedText),
      ...merged,
    ];
  }

  async function reload() {
    const generation = ++refreshGeneration;
    if (!props.host) return;
    const startedAfterMutation = mutationGeneration;
    const workspaceCollection = workspace.value;
    const globalCollection = global.value;
    loading.value = true;
    loadError.value = "";
    try {
      const scope = workspaceCollection?.scope ?? globalCollection.scope;
      const result = await fetchNotes(scope);
      if (generation !== refreshGeneration || shared.disposed) return;
      if (startedAfterMutation !== mutationGeneration) {
        void reload();
        return;
      }
      merge(globalCollection, result.global);
      if (workspaceCollection) merge(workspaceCollection, result.workspace);
    } catch (error) {
      if (generation === refreshGeneration && !shared.disposed) {
        loadError.value = userFacingMessage(error, "Couldn't load notes.");
      }
    } finally {
      if (generation === refreshGeneration) loading.value = false;
    }
  }

  function fetchNotes(scope: SidebarNotesScope) {
    const api = getApi();
    if (!api?.listSidebarNotes) throw new Error("Notes are unavailable.");
    return api.listSidebarNotes(scope);
  }

  const titleOf = (text: string) => text.trim().split(/\r?\n/, 1)[0] || "Untitled note";

  const previewOf = (text: string) =>
    text
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join("\n")
      .slice(0, 400);

  function closeEditor(collection: Collection, note: Draft, event: KeyboardEvent) {
    event.stopPropagation();
    flushSave(collection, note);
    setOpen(collection, note, false);
    void nextTick(() => {
      const toggles = split.value?.querySelectorAll<HTMLElement>("[data-note-toggle]") || [];
      Array.from(toggles)
        .find((toggle) => toggle.dataset.noteToggle === note.id)
        ?.focus();
    });
  }

  function focusEditor(note: Draft) {
    void nextTick(() => {
      const editors = split.value?.querySelectorAll<HTMLTextAreaElement>("[data-note-editor]") || [];
      Array.from(editors)
        .find((editor) => editor.dataset.noteEditor === note.id)
        ?.focus();
    });
  }

  function createNote(collection: Collection) {
    const kind = collection === workspace.value ? "workspace" : "global";
    if (isCollapsed(kind)) toggleSection(kind);
    let note = collection.notes.find((draft) => !draft.revision && !draft.text.trim());
    if (!note) {
      const id =
        crypto.randomUUID?.() ??
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      note = makeDraft({ id, text: "", revision: 0, canUndo: false });
      collection.notes.unshift(note);
    }
    setOpen(collection, note, true);
    focusEditor(note);
  }

  function discardEmpty(collection: Collection, note: Draft) {
    collection.notes = collection.notes.filter((draft) => draft !== note);
    setOpen(collection, note, false);
  }

  function confirmDeleteNote(collection: Collection, note: Draft) {
    appStore.openDialog("ConfirmDialog", {
      eyebrow: "Notes",
      title: "Delete note?",
      message: `“${titleOf(note.text)}” will be deleted. This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
      onCancel: () => appStore.closeDialog(),
      onConfirm: () => {
        appStore.closeDialog();
        return deleteNote(collection, note);
      },
    });
  }

  async function deleteNote(collection: Collection, note: Draft) {
    clearSaveTimer(note);
    mutationGeneration++;
    try {
      const api = getApi();
      if (!api?.deleteSidebarNote) throw new Error("Notes are unavailable.");
      await api.deleteSidebarNote({ ...collection.scope, id: note.id, expectedRevision: note.revision });
      if (shared.disposed) return;
      collection.notes = collection.notes.filter((draft) => draft !== note);
      setOpen(collection, note, false);
    } catch (error) {
      if (shared.disposed) return;
      useNotificationStore().showError("Note not deleted", error);
      void reload();
    } finally {
      mutationGeneration++;
    }
  }

  const COLOR_OPTIONS: { color: SidebarNoteColor | null; label: string }[] = [
    { color: null, label: "No colour" },
    { color: "green", label: "Green" },
    { color: "orange", label: "Orange" },
    { color: "red", label: "Red" },
  ];

  async function setNoteColor(collection: Collection, note: Draft, color: SidebarNoteColor | null) {
    if ((note.color ?? null) === color) return;
    const previous = note.color;
    note.color = color ?? undefined;
    note.colorPending = true;
    mutationGeneration++;
    try {
      const api = getApi();
      if (!api?.setSidebarNoteColor) throw new Error("Notes are unavailable.");
      const stored = await api.setSidebarNoteColor({ ...collection.scope, id: note.id, color });
      if (shared.disposed) return;
      note.colorPending = false;
      note.color = stored.color;
    } catch (error) {
      note.colorPending = false;
      if (shared.disposed) return;
      note.color = previous;
      useNotificationStore().showError("Note colour not changed", error);
    } finally {
      mutationGeneration++;
    }
  }

  function toggleEditor(collection: Collection, note: Draft) {
    const open = !isOpen(collection, note);
    setOpen(collection, note, open);
    if (open) focusEditor(note);
  }

  function editNote(collection: Collection, note: Draft, text: string) {
    note.text = text;
    if (note.failed === "undo") note.failed = null;
    scheduleSave(collection, note);
  }

  function clearSaveTimer(note: Draft) {
    clearTimeout(saveTimers.get(note));
    saveTimers.delete(note);
  }

  function shouldSave(note: Draft) {
    return !note.pending && !note.failed && note.text !== note.storedText && (note.revision > 0 || !!note.text.trim());
  }

  function flushSave(collection: Collection, note: Draft) {
    clearSaveTimer(note);
    if (shouldSave(note)) void mutate(collection, note, "save");
  }

  function flushVisibleNotes() {
    if (!props.host) return;
    if (tabDraft.value) void saveTabDraft(tabDraft.value);
    flushCards();
    for (const collection of [global.value, workspace.value]) {
      if (collection) for (const note of collection.notes) flushSave(collection, note);
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === "hidden") flushVisibleNotes();
  }

  function scheduleSave(collection: Collection, note: Draft) {
    clearSaveTimer(note);
    if (!shouldSave(note)) return;
    saveTimers.set(
      note,
      setTimeout(() => {
        saveTimers.delete(note);
        void mutate(collection, note, "save");
      }, SAVE_DELAY_MS),
    );
  }

  async function mutate(collection: Collection, note: Draft, action: Mutation) {
    if (note.pending) return;
    const text = note.text;
    const input = { ...collection.scope, id: note.id, expectedRevision: note.revision };
    note.pending = action;
    note.failed = null;
    note.latest = null;
    mutationGeneration++;
    try {
      const api = getApi();
      if (!api?.saveSidebarNote || !api?.undoSidebarNote) throw new Error("Notes are unavailable.");
      const stored =
        action === "save" ? await api.saveSidebarNote({ ...input, text }) : await api.undoSidebarNote(input);
      if (shared.disposed) return;
      updateStored(note, stored);
      if (note.text === text) note.text = stored.text;
    } catch (error) {
      if (shared.disposed) return;
      note.failed = action;
      note.error =
        error instanceof Error ? error.message : action === "save" ? "Couldn't save note." : "Couldn't undo save.";
      if (isCollapsed(collection === workspace.value ? "workspace" : "global"))
        useNotificationStore().showError(action === "save" ? "Note not saved" : "Note not restored", error);
    } finally {
      mutationGeneration++;
      note.pending = null;
      if (!shared.disposed) scheduleSave(collection, note);
    }
  }

  function undo(collection: Collection, note: Draft) {
    void mutate(collection, note, "undo");
  }

  async function retry(collection: Collection, note: Draft) {
    const action = note.failed;
    if (!action || note.pending) return;
    if (action === "save" && !note.revision && !note.text.trim()) {
      note.failed = null;
      return;
    }
    await mutate(collection, note, action);
  }

  async function reviewLatest(collection: Collection, note: Draft) {
    const action = note.failed;
    try {
      const latest = await fetchNotes(collection.scope);
      if (note.pending || !note.failed || action !== note.failed) return;
      const records = collection.scope.workspaceId ? latest.workspace : latest.global;
      const stored = records.find((record) => record.id === note.id);
      if (stored) note.latest = stored;
      else note.error = "This note has no saved version.";
    } catch {
      if (note.failed === action) note.error = "Couldn't load the latest saved note.";
    }
  }

  function resolveDraft(collection: Collection, note: Draft, saveDraft: boolean) {
    if (note.pending || !note.latest) return;
    updateStored(note, note.latest);
    note.latest = null;
    note.failed = null;
    if (saveDraft) flushSave(collection, note);
    else note.text = note.storedText;
  }

  return {
    COLOR_OPTIONS,
    saveTimers,
    makeDraft,
    noteStatus,
    updateStored,
    reload,
    titleOf,
    previewOf,
    closeEditor,
    createNote,
    discardEmpty,
    confirmDeleteNote,
    setNoteColor,
    toggleEditor,
    editNote,
    clearSaveTimer,
    shouldSave,
    flushSave,
    flushVisibleNotes,
    onVisibilityChange,
    undo,
    retry,
    reviewLatest,
    resolveDraft,
  };
}
