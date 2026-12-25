import { rootRelativePath, type CommanderEntry, rememberCommanderSorts, type PanelState } from "./commander-helpers.js";
import { guessLanguageFromPath } from "./language-map.js";
import { rlog } from "../../../lib/renderer-log.js";
import { ref } from "vue";
import type { Ref } from "vue";
import type { CommanderRow } from "./commander-helpers.js";
import type { CompareViewState } from "./commander-helpers.js";
import type { useFileManagerStore } from "../../../stores/file-manager.js";
import type { WorkspaceState } from "../../../../electron/shared/types/state.js";
import type { useCommanderEditor } from "./useCommanderEditor.js";

export type ComparisonFile = { rootPath: string; relativePath: string; label?: string };

export interface CommanderCompareDeps {
  compareOpen: Ref<boolean>;
  narrowShowsView: Ref<boolean>;
  store: ReturnType<typeof useFileManagerStore>;
  worktreeDialog: Readonly<Ref<HTMLDialogElement | null>>;
  ownerWorkspace: Readonly<Ref<WorkspaceState | null>>;
  platform: Readonly<Ref<string>>;
  worktreeTargets: Readonly<Ref<{ path: string; label: string }[]>>;
  setActive: (index: 0 | 1) => void;
  cursorEntry: Readonly<Ref<CommanderEntry | null>>;
  source: ReturnType<typeof useCommanderEditor>["source"];
  worktreeSource: Ref<ComparisonFile | null>;
  worktreeTargetPath: Ref<string>;
  focus: () => void;
  other: ReturnType<typeof useCommanderEditor>["other"];
  hiddenMarks: ReturnType<typeof useCommanderEditor>["hiddenMarks"];
  hiddenWarning: ReturnType<typeof useCommanderEditor>["hiddenWarning"];
  activeIndex: Ref<0 | 1>;
  panels: Ref<PanelState[]>;
  rowsByPanel: Readonly<Ref<CommanderRow[][]>>;
  scope: ReturnType<typeof useCommanderEditor>["scope"];
  editorOpen: Ref<boolean>;
  closeEditor: ReturnType<typeof useCommanderEditor>["closeEditor"];
  quickViewOpen: Ref<boolean>;
  hideTerminal: () => void;
  compareView: Ref<CompareViewState>;
  remember: () => void;
}

export function useCommanderCompare(ctx: CommanderCompareDeps) {
  const {
    compareOpen,
    narrowShowsView,
    store,
    worktreeDialog,
    ownerWorkspace,
    platform,
    worktreeTargets,
    setActive,
    cursorEntry,
    source,
    worktreeSource,
    worktreeTargetPath,
    focus,
    other,
    hiddenMarks,
    hiddenWarning,
    activeIndex,
    panels,
    rowsByPanel,
    scope,
    editorOpen,
    closeEditor,
    quickViewOpen,
    hideTerminal,
    compareView,
    remember,
  } = ctx;

  let compareToken = 0;

  function closeCompare() {
    compareToken += 1;
    if (!compareOpen.value) return;
    compareOpen.value = false;
    narrowShowsView.value = false;
  }

  function refuseCompare(message: string) {
    void store.notifyOpError("Cannot compare", message);
  }

  function openWorktreeChooser(index: number) {
    const dialog = worktreeDialog.value;
    const cwd = ownerWorkspace.value?.cwd;
    const prefix = cwd ? rootRelativePath(store.rootPath, cwd, platform.value) : null;
    if (!dialog || dialog.open || !cwd || prefix === null || !worktreeTargets.value.length) return;
    setActive(index as 0 | 1);
    const entry = cursorEntry.value;
    const folder = prefix ? prefix + "/" : "";
    if (source.value.remote || entry?.kind !== "file" || !entry.relativePath.startsWith(folder)) {
      refuseCompare("Put the cursor on a file in this workspace.");
      return;
    }
    const relativePath = entry.relativePath.slice(folder.length);
    worktreeSource.value = {
      rootPath: cwd,
      relativePath,
      label: `${ownerWorkspace.value?.name || cwd}/${relativePath}`,
    };
    worktreeTargetPath.value = "";
    dialog.showModal();
  }

  function closeWorktreeChooser() {
    worktreeSource.value = null;
    worktreeDialog.value?.close();
    focus();
  }

  function compareWorktree() {
    const file = worktreeSource.value;
    const path = worktreeTargetPath.value;
    const target = worktreeTargets.value.find((candidate) => candidate.path === path);
    closeWorktreeChooser();
    if (!file || !target) return;
    void openComparison(
      file,
      { rootPath: target.path, relativePath: file.relativePath, label: `${target.label}/${file.relativePath}` },
      () =>
        ownerWorkspace.value?.cwd === file.rootPath &&
        worktreeTargets.value.some((candidate) => candidate.path === target.path),
    );
  }

  async function compareFiles() {
    if (source.value.remote || other.value.remote) return refuseCompare("Compare requires two local panels.");
    if (hiddenMarks.value) return refuseCompare(hiddenWarning);
    const index = activeIndex.value;
    const panel = panels.value[index];
    const marked = rowsByPanel.value[index].filter((row) => row.entry && panel.marked.has(row.key));
    let pair: [CommanderEntry, CommanderEntry];
    if (marked.length) {
      if (marked.length !== 2 || marked.some((row) => row.entry!.kind !== "file")) {
        refuseCompare(
          "Mark exactly two files, or none to compare the cursor file with its namesake in the other panel.",
        );
        return;
      }
      pair = [marked[0].entry!, marked[1].entry!];
    } else {
      const entry = cursorEntry.value;
      if (!entry || entry.kind !== "file") {
        refuseCompare("Put the cursor on a file to compare.");
        return;
      }
      const other = panels.value[index === 0 ? 1 : 0].entries.find(
        (item) => item.kind === "file" && item.name === entry.name,
      );
      if (!other) {
        refuseCompare(`The other panel's folder has no file named "${entry.name}".`);
        return;
      }
      pair = index === 0 ? [entry, other] : [other, entry];
    }
    const rootPath = store.rootPath;
    await openComparison(
      { rootPath, relativePath: pair[0].relativePath },
      { rootPath, relativePath: pair[1].relativePath },
    );
  }

  async function openComparison(left: ComparisonFile, right: ComparisonFile, targetAvailable = () => true) {
    const requestScope = scope.value;
    const token = ++compareToken;
    if (editorOpen.value && !(await closeEditor())) return;
    if (token !== compareToken || requestScope !== scope.value || !targetAvailable()) return;
    quickViewOpen.value = false;
    hideTerminal();
    const leftLabel = left.label ?? left.relativePath;
    const rightLabel = right.label ?? right.relativePath;
    const title = `Compare: ${leftLabel} ↔ ${rightLabel}`;
    compareView.value = { status: "loading", title };
    compareOpen.value = true;
    narrowShowsView.value = true;
    try {
      const [leftContent, rightContent] = await Promise.all(
        [left, right].map((item) => store.readFileText(item.relativePath, item.rootPath)),
      );
      if (token !== compareToken) return;
      if (!targetAvailable()) {
        closeCompare();
        return;
      }
      compareView.value = {
        status: "ready",
        title,
        payload: {
          leftLabel,
          rightLabel,
          leftContent,
          rightContent,
          language: guessLanguageFromPath(right.relativePath),
          ok: true,
        },
      };
    } catch (err) {
      if (token !== compareToken) return;
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-commander: compare failed", { files: [left.relativePath, right.relativePath], err: message });
      closeCompare();
      void store.notifyOpError("Could not compare the files", message);
    }
  }

  function swapPanels() {
    panels.value = [panels.value[1], panels.value[0]];
    remember();
    rememberCommanderSorts(panels.value);
  }

  const markMaskDialog = ref<HTMLDialogElement | null>(null);

  const markMaskInput = ref<HTMLInputElement | null>(null);

  const markMask = ref("*");

  const markMaskAction = ref<"select" | "deselect">("select");

  const shared: { markMaskTarget: { panel: PanelState; token: number } | null } = { markMaskTarget: null };

  function openMarkMask(action: "select" | "deselect", panel: PanelState) {
    if (!markMaskDialog.value || markMaskDialog.value.open) return;
    markMaskAction.value = action;
    shared.markMaskTarget = { panel, token: panel.loadToken };
    markMaskDialog.value.showModal();
    markMaskInput.value?.focus();
    markMaskInput.value?.select();
  }

  function disposeCompare() {
    compareToken += 1;
  }

  return {
    closeCompare,
    openWorktreeChooser,
    closeWorktreeChooser,
    compareWorktree,
    compareFiles,
    swapPanels,
    markMaskDialog,
    markMaskInput,
    markMask,
    markMaskAction,
    openMarkMask,
    shared,
    disposeCompare,
  };
}
