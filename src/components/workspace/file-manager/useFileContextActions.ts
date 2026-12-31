import { computed, nextTick, ref, onMounted, onBeforeUnmount, type Ref } from "vue";
import {
  ClipboardCopy,
  Copy,
  Download,
  ExternalLink,
  FilePlus,
  FolderPlus,
  Pencil,
  RefreshCw,
  TextCursorInput,
  Trash2,
  Upload,
} from "@lucide/vue";
import { useAppStore } from "../../../stores/app.js";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import type { TabTemplate } from "../../../app/tab-templates.js";
import { rlog } from "../../../lib/renderer-log.js";
import { canSaveHostFiles, readHostFile, saveBlobAsDownload } from "../../../lib/attachment-download.js";
import { requestWorkspaceFileCapabilities, saveHostFileToPhone } from "../../../lib/mobile-workspace-files.js";
import type FileCommander from "./FileCommander.vue";
import type { CommanderEntry } from "./commander-helpers.js";

export interface FileContextActionsDeps {
  appStore: ReturnType<typeof useAppStore>;
  store: ReturnType<typeof useFileManagerStore>;
  ownerWorkspaceId: Readonly<Ref<string | null | undefined>> | null;
  commanderRef: Readonly<Ref<InstanceType<typeof FileCommander> | null>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fileContextMenu: Ref<{ x: number; y: number; background?: boolean; entry: Record<string, any> } | null>;
  createDialog: Ref<{ type: string; name: string; targetPath: string } | null>;
  createInput: Readonly<Ref<HTMLInputElement | null>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  renameDialog: Ref<{ entry: Record<string, any>; newName: string } | null>;
  renameInput: Readonly<Ref<HTMLInputElement | null>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deleteDialog: Ref<{ entry: Record<string, any> } | null>;
  isNarrow: Readonly<Ref<boolean>>;
  mobilePane: Ref<"tree" | "editor" | "list" | "preview">;
  showToast: (message: string, ms?: number) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onOpenEdit: (entry: Record<string, any>) => void;
  openUploadPicker: (path?: string) => void;
}

export function useFileContextActions(ctx: FileContextActionsDeps) {
  const {
    appStore,
    store,
    ownerWorkspaceId,
    commanderRef,
    fileContextMenu,
    createDialog,
    createInput,
    renameDialog,
    renameInput,
    deleteDialog,
    isNarrow,
    mobilePane,
    showToast,
    onOpenEdit,
    openUploadPicker,
  } = ctx;

  async function onCtxForgetAccess() {
    dismissMenu();
    if (await commanderRef.value?.forgetFolderAccess()) showToast("Folder access forgotten for this workspace");
  }

  const remoteActions = computed(() => {
    const commander = commanderRef.value;
    const menu = fileContextMenu.value;
    if (!menu || !commander?.remoteActive) return [];
    return [
      ...(!menu.background && menu.entry.kind === "file"
        ? [
            { label: "Quick View (F3)", icon: ExternalLink, run: commander.toggleQuickView },
            { label: "Edit (F4)", icon: Pencil, run: commander.toggleEditor },
          ]
        : []),
      ...(!menu.background
        ? [
            {
              label: "Copy to other panel (F5)",
              icon: Download,
              run: commander.copyToOther,
              disabled: !commander.transferable,
            },
            { label: "Rename (F2)", icon: TextCursorInput, run: commander.renameCursor },
            { label: "Delete (F8)", icon: Trash2, run: commander.deleteCursor, disabled: !commander.deleteTarget },
          ]
        : []),
      { label: "Upload files here…", icon: Upload, run: commander.remoteUpload },
      { label: "Copy Remote Path", icon: ClipboardCopy, run: () => copyText("/" + menu.entry.relativePath) },
      ...(!menu.background ? [{ label: "Copy Name", icon: Copy, run: () => onCtxCopyName(menu.entry.name) }] : []),
      { label: "New File…", icon: FilePlus, run: commander.remoteCreateFile },
      { label: "New Folder…", icon: FolderPlus, run: commander.createFolder },
      { label: "Refresh", icon: RefreshCw, run: commander.refreshRemote },
    ];
  });

  function onCtxRefresh() {
    dismissMenu();
    void store.refresh();
  }

  function repositionAgentMenu() {
    if (fileContextMenu.value) fileContextMenu.value = { ...fileContextMenu.value };
  }

  // Context menu actions
  function dismissMenu() {
    fileContextMenu.value = null;
  }

  function onCtxOpen() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry) return;
    if (entry.kind === "directory") store.navigate(entry.relativePath as string);
    else if (store.layoutMode === "commander") void commanderRef.value?.openInEditor(entry as CommanderEntry);
    else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store.selectEntry(entry as any);
    }
  }

  function onCtxEdit() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry?.kind === "file" && store.layoutMode === "commander")
      void commanderRef.value?.openInEditor(entry as CommanderEntry);
    else if (entry?.kind === "file")
      store
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .selectEntry(entry as any)
        .then((selected) => (selected ? store.startEdit() : undefined))
        .catch((err: unknown) => {
          rlog("warn", "file-manager: selectEntry before edit failed", { err: (err as Error)?.message || String(err) });
        });
  }

  function onCtxDiff() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry?.kind !== "file") return;
    // The diff view lives in the editor layout, so a diff started from the commander switches to it.
    if (store.layoutMode === "commander") applyLayout("editor");
    store.openDiff(entry as Parameters<typeof store.openDiff>[0]);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function absolutePathFor(entry: Record<string, any> | null | undefined) {
    const root = store.rootPath.replace(/\\/g, "/");
    return entry?.relativePath ? `${root.replace(/\/$/, "")}/${entry.relativePath as string}` : root;
  }

  function onCtxCopyPath() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry) return;
    const path = absolutePathFor(entry);
    copyText(path).then((ok) => showToast(ok ? `Copied: ${path}` : "Could not copy path"));
  }

  function onCtxCopyRelativePath() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry) return;
    const rel = entry.relativePath as string;
    copyText(rel).then((ok) => showToast(ok ? `Copied: ${rel}` : "Could not copy path"));
  }

  async function onCtxCopyName(name: string) {
    dismissMenu();
    if (!name) return;
    showToast((await copyText(name)) ? `Copied: ${name}` : "Could not copy name");
  }

  async function onCtxOpenTerminal() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry || entry.kind !== "directory") return;
    try {
      if (store.layoutMode === "commander" && commanderRef.value) {
        await commanderRef.value.openTerminalAt(absolutePathFor(entry));
        return;
      }
      await appStore.quickAddTab(absolutePathFor(entry));
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-manager: opening a terminal failed", { err: message });
      await store.notifyOpError("Could not open a terminal", message);
    }
  }

  async function onCtxOpenAgent() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry || entry.kind !== "directory") return;
    try {
      await commanderRef.value?.openAgentAt(absolutePathFor(entry));
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-manager: opening an agent failed", { err: message });
      await store.notifyOpError("Could not open an agent", message);
    }
  }

  async function onCtxOpenAgentTemplate(agent: TabTemplate) {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry || entry.kind !== "directory") return;
    try {
      await appStore.quickAddTemplateTab(agent.command || "", agent.title || "Agent", absolutePathFor(entry), {
        workspaceId: ownerWorkspaceId?.value || appStore.myActiveWorkspaceId,
      });
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      rlog("warn", "file-manager: opening an agent failed", { err: message });
      await store.notifyOpError("Could not open an agent", message);
    }
  }

  function onCtxCopy() {
    commanderRef.value?.clearCopied();
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store.copyToClipboard(entry as any);
      showToast(`Copied "${entry.name as string}" to clipboard`);
    }
  }

  function onCtxCut() {
    commanderRef.value?.clearCopied();
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store.cutToClipboard(entry as any);
      showToast(`Cut "${entry.name as string}"`);
    }
  }

  function onCtxPaste() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    const targetDir = entry
      ? entry.kind === "directory"
        ? (entry.relativePath as string)
        : parentPath(entry.relativePath as string)
      : store.currentPath;
    if (commanderRef.value?.copied) commanderRef.value.pasteCopied(targetDir);
    else void store.pasteEntry(targetDir);
  }

  function onCtxRename() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry) {
      renameDialog.value = { entry, newName: entry.name as string };
      nextTick(() => renameInput.value?.focus());
    }
  }

  function onCtxDelete() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (store.layoutMode === "commander") commanderRef.value?.deleteCursor();
    else if (entry) deleteDialog.value = { entry };
  }

  const nativeFiles = ref({ save: false, upload: false, streamSave: false });
  let stopListening: (() => void) | undefined;
  onMounted(() => {
    stopListening = requestWorkspaceFileCapabilities((capabilities) => {
      nativeFiles.value = capabilities;
    });
  });
  onBeforeUnmount(() => stopListening?.());
  const canUpload = computed(() => !window.StridetermHost?.postMessage || nativeFiles.value.upload);
  const canCopyToThisComputer = computed(() => canSaveHostFiles(appStore.getApi(), nativeFiles.value.save));

  async function onCtxCopyToThisComputer() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry?.kind !== "file") return;
    const name = entry.name as string;
    const api = appStore.getApi();
    const file = { rootPath: store.rootPath, relativePath: entry.relativePath as string };
    const notifications = useNotificationStore();
    const phone = nativeFiles.value.save;
    const progress = notifications.pushEphemeralToast({
      title: phone ? "Saving to phone" : "Copying to this computer",
      body: name,
      durationMs: 0,
    });
    try {
      if (phone) {
        if (
          !api?.fileReadChunk ||
          !(await saveHostFileToPhone(api.fileReadChunk, file, name, nativeFiles.value.streamSave))
        )
          return;
      } else {
        const blob = await readHostFile(api, file);
        saveBlobAsDownload(blob, name);
      }
      notifications.pushEphemeralToast({ title: phone ? "Saved to phone" : "Saved to this computer", body: name });
    } catch (cause) {
      notifications.showError(phone ? "Save to phone failed" : "Copy to this computer failed", cause);
    } finally {
      notifications.dismissPersistentToast(progress);
    }
  }

  async function onCtxGitIgnore() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (!entry?.relativePath || !store.gitIsRepo) return;
    const rootPath = store.rootPath;
    try {
      const api = appStore.getApi();
      if (!api?.fileGitIgnore) throw new Error("This host cannot update .gitignore.");
      await api.fileGitIgnore({ rootPath, relativePath: entry.relativePath, isDirectory: entry.kind === "directory" });
      if (rootPath === store.rootPath) await store.refresh();
      showToast("Updated .gitignore");
    } catch (error) {
      useNotificationStore().showError("Failed to update .gitignore", error);
    }
  }

  function onCtxReveal() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (entry) store.openInExplorer(entry as any);
  }

  function onCtxNewFile() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    onCreateFile(
      entry ? (entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath)) : store.currentPath,
    );
  }

  function onCtxNewFolder() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    onCreateDir(
      entry ? (entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath)) : store.currentPath,
    );
  }

  function parentPath(path: string) {
    return path.split("/").filter(Boolean).slice(0, -1).join("/");
  }

  function onHeaderAction(action: { action: string }) {
    if (action.action === "refresh") store.refresh();
  }

  function applyLayout(mode: "editor" | "browser" | "commander") {
    store.layoutMode = mode;
    try {
      localStorage.setItem("files.layoutMode", mode);
    } catch {
      // Layout remains available for this session when storage is disabled.
    }
  }

  function setLayout(mode: "editor" | "browser" | "commander") {
    if (store.layoutMode === mode) return;
    applyLayout(mode);
    if (mode === "editor" && store.activeTabPath) void store.activateTab(store.activeTabPath);
    if (mode !== "editor") void store.navigate(store.currentPath);
    if (mode === "commander") nextTick(() => commanderRef.value?.focus());
  }

  function onEditorTreeFileSelect() {
    if (isNarrow.value) mobilePane.value = "editor";
  }

  function onMobileBrowserDirectory() {
    if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "list";
  }

  async function onMobileBrowserNavigate(path: string) {
    await store.navigate(path);
    if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "list";
  }

  async function onMobileBrowserSelect(entry: Parameters<typeof store.selectEntry>[0]) {
    await store.selectEntry(entry);
    if (isNarrow.value && store.layoutMode === "browser" && entry.kind === "file") mobilePane.value = "preview";
  }

  function onMobileBrowserOpenEdit(entry: Parameters<typeof onOpenEdit>[0]) {
    onOpenEdit(entry);
    if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "preview";
  }

  async function toggleHidden() {
    store.showHidden = !store.showHidden;
    for (const [path, node] of store.treeNodes) {
      if (node.expanded) await store.expandTreeNode(path);
    }
  }

  function onCreateFile(targetPath = commanderRef.value?.uploadPath ?? store.currentPath) {
    if (commanderRef.value?.remoteActive) return commanderRef.value.remoteCreateFile();
    createDialog.value = { type: "file", name: "", targetPath };
    nextTick(() => createInput.value?.focus());
  }

  function onCreateDir(targetPath = commanderRef.value?.uploadPath ?? store.currentPath) {
    if (commanderRef.value?.remoteActive) return commanderRef.value.createFolder();
    createDialog.value = { type: "dir", name: "", targetPath };
    nextTick(() => createInput.value?.focus());
  }

  function onCtxUpload() {
    const entry = fileContextMenu.value?.entry;
    dismissMenu();
    if (entry) openUploadPicker(entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath));
  }

  async function copyText(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to legacy path
    }
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      el.remove();
    }
  }

  return {
    onCtxForgetAccess,
    remoteActions,
    onCtxRefresh,
    repositionAgentMenu,
    dismissMenu,
    onCtxOpen,
    onCtxEdit,
    onCtxDiff,
    onCtxCopyPath,
    onCtxCopyRelativePath,
    onCtxCopyName,
    onCtxOpenTerminal,
    onCtxOpenAgent,
    onCtxOpenAgentTemplate,
    onCtxCopy,
    onCtxCut,
    onCtxPaste,
    onCtxRename,
    onCtxDelete,
    canUpload,
    canCopyToThisComputer,
    onCtxCopyToThisComputer,
    onCtxGitIgnore,
    onCtxReveal,
    onCtxNewFile,
    onCtxNewFolder,
    onHeaderAction,
    setLayout,
    onEditorTreeFileSelect,
    onMobileBrowserDirectory,
    onMobileBrowserNavigate,
    onMobileBrowserSelect,
    onMobileBrowserOpenEdit,
    toggleHidden,
    onCreateFile,
    onCreateDir,
    onCtxUpload,
  };
}
