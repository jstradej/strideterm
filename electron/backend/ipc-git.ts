import type { ipcMain } from "electron";
import { type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  reviewGitStartSchema,
  gitPayloadSchema,
  gitWorktreeCleanupPlanSchema,
  gitWorktreeCleanupSchema,
  gitWorktreePlanSchema,
  gitWorktreeStatusesSchema,
  gitWorktreeIntegrateSchema,
  gitTaskResultSchema,
  gitRefreshSchema,
  gitInterestSchema,
  gitDiffPreviewSchema,
  gitLogPageSchema,
  gitCommitSchema,
  gitStageFileSchema,
  gitStageHunkSchema,
  gitCommitStagedSchema,
  gitTagSchema,
  gitCherryPickSchema,
  gitSquashSchema,
  gitStashListSchema,
  gitStashFilesSchema,
  gitStashFileDiffSchema,
  gitStashApplySchema,
  gitStashDropSchema,
  gitStashBranchSchema,
  gitStashExportSchema,
  gitStashImportSchema,
  gitBranchListSchema,
  gitBranchDeleteSchema,
  gitRemoteBranchDeleteSchema,
  gitBranchRenameSchema,
  gitCheckoutRemoteSchema,
  gitLogGraphSchema,
  worktreeSchema,
  worktreePathPreviewSchema,
  removeWorktreeSchema,
  gitProviderForRemoteSchema,
} from "./ipc-schemas.js";

export interface GitIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
}

export function registerGitIpc(ctx: GitIpcCtx): void {
  const { runtime, handle, getWindowIdByWebContentsId } = ctx;

  // Starts a review Git operation and answers at once; the outcome arrives as
  // `review-git:operation` (and in the payload's `reviewGit`).
  handle("review-git:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-git:start" }, () =>
      runtime.startReviewGitOperation(validateIpc(reviewGitStartSchema, payload, "review-git:start"), windowId),
    );
  });
  handle("git:provider-for-remote", async (event, payload) => {
    // The window decides which profile's connections are searched (the viewer-profile check in the runtime).
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:provider-for-remote" }, async () =>
      runtime.gitProviderForRemote(
        validateIpc(gitProviderForRemoteSchema, payload, "git:provider-for-remote"),
        windowId,
      ),
    );
  });
  handle("git:refresh", async (_event, payload) =>
    withOperationPromise({ workspaceId: String(payload?.projectId || ""), opId: "git:refresh" }, () => {
      const p = validateIpc(gitRefreshSchema, payload, "git:refresh");
      const windowId = getWindowIdByWebContentsId?.(_event.sender.id);
      return runtime.refreshGitState(
        p.projectId || null,
        { force: p.force === true, rootPath: p.rootPath, ackOnly: p.ackOnly === true },
        windowId,
      );
    }),
  );
  handle("git:interest", async (event, payload) => {
    const p = validateIpc(gitInterestSchema, payload, "git:interest");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Git interest requires an owning window.");
    runtime.setGitInterest(p.viewId, p.workspaceId, p.rootPath, p.scope, p.active, windowId, p.generation);
    return { ok: true };
  });
  handle("git:fetch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:fetch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:fetch" }, () => runtime.gitFetch(p));
  });
  handle("git:pull", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:pull");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:pull" }, () => runtime.gitPull(p));
  });
  handle("git:push", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:push");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push" }, () => runtime.gitPush(p));
  });
  handle("git:checkout-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:checkout-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:checkout-branch" }, () =>
      runtime.gitCheckoutBranch(p),
    );
  });
  handle("git:create-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:create-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:create-branch" }, () =>
      runtime.gitCreateBranch(p),
    );
  });
  handle("git:merge-into-current", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:merge-into-current");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:merge-into-current" }, () =>
      runtime.gitMergeIntoCurrent(p),
    );
  });
  handle("git:rebase-onto", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:rebase-onto");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:rebase-onto" }, () =>
      runtime.gitRebaseOnto(p),
    );
  });
  handle("git:cherry-pick", async (_event, payload) => {
    const p = validateIpc(gitCherryPickSchema, payload, "git:cherry-pick");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:cherry-pick" }, () =>
      runtime.gitCherryPick(p),
    );
  });
  handle("git:squash-commits", async (_event, payload) => {
    const p = validateIpc(gitSquashSchema, payload, "git:squash-commits");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:squash-commits" }, () =>
      runtime.gitSquashCommits(p),
    );
  });
  handle("git:continue", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:continue");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:continue" }, () =>
      runtime.gitContinueOperation(p),
    );
  });
  handle("git:abort", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:abort");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:abort" }, () => runtime.gitAbortOperation(p));
  });
  handle("git:diff-preview", async (_event, payload) =>
    withOperationPromise({ opId: "git:diff-preview" }, () =>
      runtime.gitDiffPreview(validateIpc(gitDiffPreviewSchema, payload, "git:diff-preview")),
    ),
  );
  handle("git:worktree-cleanup-plan", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Worktree cleanup requires an owning window.");
    const p = validateIpc(gitWorktreeCleanupPlanSchema, payload, "git:worktree-cleanup-plan");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-cleanup-plan" }, () =>
      runtime.gitWorktreeCleanupPlan(p, windowId),
    );
  });
  handle("git:worktree-cleanup", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Worktree cleanup requires an owning window.");
    const p = validateIpc(gitWorktreeCleanupSchema, payload, "git:worktree-cleanup");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-cleanup" }, () =>
      runtime.gitWorktreeCleanup(p, windowId),
    );
  });
  handle("git:unmerged-worktrees", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    return runtime.gitUnmergedWorktrees(windowId);
  });
  handle("git:worktree-plan", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitWorktreePlanSchema, payload, "git:worktree-plan");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-plan" }, () =>
      runtime.gitWorktreePlan(p, windowId),
    );
  });
  handle("git:worktree-statuses", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitWorktreeStatusesSchema, payload, "git:worktree-statuses");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-statuses" }, () =>
      runtime.gitWorktreeStatuses(p, windowId),
    );
  });
  handle("git:worktree-integrate", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitWorktreeIntegrateSchema, payload, "git:worktree-integrate");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-integrate" }, () =>
      runtime.gitWorktreeIntegrate(p, windowId),
    );
  });
  handle("git:task-result", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitTaskResultSchema, payload, "git:task-result");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:task-result" }, () =>
      runtime.gitTaskResult(p, windowId),
    );
  });
  handle("git:compare-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:compare-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:compare-branch" }, () =>
      runtime.gitCompareBranch(p),
    );
  });
  handle("git:merge-into-base", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:merge-into-base");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:merge-into-base" }, () =>
      runtime.gitMergeCurrentIntoBase(p),
    );
  });
  handle("git:remove-worktree", async (_event, payload) => {
    const p = validateIpc(removeWorktreeSchema, payload, "git:remove-worktree");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:remove-worktree" }, () =>
      runtime.gitRemoveWorktree(p),
    );
  });
  handle("git:commit-all", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-all" }, () =>
      runtime.gitCommitAll(validateIpc(gitCommitSchema, payload, "git:commit-all")),
    ),
  );
  handle("git:stage-file", async (_event, payload) =>
    withOperationPromise({ opId: "git:stage-file" }, () =>
      runtime.gitStageFile(validateIpc(gitStageFileSchema, payload, "git:stage-file")),
    ),
  );
  handle("git:stage-hunk", async (_event, payload) =>
    withOperationPromise({ opId: "git:stage-hunk" }, () =>
      runtime.gitStageHunk(validateIpc(gitStageHunkSchema, payload, "git:stage-hunk")),
    ),
  );
  handle("git:unstage-file", async (_event, payload) =>
    withOperationPromise({ opId: "git:unstage-file" }, () =>
      runtime.gitUnstageFile(validateIpc(gitStageFileSchema, payload, "git:unstage-file")),
    ),
  );
  handle("git:commit-staged", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-staged" }, () =>
      runtime.gitCommitStaged(validateIpc(gitCommitStagedSchema, payload, "git:commit-staged")),
    ),
  );
  handle("git:stash", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:stash");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash" }, () => runtime.gitStash(p));
  });
  handle("git:stash-pop", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:stash-pop");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-pop" }, () => runtime.gitStashPop(p));
  });
  handle("git:stash-list", async (_event, payload) => {
    const p = validateIpc(gitStashListSchema, payload, "git:stash-list");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-list" }, () =>
      runtime.gitListStashes(p),
    );
  });
  handle("git:stash-files", async (_event, payload) => {
    const p = validateIpc(gitStashFilesSchema, payload, "git:stash-files");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-files" }, () =>
      runtime.gitStashFiles(p),
    );
  });
  handle("git:stash-file-diff", async (_event, payload) => {
    const p = validateIpc(gitStashFileDiffSchema, payload, "git:stash-file-diff");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-file-diff" }, () =>
      runtime.gitStashFileDiff(p),
    );
  });
  handle("git:stash-apply", async (_event, payload) => {
    const p = validateIpc(gitStashApplySchema, payload, "git:stash-apply");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-apply" }, () =>
      runtime.gitStashApply(p),
    );
  });
  handle("git:stash-drop", async (_event, payload) => {
    const p = validateIpc(gitStashDropSchema, payload, "git:stash-drop");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-drop" }, () => runtime.gitStashDrop(p));
  });
  handle("git:stash-branch", async (_event, payload) => {
    const p = validateIpc(gitStashBranchSchema, payload, "git:stash-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-branch" }, () =>
      runtime.gitStashBranch(p),
    );
  });
  handle("git:stash-export", async (_event, payload) => {
    const p = validateIpc(gitStashExportSchema, payload, "git:stash-export");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-export" }, () =>
      runtime.gitStashExport(p),
    );
  });
  handle("git:stash-import", async (_event, payload) => {
    const p = validateIpc(gitStashImportSchema, payload, "git:stash-import");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-import" }, () =>
      runtime.gitStashImport(p),
    );
  });
  handle("git:commit-diff", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-diff" }, () =>
      runtime.gitCommitDiff(validateIpc(gitPayloadSchema, payload, "git:commit-diff")),
    ),
  );
  handle("git:commit-info", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-info" }, () =>
      runtime.gitCommitInfo(validateIpc(gitPayloadSchema, payload, "git:commit-info")),
    ),
  );
  handle("git:log-page", async (_event, payload) =>
    withOperationPromise({ opId: "git:log-page" }, () =>
      runtime.gitLogPage(validateIpc(gitLogPageSchema, payload, "git:log-page")),
    ),
  );
  handle("git:list-tags", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:list-tags");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:list-tags" }, () => runtime.gitListTags(p));
  });
  handle("git:create-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:create-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:create-tag" }, () => runtime.gitCreateTag(p));
  });
  handle("git:delete-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:delete-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-tag" }, () => runtime.gitDeleteTag(p));
  });
  handle("git:push-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:push-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push-tag" }, () => runtime.gitPushTag(p));
  });
  handle("git:push-all-tags", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:push-all-tags");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push-all-tags" }, () =>
      runtime.gitPushAllTags(p),
    );
  });
  handle("git:delete-remote-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:delete-remote-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-remote-tag" }, () =>
      runtime.gitDeleteRemoteTag(p),
    );
  });
  handle("git:force-push-with-lease", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:force-push-with-lease");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:force-push-with-lease" }, () =>
      runtime.gitForcePushWithLease(p),
    );
  });
  handle("git:list-branches", async (event, payload) =>
    withOperationPromise({ opId: "git:list-branches" }, () =>
      runtime.gitListBranches(
        validateIpc(gitBranchListSchema, payload, "git:list-branches"),
        getWindowIdByWebContentsId?.(event.sender.id) ?? "",
      ),
    ),
  );
  handle("git:delete-branch", async (_event, payload) => {
    const p = validateIpc(gitBranchDeleteSchema, payload, "git:delete-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-branch" }, () =>
      runtime.gitDeleteBranch(p),
    );
  });
  handle("git:delete-remote-branch", async (_event, payload) => {
    const p = validateIpc(gitRemoteBranchDeleteSchema, payload, "git:delete-remote-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-remote-branch" }, () =>
      runtime.gitDeleteRemoteBranch(p),
    );
  });
  handle("git:rename-branch", async (_event, payload) => {
    const p = validateIpc(gitBranchRenameSchema, payload, "git:rename-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:rename-branch" }, () =>
      runtime.gitRenameBranch(p),
    );
  });
  handle("git:checkout-remote-branch", async (_event, payload) => {
    const p = validateIpc(gitCheckoutRemoteSchema, payload, "git:checkout-remote-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:checkout-remote-branch" }, () =>
      runtime.gitCheckoutRemoteBranch(p),
    );
  });
  handle("git:log-graph", async (_event, payload) =>
    withOperationPromise({ opId: "git:log-graph" }, () =>
      runtime.gitLogGraph(validateIpc(gitLogGraphSchema, payload, "git:log-graph")),
    ),
  );
  handle("git:skip-commit", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:skip-commit");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:skip-commit" }, () =>
      runtime.gitSkipCommit(p),
    );
  });
  handle("git:list-conflicts", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:list-conflicts");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:list-conflicts" }, () =>
      runtime.gitListConflicts(p),
    );
  });
  handle("git:conflict-detail", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:conflict-detail");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:conflict-detail" }, () =>
      runtime.gitConflictDetail(p),
    );
  });
  handle("git:resolve-conflict", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:resolve-conflict");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:resolve-conflict" }, () =>
      runtime.gitResolveConflict(p),
    );
  });
  handle("git:unresolve-conflict", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:unresolve-conflict");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:unresolve-conflict" }, () =>
      runtime.gitUnresolveConflict(p),
    );
  });
  handle("git:open-lazygit", async (_event, payload) =>
    withOperationPromise({ opId: "git:open-lazygit" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openLazygitSession(validateIpc(gitPayloadSchema, payload, "git:open-lazygit") as any),
    ),
  );
  handle("git:create-worktree", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:create-worktree" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.createWorktree(validateIpc(worktreeSchema, payload, "git:create-worktree") as any, windowId),
    );
  });
  handle("git:preview-worktree-path", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:preview-worktree-path" }, () =>
      runtime.previewWorktreePath(
        validateIpc(worktreePathPreviewSchema, payload, "git:preview-worktree-path"),
        windowId,
      ),
    );
  });
}
