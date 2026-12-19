import { nextTick, type InjectionKey } from "vue";
import { isProviderInboxKind } from "../../electron/shared/review-providers.js";
import type { useAppStore } from "../stores/app.js";
import { isPeerWindow } from "../window-backend.js";

export const commanderWindowKey: InjectionKey<() => void> = Symbol("open-commander-window");

export async function openCommander(store: ReturnType<typeof useAppStore>, newWindow: boolean) {
  const workspace = store.activeWorkspace;
  if (!workspace?.cwd || workspace.kind === "docker" || isProviderInboxKind(workspace.kind)) {
    throw new Error("Choose a workspace with a local folder first.");
  }
  if (newWindow) {
    if (
      isPeerWindow() ||
      store.isRemoteTransport ||
      !window.strideterm?.createWindow ||
      !store.myWindowId ||
      !store.myActiveProfileId
    ) {
      throw new Error("Open a new Commander window from the local desktop app.");
    }
    const result = await window.strideterm.createWindow(store.myActiveProfileId, {
      cloneFromWindowId: store.myWindowId,
      commander: true,
    });
    if (!result?.windowId) throw new Error(result?.error || "Could not create a new window.");
    return;
  }
  const { useFileManagerStore } = await import("../stores/file-manager.js");
  if (store.activeWorkspace?.id !== workspace.id) return;
  const panels = ((workspace.panels as { command?: string; id: string }[]) || []).filter(
    (p) => p.command === "__files__",
  );
  const existing = panels.find((p) => store.activeViewId === `files:${p.id}`) ?? panels[0];
  if (existing) await store.activateView(`files:${existing.id}`);
  else await store.quickAddTemplateTab("__files__", "Files", "", { workspaceId: workspace.id });
  if (store.activeWorkspace?.id !== workspace.id || !store.activeViewId?.startsWith("files:")) {
    throw new Error("Could not activate Files in this workspace.");
  }
  useFileManagerStore().layoutMode = "commander";
  await nextTick();
  // Reclaim focus when the already-active Commander was opened from the sidebar.
  document.querySelector<HTMLElement>("[data-active-files] .fc")?.focus();
}
