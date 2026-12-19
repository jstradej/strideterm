import { useAppStore } from "../stores/app.js";

export async function ensureFilesTab(workspaceId: string): Promise<void> {
  const app = useAppStore();
  if (app.activeWorkspace?.id !== workspaceId) throw new Error("The active workspace changed.");
  if (!app.activeWorkspace.panels?.some((panel: { command?: string }) => panel.command === "__files__")) {
    await app.quickAddTemplateTab("__files__", "Files", "", { workspaceId });
  }
  if (app.activeWorkspace?.id !== workspaceId) throw new Error("The active workspace changed.");
}
