import { type RemoteSource, remotePath, target as sshTarget } from "./commander-sftp.js";
import { type CommanderEntry } from "./commander-helpers.js";
import { ref, nextTick } from "vue";
import { rlog } from "../../../lib/renderer-log.js";
import type { Ref } from "vue";
import type { PanelState } from "./commander-helpers.js";
import type { useCommanderSftp } from "./commander-sftp.js";
import type { useFileManagerStore } from "../../../stores/file-manager.js";
import type { useAppStore } from "../../../stores/app.js";
import type { useTerminalStore } from "../../../stores/terminal.js";
import type { WorkspaceState } from "../../../../electron/shared/types/state.js";
import type FileCommanderConflicts from "./FileCommanderConflicts.vue";
import type { useCommanderEditor } from "./useCommanderEditor.js";

export interface CommanderTransfersDeps {
  rootName: Readonly<Ref<string>>;
  store: ReturnType<typeof useFileManagerStore>;
  selectionProblem: ReturnType<typeof useCommanderEditor>["selectionProblem"];
  selected: ReturnType<typeof useCommanderEditor>["selected"];
  source: ReturnType<typeof useCommanderEditor>["source"];
  busy: ReturnType<typeof useCommanderEditor>["busy"];
  other: ReturnType<typeof useCommanderEditor>["other"];
  remoteMoveReason: string;
  crossHostReason: string;
  transferProblem: ReturnType<typeof useCommanderEditor>["transferProblem"];
  scope: ReturnType<typeof useCommanderEditor>["scope"];
  root: Readonly<Ref<HTMLElement | null>>;
  hiddenMarks: ReturnType<typeof useCommanderEditor>["hiddenMarks"];
  pending: ReturnType<typeof useCommanderEditor>["pending"];
  appStore: ReturnType<typeof useAppStore>;
  sftp: ReturnType<typeof useCommanderSftp>;
  platform: Readonly<Ref<string>>;
  conflicts: Readonly<Ref<InstanceType<typeof FileCommanderConflicts> | null>>;
  panels: Ref<PanelState[]>;
  focus: () => void;
  activeIndex: Ref<0 | 1>;
  terminalSessionId: Readonly<Ref<string>>;
  terminalOpen: Ref<boolean>;
  terminalWantsFocus: Ref<boolean>;
  termStore: ReturnType<typeof useTerminalStore>;
  hostedPanel: Readonly<Ref<{ workspaceId: string; panel: { id: string } } | null>>;
  editorOpen: Ref<boolean>;
  closeEditor: ReturnType<typeof useCommanderEditor>["closeEditor"];
  quickViewOpen: Ref<boolean>;
  closeCompare: () => void;
  narrowShowsView: Ref<boolean>;
  terminalShown: Readonly<Ref<boolean>>;
  props: { narrow?: boolean; hostViewId?: string };
  ownerWorkspace: Readonly<Ref<WorkspaceState | null>>;
  selectHostedPanel: (panelId: string) => void;
}

export function useCommanderTransfers(ctx: CommanderTransfersDeps) {
  const {
    rootName,
    store,
    selectionProblem,
    selected,
    source,
    busy,
    other,
    remoteMoveReason,
    crossHostReason,
    transferProblem,
    scope,
    root,
    hiddenMarks,
    pending,
    appStore,
    sftp,
    platform,
    conflicts,
    panels,
    focus,
    activeIndex,
    terminalSessionId,
    terminalOpen,
    terminalWantsFocus,
    termStore,
    hostedPanel,
    editorOpen,
    closeEditor,
    quickViewOpen,
    closeCompare,
    narrowShowsView,
    terminalShown,
    props,
    ownerWorkspace,
    selectHostedPanel,
  } = ctx;

  function locationLabel(path: string, host?: RemoteSource) {
    if (host) return host.label + ":" + remotePath(path);
    return path ? (rootName.value === "/" ? "/" : rootName.value + "/") + path : rootName.value;
  }

  // Keep the source independent of the cursor and destination after Tab or navigation.
  type CopiedSelection = { path: string; entries: CommanderEntry[]; remote?: RemoteSource };

  const copied = ref<CopiedSelection | null>(null);

  function copySelection() {
    copied.value = null;
    store.clearClipboard();
    if (selectionProblem.value) {
      void store.notifyOpError("Cannot copy", selectionProblem.value);
      return;
    }
    if (selected.value.length)
      copied.value = { path: source.value.path, entries: [...selected.value], remote: source.value.remote };
  }

  async function transferSelected(op: "copy" | "move", dropPath?: string, paste?: CopiedSelection) {
    if (busy.value) return;
    const panel = source.value;
    const target = paste ? panel : other.value;
    const entries = paste?.entries ?? selected.value;
    const targetDir = dropPath ?? target.path;
    const verb = op === "copy" ? "Copy" : "Move";
    const sending = paste ? paste.remote : panel.remote;
    const receiving = target.remote;
    const host = sending ?? receiving;
    const problem = host
      ? op === "move"
        ? remoteMoveReason
        : sending && receiving
          ? crossHostReason
          : paste
            ? ""
            : selectionProblem.value
      : paste
        ? store.transferProblem(entries, targetDir)
        : dropPath === undefined
          ? transferProblem.value
          : selectionProblem.value || store.transferProblem(entries, targetDir);
    if (problem) {
      await store.notifyOpError(verb + " not possible", problem);
      return;
    }
    if (!entries.length || target.loading || target.error) return;
    const requestScope = scope.value;
    const fromToken = panel.loadToken;
    const toToken = target.loadToken;
    const marks = panel.marked;
    const current = () =>
      root.value &&
      scope.value === requestScope &&
      panel === source.value &&
      target === (paste ? source.value : other.value) &&
      fromToken === panel.loadToken &&
      toToken === target.loadToken &&
      (paste
        ? copied.value === paste
        : !hiddenMarks.value &&
          selected.value.length === entries.length &&
          selected.value.every((entry, index) => entry === entries[index]));
    pending.value = true;
    try {
      if (host) {
        const from = paste?.path ?? panel.path;
        const direction = sending ? "download" : "upload";
        const what = entries.length === 1 ? entries[0].name : entries.length + " items";
        const confirmed = await appStore.confirmInApp({
          title: (sending ? "Download " : "Upload ") + what,
          message: locationLabel(from, sending) + " → " + locationLabel(targetDir, receiving),
          confirmLabel: sending ? "Download" : "Upload",
          cancelLabel: "Cancel",
          danger: false,
          focusConfirm: true,
        });
        if (!confirmed || !current()) return;
        const started = await sftp.transfer(
          host,
          {
            ...sshTarget(host),
            direction,
            localRoot: store.rootPath,
            localDirectory: sending ? targetDir : from,
            remoteDirectory: remotePath(sending ? from : targetDir),
            names: entries.map((entry) => entry.name),
          },
          () => !!current(),
        );
        if (started && paste && copied.value === paste) copied.value = null;
        return;
      }
      const listing = await store.listDirectory(targetDir);
      if (!current()) {
        if (root.value)
          await store.notifyOpError(verb + " cancelled", "The folder or selection changed. Review it and try again.");
        return;
      }
      const keyOf = (name: string) => (platform.value === "win32" ? name.toLowerCase() : name);
      const existing = new Set(listing.entries.map((entry) => keyOf(entry.name)));
      const collisions = entries.filter((entry) => existing.has(keyOf(entry.name)));
      const what = entries.length === 1 ? '"' + entries[0].name + '"' : entries.length + " items";
      const route =
        locationLabel(paste?.path ?? panel.path) +
        " → " +
        locationLabel(targetDir) +
        (listing.truncated ? "\nOnly part of this folder could be checked for matching names." : "");
      const policy =
        op === "copy" ? "Existing names get a separate copy." : "Files with matching names cannot be moved.";
      const skip = new Set<string>();
      if (collisions.length) {
        const choice = await conflicts.value?.choose(op, route, entries, collisions);
        if (!choice) return;
        for (const path of choice) skip.add(path);
      } else {
        const confirmed = await appStore.confirmInApp({
          title: verb + " " + what,
          message: route + "\n\n" + policy,
          confirmLabel: verb,
          cancelLabel: "Cancel",
          danger: false,
          focusConfirm: true,
        });
        if (!confirmed) return;
      }
      if (!current()) {
        if (root.value)
          await store.notifyOpError(verb + " cancelled", "The folder or selection changed. Review it and try again.");
        return;
      }
      const done = await store.transferEntries(op, entries, targetDir, requestScope, skip);
      if (paste) {
        if (copied.value === paste && done.length) copied.value = null;
        for (const side of panels.value) {
          if (side.path === paste.path) for (const key of done) side.marked.delete(key);
        }
      } else for (const key of done) marks.delete(key);
    } catch (err) {
      await store.notifyOpError(verb + " failed", (err as Error)?.message || String(err));
    } finally {
      pending.value = false;
      if (root.value && source.value === panel && document.activeElement === document.body) focus();
    }
  }

  function activeFolder(): string {
    const root = store.rootPath.replace(/\\/g, "/");
    const path = panels.value[activeIndex.value].path;
    return path ? `${root.replace(/\/$/, "")}/${path}` : root;
  }

  function releaseTerminalSession() {
    if (terminalSessionId.value && appStore.activeSessionId === terminalSessionId.value)
      appStore.activeSessionId = null;
  }

  function hideTerminal() {
    terminalOpen.value = false;
    terminalWantsFocus.value = false;
    releaseTerminalSession();
  }

  async function focusTerminal() {
    const sessionId = terminalSessionId.value;
    if (!sessionId) return;
    terminalWantsFocus.value = true;
    appStore.activeSessionId = sessionId;
    await nextTick();
    await nextTick();
    termStore.focusActiveTerminal();
  }

  async function showTerminal(): Promise<boolean> {
    if (!hostedPanel.value) return false;
    if (editorOpen.value && !(await closeEditor())) return false;
    quickViewOpen.value = false;
    closeCompare();
    terminalOpen.value = true;
    narrowShowsView.value = true;
    await focusTerminal();
    return true;
  }

  function toggleTerminal(): boolean {
    if (!hostedPanel.value) return false;
    if (terminalShown.value) {
      hideTerminal();
      narrowShowsView.value = false;
      focus();
    } else void showTerminal();
    return true;
  }

  function onTerminalFocusIn() {
    terminalWantsFocus.value = true;
    if (terminalSessionId.value) appStore.activeSessionId = terminalSessionId.value;
  }

  async function launchHostedTerminal(command: string, title: string, folder = activeFolder()) {
    try {
      if (!props.hostViewId) throw new Error("This Files tab cannot host a terminal.");
      if (!ownerWorkspace.value) throw new Error("This Files tab has no workspace.");
      const ownerId = ownerWorkspace.value.id;
      const viewId = await appStore.openHostedTerminal(ownerId, props.hostViewId, { cwd: folder, command, title });
      selectHostedPanel(viewId.slice(ownerId.length + 1));
      await showTerminal();
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-commander: opening a terminal failed", { path: folder, command, err: message });
      void store.notifyOpError("Could not open a terminal", message);
    }
  }

  return {
    locationLabel,
    copied,
    copySelection,
    transferSelected,
    activeFolder,
    releaseTerminalSession,
    hideTerminal,
    focusTerminal,
    showTerminal,
    toggleTerminal,
    onTerminalFocusIn,
    launchHostedTerminal,
  };
}
