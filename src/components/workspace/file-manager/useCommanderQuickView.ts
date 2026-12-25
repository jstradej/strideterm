import { type CommanderEntry } from "./commander-helpers.js";
import { target as sshTarget, remotePath } from "./commander-sftp.js";
import { rlog } from "../../../lib/renderer-log.js";
import { watch } from "vue";
import type { Ref } from "vue";
import type { PanelState } from "./commander-helpers.js";
import type { CommanderRow } from "./commander-helpers.js";
import type { QuickViewState } from "./commander-helpers.js";
import type { useCommanderSftp } from "./commander-sftp.js";
import type { useFileManagerStore } from "../../../stores/file-manager.js";
import type { useAppStore } from "../../../stores/app.js";
import type { useCommanderEditor } from "./useCommanderEditor.js";

export interface CommanderQuickViewDeps {
  editorOpen: Ref<boolean>;
  closeEditor: ReturnType<typeof useCommanderEditor>["closeEditor"];
  closeCompare: () => void;
  hideTerminal: () => void;
  quickViewOpen: Ref<boolean>;
  narrowShowsView: Ref<boolean>;
  store: ReturnType<typeof useFileManagerStore>;
  source: ReturnType<typeof useCommanderEditor>["source"];
  cursorEntry: Readonly<Ref<CommanderEntry | null>>;
  quickView: Ref<QuickViewState>;
  cursorRow: Readonly<Ref<CommanderRow | null>>;
  appStore: ReturnType<typeof useAppStore>;
  panels: Ref<PanelState[]>;
  activeIndex: Ref<0 | 1>;
  sftp: ReturnType<typeof useCommanderSftp>;
  fmRename: ((entry: CommanderEntry) => void) | null;
  deleteTarget: ReturnType<typeof useCommanderEditor>["deleteTarget"];
  fmDelete: ((entry: CommanderEntry) => void) | null;
  deleteProblem: ReturnType<typeof useCommanderEditor>["deleteProblem"];
  fmCreateDir: ((_path: string) => void) | null;
}

export function useCommanderQuickView(ctx: CommanderQuickViewDeps) {
  const {
    editorOpen,
    closeEditor,
    closeCompare,
    hideTerminal,
    quickViewOpen,
    narrowShowsView,
    store,
    source,
    cursorEntry,
    quickView,
    cursorRow,
    appStore,
    panels,
    activeIndex,
    sftp,
    fmRename,
    deleteTarget,
    fmDelete,
    deleteProblem,
    fmCreateDir,
  } = ctx;

  const QUICK_VIEW_MAX_CHARS = 200_000;

  const QUICK_VIEW_DELAY_MS = 150;

  async function openQuickView() {
    if (editorOpen.value && !(await closeEditor())) return;
    closeCompare();
    hideTerminal();
    quickViewOpen.value = true;
    narrowShowsView.value = true;
  }

  function closeQuickView() {
    quickViewOpen.value = false;
    narrowShowsView.value = false;
  }

  function toggleQuickView() {
    if (quickViewOpen.value) closeQuickView();
    else void openQuickView();
  }

  let quickViewTimer: ReturnType<typeof setTimeout> | null = null;

  let quickViewToken = 0;

  // Cache only the last few image sources in this pane. A refresh also invalidates
  // files replaced in-place with the same timestamp and length.
  const recentImages = new Map<string, string>();

  function imageKey(entry: CommanderEntry) {
    return JSON.stringify([
      store.rootPath,
      source.value.remote?.workspaceId,
      source.value.remote?.panelId,
      entry.relativePath,
      entry.modifiedAt,
      entry.size,
    ]);
  }

  function rememberImage(key: string, src: string) {
    if (src.length > 1024 * 1024) return;
    recentImages.delete(key);
    recentImages.set(key, src);
    if (recentImages.size > 8) recentImages.delete(recentImages.keys().next().value!);
  }

  async function runQuickView() {
    const token = ++quickViewToken;
    const requestRoot = store.rootPath;
    const entry = cursorEntry.value;
    if (!entry) {
      quickView.value = { status: "none", name: cursorRow.value?.parent ? ".." : "" };
      return;
    }
    if (entry.kind === "directory") {
      quickView.value = { status: "directory", name: entry.name };
      return;
    }
    const key = imageKey(entry);
    const cached = recentImages.get(key);
    if (cached) {
      quickView.value = { status: "image", name: entry.name, src: cached };
      return;
    }
    quickView.value = { status: "loading", name: entry.name };
    try {
      const host = source.value.remote;
      if (host) {
        const preview = await window.strideterm.sshFilePreview({
          ...sshTarget(host),
          path: remotePath(entry.relativePath),
        });
        if (token !== quickViewToken || requestRoot !== store.rootPath) return;
        if (preview.kind === "image") {
          rememberImage(key, preview.src);
          quickView.value = { status: "image", name: entry.name, src: preview.src };
        } else if (preview.kind === "text") {
          quickView.value = { status: "text", name: entry.name, content: preview.text.slice(0, QUICK_VIEW_MAX_CHARS) };
        } else quickView.value = { status: "binary", name: entry.name };
        return;
      }
      const result = await store.fetchPreview(entry.relativePath);
      if (token !== quickViewToken || requestRoot !== store.rootPath) return;
      if (result.kind === "text") {
        quickView.value = { status: "text", name: entry.name, content: result.content.slice(0, QUICK_VIEW_MAX_CHARS) };
      } else if (result.kind === "image") {
        const src = result.imageSrc;
        if (!src || (!src.startsWith("data:image/") && !(src.startsWith("file:") && !appStore.isRemoteTransport))) {
          quickView.value = { status: "error", name: entry.name, message: "No image preview available for this file." };
          return;
        }
        rememberImage(key, src);
        quickView.value = { status: "image", name: entry.name, src };
      } else if (result.kind === "empty") {
        quickView.value = { status: "empty", name: entry.name };
      } else if (result.kind === "error") {
        quickView.value = { status: "error", name: entry.name, message: result.content };
      } else {
        quickView.value = { status: "binary", name: entry.name };
      }
    } catch (err) {
      if (token !== quickViewToken || requestRoot !== store.rootPath) return;
      const message = (err as Error)?.message || "Failed to load preview";
      quickView.value = { status: "error", name: entry.name, message };
      rlog("warn", "file-commander: quick view failed", { path: entry.relativePath, err: message });
    }
  }

  watch(
    () =>
      [
        quickViewOpen.value,
        cursorRow.value?.key ?? null,
        store.rootPath,
        store.listingRevision,
        panels.value[activeIndex.value]?.remote?.panelId,
      ] as const,
    (next, previous) => {
      if (quickViewTimer) clearTimeout(quickViewTimer);
      quickViewTimer = null;
      // Invalidate immediately, including while waiting for a held arrow key to settle.
      quickViewToken += 1;
      if (previous && (previous[2] !== next[2] || previous[3] !== next[3])) recentImages.clear();
      if (!next[0]) {
        quickView.value = { status: "none", name: "" };
        return;
      }
      const entry = cursorEntry.value;
      if (!previous?.[0] || (entry && recentImages.has(imageKey(entry)))) {
        void runQuickView();
        return;
      }
      const photo = /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(entry?.name ?? "");
      quickViewTimer = setTimeout(() => void runQuickView(), photo ? 32 : QUICK_VIEW_DELAY_MS);
    },
  );

  function renameCursor() {
    if (source.value.remote && cursorEntry.value)
      return sftp.prompt(source.value.remote, source.value.path, cursorEntry.value);
    if (cursorEntry.value) fmRename?.(cursorEntry.value);
  }

  function deleteCursor() {
    if (source.value.remote && deleteTarget.value) return void sftp.remove(source.value.remote, deleteTarget.value);
    if (deleteTarget.value) fmDelete?.(deleteTarget.value);
    else if (deleteProblem.value) void store.notifyOpError("Cannot delete", deleteProblem.value);
  }

  function createFolder() {
    // F7 needs only the destination, which is already known during a refresh.
    if (!store.rootPath || source.value.error) {
      void store.notifyOpError("Cannot create folder", source.value.error || "No folder is open.");
      return;
    }
    if (source.value.remote) {
      if (!source.value.loading) sftp.prompt(source.value.remote, source.value.path);
      return;
    }
    fmCreateDir?.(source.value.path);
  }

  function disposeQuickView() {
    if (quickViewTimer) clearTimeout(quickViewTimer);
    quickViewToken += 1;
  }

  return {
    openQuickView,
    closeQuickView,
    toggleQuickView,
    recentImages,
    renameCursor,
    deleteCursor,
    createFolder,
    disposeQuickView,
  };
}
