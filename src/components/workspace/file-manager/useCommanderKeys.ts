import { type PanelState, type CommanderRow, parentPath } from "./commander-helpers.js";
import { isTextEntryTarget } from "../../../lib/text-entry.js";
import { macKeyboard, isNewFolderKey } from "./file-shortcuts.js";
import { nextTick } from "vue";
import type { Ref } from "vue";
import type { CommanderSortKey } from "./commander-helpers.js";
import type { RemoteSource } from "./commander-sftp.js";
import type { useFileManagerStore } from "../../../stores/file-manager.js";
import type { useCommanderEditor } from "./useCommanderEditor.js";
import type { useCommanderTransfers } from "./useCommanderTransfers.js";
import type { useCommanderCompare } from "./useCommanderCompare.js";
import type { useCommanderQuickView } from "./useCommanderQuickView.js";

export interface CommanderKeysDeps {
  shared: { markMaskTarget: { panel: PanelState; token: number } | null };
  markMaskDialog: Readonly<Ref<HTMLDialogElement | null>>;
  focus: () => void;
  source: ReturnType<typeof useCommanderEditor>["source"];
  markMask: Ref<string>;
  rowsByPanel: Readonly<Ref<CommanderRow[][]>>;
  activeIndex: Ref<0 | 1>;
  markMaskAction: Ref<"select" | "deselect">;
  searchText: Ref<string>;
  endSearch: () => void;
  openMarkMask: (action: "select" | "deselect", panel: PanelState) => void;
  pageSize: () => number;
  moveCursor: (to: number) => void;
  cursorOf: (index: number) => number;
  copied: ReturnType<typeof useCommanderTransfers>["copied"];
  transferSelected: ReturnType<typeof useCommanderTransfers>["transferSelected"];
  goUp: (index: number) => void;
  openRow: (index: number, row: CommanderRow | undefined) => void;
  cursorRow: Readonly<Ref<CommanderRow | null>>;
  toggleQuickView: ReturnType<typeof useCommanderQuickView>["toggleQuickView"];
  copySelection: ReturnType<typeof useCommanderTransfers>["copySelection"];
  createFolder: ReturnType<typeof useCommanderQuickView>["createFolder"];
  showPanel: (index: 0 | 1) => void;
  panelRefs: ({ startPathEdit: () => unknown; openSources: () => unknown } | null)[];
  stepHistory: (index: number, delta: -1 | 1) => void;
  panels: Ref<PanelState[]>;
  searchTo: (prefix: string) => void;
  armSearchTimer: () => void;
  openTerminal: (key?: string, folder?: string) => unknown;
  compareFiles: ReturnType<typeof useCommanderCompare>["compareFiles"];
  onSort: (index: number, column: CommanderSortKey) => void;
  switchSource: (index: number, remote?: RemoteSource, path?: string) => Promise<void>;
  go: (index: number, path: string) => unknown;
  refreshRemote: () => void;
  store: ReturnType<typeof useFileManagerStore>;
  swapPanels: ReturnType<typeof useCommanderCompare>["swapPanels"];
  workspacePath: Readonly<Ref<string>>;
  toggleTerminal: ReturnType<typeof useCommanderTransfers>["toggleTerminal"];
  renameCursor: ReturnType<typeof useCommanderQuickView>["renameCursor"];
  remoteCreateFile: () => void;
  fmCreateFile: ((_path: string) => void) | null;
  setActive: (index: 0 | 1) => void;
  toggleMark: (panel: PanelState, row: CommanderRow | undefined) => void;
  toggleEditor: ReturnType<typeof useCommanderEditor>["toggleEditor"];
  deleteCursor: ReturnType<typeof useCommanderQuickView>["deleteCursor"];
  editorOpen: Ref<boolean>;
  closeEditorAndFocus: ReturnType<typeof useCommanderEditor>["closeEditorAndFocus"];
  quickViewOpen: Ref<boolean>;
  closeQuickView: ReturnType<typeof useCommanderQuickView>["closeQuickView"];
  compareOpen: Ref<boolean>;
  closeCompare: () => void;
  terminalWantsFocus: Ref<boolean>;
  releaseTerminalSession: ReturnType<typeof useCommanderTransfers>["releaseTerminalSession"];
  root: Readonly<Ref<HTMLElement | null>>;
}

export function useCommanderKeys(ctx: CommanderKeysDeps) {
  const {
    shared,
    markMaskDialog,
    focus,
    source,
    markMask,
    rowsByPanel,
    activeIndex,
    markMaskAction,
    searchText,
    endSearch,
    openMarkMask,
    pageSize,
    moveCursor,
    cursorOf,
    copied,
    transferSelected,
    goUp,
    openRow,
    cursorRow,
    toggleQuickView,
    copySelection,
    createFolder,
    showPanel,
    panelRefs,
    stepHistory,
    panels,
    searchTo,
    armSearchTimer,
    openTerminal,
    compareFiles,
    onSort,
    switchSource,
    go,
    refreshRemote,
    store,
    swapPanels,
    workspacePath,
    toggleTerminal,
    renameCursor,
    remoteCreateFile,
    fmCreateFile,
    setActive,
    toggleMark,
    toggleEditor,
    deleteCursor,
    editorOpen,
    closeEditorAndFocus,
    quickViewOpen,
    closeQuickView,
    compareOpen,
    closeCompare,
    terminalWantsFocus,
    releaseTerminalSession,
    root,
  } = ctx;

  function closeMarkMask() {
    shared.markMaskTarget = null;
    markMaskDialog.value?.close();
    focus();
  }

  function applyMarkMask() {
    const panel = source.value;
    const mask = Array.from(markMask.value, (character) => character.toLowerCase());
    if (!mask.length) return;
    if (
      shared.markMaskTarget?.panel === panel &&
      shared.markMaskTarget.token === panel.loadToken &&
      !panel.loading &&
      !panel.error
    ) {
      for (const row of rowsByPanel.value[activeIndex.value]) {
        if (!row.entry || !matchesFilenameMask(row.entry.name, mask)) continue;
        if (markMaskAction.value === "select") panel.marked.add(row.key);
        else panel.marked.delete(row.key);
      }
    }
    closeMarkMask();
  }

  function matchesFilenameMask(name: string, mask: readonly string[]): boolean {
    // Retry from the latest * instead of compiling the user input as a regular expression.
    const characters = Array.from(name, (character) => character.toLowerCase());
    let index = 0;
    let pattern = 0;
    let star = -1;
    let match = 0;
    while (index < characters.length) {
      if (mask[pattern] === "*") {
        star = pattern++;
        match = index;
      } else if (mask[pattern] === "?" || mask[pattern] === characters[index]) {
        pattern++;
        index++;
      } else if (star >= 0) {
        pattern = star + 1;
        index = ++match;
      } else return false;
    }
    return mask.slice(pattern).every((character) => character === "*");
  }

  function handleMarkingKey(event: KeyboardEvent, panel: PanelState, rows: CommanderRow[], cursor: number): boolean {
    const plain = !event.ctrlKey && !event.metaKey;
    const available = !panel.loading && !panel.error;
    const all = !plain && event.key.toLowerCase() === "a";
    const invert = plain && (event.code === "NumpadMultiply" || (!searchText.value && event.key === "*"));
    if (all || invert) {
      endSearch();
      if (all && event.shiftKey) panel.marked.clear();
      else if (available) {
        for (const row of rows) {
          if (!row.entry) continue;
          if (invert && panel.marked.has(row.key)) panel.marked.delete(row.key);
          else panel.marked.add(row.key);
        }
      }
      return true;
    }
    if (!plain) return false;
    const plus = event.code === "NumpadAdd" || (!searchText.value && event.key === "+");
    const minus = event.code === "NumpadSubtract" || (!searchText.value && event.key === "-");
    if (plus || minus) {
      endSearch();
      if (available) openMarkMask(plus ? "select" : "deselect", panel);
      return true;
    }
    if (!event.shiftKey) return false;
    let destination: number;
    switch (event.key) {
      case "ArrowUp":
        destination = cursor - 1;
        break;
      case "ArrowDown":
        destination = cursor + 1;
        break;
      case "Home":
        destination = 0;
        break;
      case "End":
        destination = rows.length - 1;
        break;
      case "PageUp":
        destination = cursor - pageSize();
        break;
      case "PageDown":
        destination = cursor + pageSize();
        break;
      default:
        return false;
    }
    endSearch();
    if (available) {
      moveCursor(destination);
      const end = cursorOf(activeIndex.value);
      for (const row of rows.slice(Math.min(cursor, end), Math.max(cursor, end) + 1)) {
        if (row.entry) panel.marked.add(row.key);
      }
      panel.anchor = rows[cursor]?.key ?? null;
    }
    return true;
  }

  function handleKey(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    if (isTextEntryTarget(target) || target?.closest?.(".fce__body, .fct")) return false;
    if (macKeyboard && event.metaKey && !event.ctrlKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if ((key === "v" || event.code === "KeyV") && copied.value) {
        if (!event.repeat) void transferSelected(event.altKey ? "move" : "copy", undefined, copied.value);
        return true;
      }
      if (!event.altKey) {
        switch (key) {
          case "backspace":
            return true;
          case "arrowup":
            goUp(activeIndex.value);
            return true;
          case "arrowdown":
            openRow(activeIndex.value, cursorRow.value ?? undefined);
            return true;
          case "y":
            toggleQuickView();
            return true;
          case "c":
            copySelection();
            return true;
        }
      }
    }
    if (isNewFolderKey(event)) {
      if (!event.repeat) createFolder();
      return true;
    }
    if (event.altKey) {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return false;
      if (event.key === "F1" || event.key === "F2") {
        const side = event.key === "F1" ? 0 : 1;
        showPanel(side);
        void nextTick(() => panelRefs[side]?.openSources());
        return true;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        stepHistory(activeIndex.value, event.key === "ArrowLeft" ? -1 : 1);
        return true;
      }
      return false;
    }
    const index = activeIndex.value;
    const panel = panels.value[index];
    const rows = rowsByPanel.value[index];
    const row = rows[cursorOf(index)];
    const cursor = cursorOf(index);
    const key = event.key;
    const onButton = !!target?.closest?.("button");

    const plain = !event.ctrlKey && !event.metaKey;
    if (handleMarkingKey(event, panel, rows, cursor)) return true;
    if (plain && key.length === 1 && key !== " ") {
      searchTo(searchText.value + key);
      armSearchTimer();
      return true;
    }
    if (plain && key === "Backspace" && searchText.value) {
      const prefix = searchText.value.slice(0, -1);
      if (prefix) {
        searchTo(prefix);
        armSearchTimer();
      } else endSearch();
      return true;
    }
    if (searchText.value && !["Shift", "Control", "Alt", "Meta"].includes(key)) {
      const wasEscape = key === "Escape";
      endSearch();
      if (wasEscape) return true;
    }

    if (event.ctrlKey || event.metaKey) {
      if (event.shiftKey) {
        switch (key.toLowerCase()) {
          case "t":
            void openTerminal();
            return true;
          case "d":
            void compareFiles();
            return true;
        }
        return false;
      }
      switch (key.toLowerCase()) {
        case "f3":
          onSort(index, "name");
          return true;
        case "f4":
          onSort(index, "ext");
          return true;
        case "f5":
          onSort(index, "modified");
          return true;
        case "f6":
          onSort(index, "size");
          return true;
        case "l":
          void panelRefs[index]?.startPathEdit();
          return true;
        case "arrowleft":
        case "arrowright": {
          const destination = key === "ArrowLeft" ? 0 : 1;
          if (destination === index || panel.loading || panel.error) return true;
          const path = row?.parent
            ? parentPath(panel.path)
            : row?.entry?.kind === "directory"
              ? row.entry.relativePath
              : panel.path;
          if (panels.value[destination].remote?.panelId !== panel.remote?.panelId)
            void switchSource(destination, panel.remote, path);
          else if (panels.value[destination].path !== path) void go(destination, path);
          return true;
        }
        case "r":
          refreshRemote();
          void store.refresh();
          return true;
        case "u":
          swapPanels();
          return true;
        case "\\":
          if (panel.remote) void go(index, "");
          else void go(index, workspacePath.value);
          return true;
        case "q":
          toggleQuickView();
          return true;
        case "o":
          return toggleTerminal();
      }
      return false;
    }

    if (event.shiftKey && key === "F6") {
      renameCursor();
      return true;
    }
    if (event.shiftKey && key === "F4") {
      if (panel.remote) remoteCreateFile();
      else if (!panel.loading && !panel.error) fmCreateFile?.(panel.path);
      return true;
    }
    // An unsupported modified key must never fall through to a destructive operation.
    if (event.shiftKey && (key === "Delete" || /^F[2-8]$/.test(key))) return false;

    switch (key) {
      case "ArrowDown":
        moveCursor(cursor + 1);
        return true;
      case "ArrowUp":
        moveCursor(cursor - 1);
        return true;
      case "Home":
        moveCursor(0);
        return true;
      case "End":
        moveCursor(rows.length - 1);
        return true;
      case "PageDown":
        moveCursor(cursor + pageSize());
        return true;
      case "PageUp":
        moveCursor(cursor - pageSize());
        return true;
      case "Enter":
        if (onButton) return false;
        openRow(index, row);
        return true;
      case "Backspace":
        goUp(index);
        return true;
      case "Tab":
        if (event.shiftKey) return false;
        setActive(index === 0 ? 1 : 0);
        return true;
      case "Insert":
        toggleMark(panel, row);
        moveCursor(cursor + 1);
        return true;
      case " ":
        if (onButton) return false;
        toggleMark(panel, row);
        moveCursor(cursor + 1);
        return true;
      case "F2":
        renameCursor();
        return true;
      case "F3":
        toggleQuickView();
        return true;
      case "F4":
        toggleEditor();
        return true;
      case "F5":
        void transferSelected("copy");
        return true;
      case "F6":
        void transferSelected("move");
        return true;
      case "F8":
      case "Delete":
        deleteCursor();
        return true;
      case "Escape":
        if (editorOpen.value) void closeEditorAndFocus();
        else if (quickViewOpen.value) closeQuickView();
        else if (compareOpen.value) closeCompare();
        else if (copied.value) copied.value = null;
        else return false;
        return true;
    }
    return false;
  }

  function onKeydown(event: KeyboardEvent) {
    if (!handleKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onRootMouseDown(event: MouseEvent) {
    // Moving focus out of the source menu here would dismiss it before click.
    if ((event.target as HTMLElement | null)?.closest?.(".source")) return;
    if (!(event.target as HTMLElement | null)?.closest?.(".fct")) {
      terminalWantsFocus.value = false;
      releaseTerminalSession();
    }
    if ((event.target as HTMLElement | null)?.closest?.("button")) {
      event.preventDefault();
      root.value?.focus({ preventScroll: true });
    }
  }

  return {
    closeMarkMask,
    applyMarkMask,
    onKeydown,
    onRootMouseDown,
  };
}
