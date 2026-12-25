import { type CommanderEntry } from "./commander-helpers.js";
import { remotePath } from "./commander-sftp.js";
import { rlog } from "../../../lib/renderer-log.js";
import { isPeerWindow } from "../../../window-backend.js";
import { computed, ref } from "vue";
import type { Ref } from "vue";
import type { PanelState } from "./commander-helpers.js";
import type { CommanderRow } from "./commander-helpers.js";
import type { RemoteSource } from "./commander-sftp.js";
import type { useFileManagerStore } from "../../../stores/file-manager.js";
import type { WorkspaceState } from "../../../../electron/shared/types/state.js";

export interface CommanderEditorDeps {
  remoteEditor: Ref<{ host: RemoteSource; path: string; create?: boolean } | null>;
  annotation: Ref<{ entry: CommanderEntry; rootPath: string } | null>;
  store: ReturnType<typeof useFileManagerStore>;
  editorOpen: Ref<boolean>;
  quickViewOpen: Ref<boolean>;
  closeCompare: () => void;
  hideTerminal: () => void;
  narrowShowsView: Ref<boolean>;
  focus: () => void;
  cursorEntry: Readonly<Ref<CommanderEntry | null>>;
  panels: Ref<PanelState[]>;
  activeIndex: Ref<0 | 1>;
  cursorRow: Readonly<Ref<CommanderRow | null>>;
  rowsByPanel: Readonly<Ref<CommanderRow[][]>>;
  ownerWorkspace: Readonly<Ref<WorkspaceState | null>>;
  props: { narrow?: boolean; hostViewId?: string };
}

export function useCommanderEditor(ctx: CommanderEditorDeps) {
  const {
    remoteEditor,
    annotation,
    store,
    editorOpen,
    quickViewOpen,
    closeCompare,
    hideTerminal,
    narrowShowsView,
    focus,
    cursorEntry,
    panels,
    activeIndex,
    cursorRow,
    rowsByPanel,
    ownerWorkspace,
    props,
  } = ctx;

  let editorCreatedTab: string | null = null;

  async function openInEditor(entry: CommanderEntry) {
    if (source.value.remote) {
      remoteEditor.value = { host: source.value.remote, path: remotePath(entry.relativePath) };
      return;
    }
    if (/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(entry.name)) {
      annotation.value = { entry, rootPath: store.rootPath };
      return;
    }
    if (editorOpen.value && store.selectedEntry?.relativePath !== entry.relativePath && !(await closeEditor())) return;
    quickViewOpen.value = false;
    closeCompare();
    hideTerminal();
    const alreadyOpen = store.editorTabs.some((tab) => tab.entry.relativePath === entry.relativePath);
    editorOpen.value = true;
    narrowShowsView.value = true;
    try {
      await store.selectEntry(entry);
      if (!alreadyOpen) editorCreatedTab = entry.relativePath;
      if (!store.editMode && (store.preview?.kind === "text" || store.preview?.kind === "empty"))
        await store.startEdit();
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-commander: opening the editor failed", { path: entry.relativePath, err: message });
      void store.notifyOpError("Could not open the file", message);
    }
  }

  // A tab the commander opened closes with its editor (asking first when it has unsaved changes); a tab the user already had open stays.
  async function closeEditor(): Promise<boolean> {
    const path = editorCreatedTab;
    if (path && store.editorTabs.some((tab) => tab.entry.relativePath === path)) {
      if (!(await store.closeTab(path))) return false;
    }
    editorCreatedTab = null;
    editorOpen.value = false;
    narrowShowsView.value = false;
    return true;
  }

  async function closeEditorAndFocus() {
    if (await closeEditor()) focus();
  }

  function toggleEditor() {
    const entry = cursorEntry.value;
    if (editorOpen.value && (entry?.kind !== "file" || store.selectedEntry?.relativePath === entry.relativePath)) {
      void closeEditorAndFocus();
    } else if (entry?.kind === "file") {
      void openInEditor(entry);
    }
  }

  interface FilePopoutBridge {
    openFilePopout?: (payload: {
      rootPath: string;
      relativePath: string;
      name: string;
    }) => Promise<{ ok?: boolean; error?: string } | undefined>;
  }

  function popoutBridge(): FilePopoutBridge | null {
    return (window as unknown as { strideterm?: FilePopoutBridge }).strideterm ?? null;
  }

  // A window attached to another computer cannot pop a file out: the popout reads and writes this machine's disk.
  const canPopOut = typeof popoutBridge()?.openFilePopout === "function" && !isPeerWindow();

  async function popOutEditor() {
    const entry = store.selectedEntry;
    const bridge = popoutBridge();
    if (!entry || entry.kind !== "file" || !bridge?.openFilePopout) return;
    if (store.editDirty) return;
    let error: string;
    try {
      const result = await bridge.openFilePopout({
        rootPath: store.rootPath,
        relativePath: entry.relativePath,
        name: entry.name,
      });
      error = result?.error || "";
    } catch (err) {
      error = (err as Error)?.message || String(err);
    }
    if (error) {
      rlog("warn", "file-commander: pop-out failed", { path: entry.relativePath, err: error });
      void store.notifyOpError("Could not open a separate window", error);
      return;
    }
    await closeEditorAndFocus();
  }

  const source = computed(() => panels.value[activeIndex.value]);

  const uploadPath = computed(() => source.value.path);

  const other = computed(() => panels.value[activeIndex.value === 0 ? 1 : 0]);

  const filterText = computed(() => source.value.filter);

  function setFilter(text: string) {
    const panel = source.value;
    const key = cursorRow.value?.key;
    panel.filter = text;
    panel.anchor = null;
    const rows = rowsByPanel.value[activeIndex.value];
    const index = rows.findIndex((row) => row.key === key && !row.parent);
    const firstItem = rows.findIndex((row) => row.entry);
    panel.cursor = index >= 0 ? index : Math.max(0, firstItem);
  }

  const selected = computed(() => {
    if (!source.value.marked.size) return cursorEntry.value ? [cursorEntry.value] : [];
    return rowsByPanel.value[activeIndex.value].flatMap((row) =>
      row.entry && source.value.marked.has(row.key) ? [row.entry] : [],
    );
  });

  const selectionLabel = computed(() =>
    selected.value.length === 1 ? selected.value[0].name : `${selected.value.length} selected items`,
  );

  const hiddenMarks = computed(() => Math.max(0, source.value.marked.size - selected.value.length));

  const hiddenWarning = "Some selected items are hidden. Clear the selection or show them first.";

  const pending = ref(false);

  const busy = computed(() => pending.value || !!store.transfer?.running);

  const selectionProblem = computed(() => {
    if (busy.value) return "Wait for the current transfer to finish.";
    if (source.value.loading || source.value.error) return "Source folder unavailable.";
    if (hiddenMarks.value) return hiddenWarning;
    return "";
  });

  const deleteProblem = computed(
    () => selectionProblem.value || (selected.value.length > 1 ? "Select just one item to delete." : ""),
  );

  const deleteTarget = computed(() => (deleteProblem.value ? null : (selected.value[0] ?? null)));

  const remoteMoveReason = "SFTP supports copying with F5. Verify the copy before deleting the original.";

  const crossHostReason = "Copy via a local panel to transfer between SFTP locations.";

  const moveProblem = computed(() =>
    source.value.remote || other.value.remote ? remoteMoveReason : transferProblem.value,
  );

  const transferProblem = computed(
    () =>
      selectionProblem.value ||
      (other.value.loading || other.value.error
        ? "Target folder unavailable."
        : source.value.remote && other.value.remote
          ? crossHostReason
          : source.value.remote || other.value.remote
            ? ""
            : store.transferProblem(selected.value, other.value.path)),
  );

  const transferable = computed(() => selected.value.length > 0 && !transferProblem.value);

  const scope = computed(() =>
    JSON.stringify([ownerWorkspace.value?.profileId, ownerWorkspace.value?.id, props.hostViewId, store.rootPath]),
  );

  return {
    openInEditor,
    closeEditor,
    closeEditorAndFocus,
    toggleEditor,
    canPopOut,
    popOutEditor,
    source,
    uploadPath,
    other,
    filterText,
    setFilter,
    selected,
    selectionLabel,
    hiddenMarks,
    hiddenWarning,
    pending,
    busy,
    selectionProblem,
    deleteProblem,
    deleteTarget,
    remoteMoveReason,
    crossHostReason,
    moveProblem,
    transferProblem,
    transferable,
    scope,
  };
}
