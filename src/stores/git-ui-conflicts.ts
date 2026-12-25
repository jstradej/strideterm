import type { Transport, CallableTransport } from "../transport.js";
import { rlog } from "../lib/renderer-log.js";
import type { ConflictFileEntry, GitSnapshot, GitUiState } from "./git-ui-support.js";

export interface GitUiConflictsCtx {
  getApi: () => Transport | null;
  ensure: (workspaceId: string) => GitUiState;
  runGitAction: (
    workspaceId: string,
    busyAction: string,
    runner: () => Promise<unknown>,
    opts?: { label?: string; timeoutMs?: number; rootPath?: string; requireRefreshBeforeRetry?: boolean },
  ) => Promise<unknown>;
  refreshGit: (workspaceId: string) => Promise<void>;
  surfaceOperationCompletion: (workspaceId: string, rootPath: string, kind: string) => Promise<void>;
}

export function createGitUiConflicts(ctx: GitUiConflictsCtx) {
  const { getApi, ensure, runGitAction, refreshGit, surfaceOperationCompletion } = ctx;

  // --- Conflict resolution dialog ---

  function openConflictDialog(workspaceId: string, rootPath: string): void {
    const ui = ensure(workspaceId);
    ui.conflictDialog = { open: true, workspaceId, rootPath, conflicts: [], loading: false, error: "" };
    void loadConflicts(workspaceId);
  }

  function closeConflictDialog(workspaceId: string): void {
    const ui = ensure(workspaceId);
    if (ui.conflictDialog) ui.conflictDialog = { ...ui.conflictDialog, open: false };
    // The Conflicts tab disappears with the conflict state — land on Overview.
    if (ui.activeTab === "conflicts") ui.activeTab = "branch";
  }

  async function loadConflicts(workspaceId: string): Promise<void> {
    const ui = ensure(workspaceId);
    const dlg = ui.conflictDialog;
    if (!dlg) return;
    dlg.loading = true;
    dlg.error = "";
    try {
      const result = (await (getApi() as CallableTransport).gitListConflicts({
        workspaceId,
        rootPath: dlg.rootPath,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      })) as Record<string, any>;
      // Backend (git-manager.listConflicts) returns the list under `entries`.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pending: Record<string, any>[] = result?.entries || result?.conflicts || [];
      const pendingPaths = new Set(pending.map((e) => e.path as string));
      // Merge: existing resolved files stay; pending files update/add
      const existingByPath = new Map(dlg.conflicts.map((c) => [c.path, c]));
      const merged: ConflictFileEntry[] = [];
      // Add/update all pending entries
      for (const p of pending) {
        merged.push({
          path: p.path as string,
          conflictType: (p.conflictType as string) || "both-modified",
          stages: (p.stages as number[]) || [],
          binary: (p.binary as boolean) || false,
          resolved: false,
        });
      }
      // Keep previously-known entries that are now resolved (no longer pending)
      for (const existing of existingByPath.values()) {
        if (!pendingPaths.has(existing.path)) {
          merged.push({ ...existing, resolved: true });
        }
      }
      // Sort: pending first, then resolved
      merged.sort((a, b) => {
        if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
        return a.path.localeCompare(b.path);
      });
      dlg.conflicts = merged;
      rlog("info", "[git-ui] loadConflicts", {
        workspaceId,
        count: merged.length,
        binary: merged.filter((c) => c.binary).length,
        paths: merged.slice(0, 40).map((c) => c.path),
      });
    } catch (err) {
      dlg.error = (err as Error)?.message || "Failed to load conflicts.";
      rlog("error", "[git-ui] loadConflicts failed", { workspaceId, error: dlg.error });
    } finally {
      dlg.loading = false;
    }
  }

  async function resolveConflictFile(
    workspaceId: string,
    filePath: string,
    mode: "ours" | "theirs" | "delete" | "manual",
    content?: string,
  ): Promise<void> {
    const ui = ensure(workspaceId);
    const dlg = ui.conflictDialog;
    if (!dlg) return;
    await runGitAction(
      workspaceId,
      `resolve:${filePath}`,
      () =>
        (getApi() as CallableTransport).gitResolveConflict({
          workspaceId,
          rootPath: dlg.rootPath,
          filePath,
          mode,
          content,
        }),
      { rootPath: dlg.rootPath, requireRefreshBeforeRetry: true },
    );
    await loadConflicts(workspaceId);
  }

  async function unresolveConflictFile(workspaceId: string, filePath: string): Promise<void> {
    const ui = ensure(workspaceId);
    const dlg = ui.conflictDialog;
    if (!dlg) return;
    await runGitAction(
      workspaceId,
      `unresolve:${filePath}`,
      () => (getApi() as CallableTransport).gitUnresolveConflict({ workspaceId, rootPath: dlg.rootPath, filePath }),
      { rootPath: dlg.rootPath, requireRefreshBeforeRetry: true },
    );
    await loadConflicts(workspaceId);
  }

  async function skipConflictCommit(workspaceId: string): Promise<void> {
    const ui = ensure(workspaceId);
    const dlg = ui.conflictDialog;
    if (!dlg) return;
    const kind = await currentOperationKind(workspaceId, dlg.rootPath);
    await runGitAction(
      workspaceId,
      "skip",
      () => (getApi() as CallableTransport).gitSkipCommit({ workspaceId, rootPath: dlg.rootPath }),
      { rootPath: dlg.rootPath, requireRefreshBeforeRetry: true },
    );
    // After skip, check if there are more conflicts (rebase may pause again)
    await refreshGit(workspaceId);
    // Re-load the conflicts for the current (possibly new) stopped commit
    await loadConflicts(workspaceId);
    // If no more conflicts, close the dialog
    const after = ensure(workspaceId).conflictDialog;
    if (after && !after.loading && !after.conflicts.length) closeConflictDialog(workspaceId);
    await surfaceOperationCompletion(workspaceId, dlg.rootPath, kind);
  }

  async function continueAfterConflicts(workspaceId: string): Promise<void> {
    const ui = ensure(workspaceId);
    const dlg = ui.conflictDialog;
    if (!dlg) return;
    const kind = await currentOperationKind(workspaceId, dlg.rootPath);
    await runGitAction(
      workspaceId,
      "continue",
      () => (getApi() as CallableTransport).gitContinueOperation({ workspaceId, rootPath: dlg.rootPath }),
      { rootPath: dlg.rootPath, requireRefreshBeforeRetry: true },
    );
    // After continue, operation may stop again (next conflicting commit in rebase)
    await refreshGit(workspaceId);
    await loadConflicts(workspaceId);
    const after = ensure(workspaceId).conflictDialog;
    if (after && !after.loading && !after.conflicts.length) closeConflictDialog(workspaceId);
    await surfaceOperationCompletion(workspaceId, dlg.rootPath, kind);
  }

  async function currentOperationKind(workspaceId: string, rootPath: string): Promise<string> {
    const { useAppStore } = await import("./app.js");
    const snapshot = useAppStore().getGitSnapshot(workspaceId, rootPath) as GitSnapshot | null;
    return String((snapshot?.operationState as { kind?: string } | undefined)?.kind || "operation");
  }

  return {
    openConflictDialog,
    closeConflictDialog,
    loadConflicts,
    resolveConflictFile,
    unresolveConflictFile,
    skipConflictCommit,
    continueAfterConflicts,
  };
}
