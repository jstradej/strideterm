/**
 * Where the repository actions (issue edits, run rerun/cancel, pull request follow and metadata, new issues) can be
 * offered. The remote transport has the methods, but the desktop refuses them from a browser and from a paired
 * desktop, so a control must never be shown just because the method exists.
 */
import { useAppStore } from "../stores/app.js";
import { isPeerWindow } from "../window-backend.js";
import { mayHaveBeenCreated } from "./new-issue.js";

export function canRunRepositoryActions(
  capability:
    "mobileRepositoryActions" | "mobileGitHubIssueCreate" | "mobileGitLabIssueCreate" = "mobileRepositoryActions",
  api: { isRemote?: boolean } | null | undefined = useAppStore().getApi(),
): boolean {
  if (!api) return false;
  if (!api.isRemote && !isPeerWindow()) return true;
  const store = useAppStore();
  return store.isMobileSession() && store.payload?.meta?.capabilities?.[capability] === true;
}

/** Actions that stay on the desktop: starting workflows and pipelines. */
export function isLocalDesktop(api: { isRemote?: boolean } | null | undefined = useAppStore().getApi()): boolean {
  return Boolean(api) && !api!.isRemote && !isPeerWindow();
}

/** For `.catch` on a write: an answer lost on the way from the desktop must not read as "nothing happened". */
export function lostAnswerAs(message: string) {
  return (cause: unknown): never => {
    throw mayHaveBeenCreated(cause) ? new Error(message, { cause }) : cause;
  };
}
