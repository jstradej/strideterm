import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { REVIEW_PROVIDERS, type ReviewProviderId } from "../shared/review-providers.js";
import { shortPathKey } from "./shared/provider-utils.js";

/**
 * Ownership check before a closed-PR cleanup deletes a managed review checkout, for any provider.
 * Generalises Azure DevOps' `assertAzureCleanupPath`; the rules are the same: the workspace must still be
 * the provider's managed worktree of exactly this connection / PR / parent, live in the one directory the
 * provider's connection owns (`<parent cwd>/reviews/<connection key>`), and neither it nor its parents may
 * be a symlink. Throws; returns nothing.
 */
export interface ClosedPrCleanupExpected {
  parentWorkspaceId: string;
  connectionId: string;
  prKey: string;
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Path is outside the managed directory");
  }
}

export async function assertClosedPrCleanupPath(
  deps: { getState: () => AppState },
  provider: ReviewProviderId,
  workspace: WorkspaceState,
  requestedPath: string,
  ownedRoot: string,
  expected: ClosedPrCleanupExpected,
  checkLiveState = true,
): Promise<void> {
  const info = REVIEW_PROVIDERS[provider];
  // The message keeps Azure's historic wording ("Azure review workspace ...").
  const label = info.shortLabel;
  if (
    workspace.review?.provider !== info.id ||
    workspace.review.parentWorkspaceId !== expected.parentWorkspaceId ||
    workspace.review.connectionId !== expected.connectionId ||
    workspace.review.prKey !== expected.prKey ||
    workspace.review.checkout?.mode !== "managed-worktree" ||
    path.resolve(workspace.review.checkout.rootPath || "") !== path.resolve(requestedPath) ||
    path.resolve(workspace.cwd || "") !== path.resolve(requestedPath) ||
    path.basename(ownedRoot) !== shortPathKey(expected.connectionId, "connection")
  )
    throw new Error(`${label} review workspace metadata changed before deletion.`);
  const reviewsInfo = await lstat(path.dirname(ownedRoot));
  const rootInfo = await lstat(ownedRoot);
  const targetInfo = await lstat(requestedPath);
  if (
    reviewsInfo.isSymbolicLink() ||
    rootInfo.isSymbolicLink() ||
    targetInfo.isSymbolicLink() ||
    !reviewsInfo.isDirectory() ||
    !rootInfo.isDirectory() ||
    !targetInfo.isDirectory()
  )
    throw new Error(`${label} managed review directory is missing or unsafe.`);
  const realRoot = await realpath(ownedRoot);
  const realTarget = await realpath(requestedPath);
  const realParentRoot = await realpath(path.resolve(ownedRoot, "..", ".."));
  assertContained(realParentRoot, realRoot);
  assertContained(realRoot, realTarget);
  if (path.relative(realTarget, realRoot) === "")
    throw new Error(`${label} review directory is not a PR child directory.`);
  if (!checkLiveState) return;
  const live = deps.getState().workspaces;
  const liveWorkspace = live.find((item) => item.id === workspace.id);
  const liveParent = live.find((item) => item.id === expected.parentWorkspaceId);
  if (
    !liveWorkspace ||
    !liveParent ||
    liveParent.kind !== info.workspaceKind ||
    path.resolve(liveParent.cwd || "") !== path.resolve(ownedRoot, "..", "..") ||
    (liveParent.profileId || "default") !== (workspace.profileId || "default") ||
    (liveWorkspace.profileId || "default") !== (workspace.profileId || "default") ||
    liveWorkspace.cwd !== workspace.cwd ||
    liveWorkspace.review?.provider !== info.id ||
    liveWorkspace.review?.parentWorkspaceId !== expected.parentWorkspaceId ||
    liveWorkspace.review?.connectionId !== expected.connectionId ||
    liveWorkspace.review?.prKey !== expected.prKey ||
    liveWorkspace.review?.checkout?.mode !== "managed-worktree" ||
    liveWorkspace.review.checkout.rootPath !== workspace.review.checkout.rootPath
  )
    throw new Error(`${label} review workspace changed before deletion.`);
}
