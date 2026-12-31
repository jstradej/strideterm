/**
 * Where the repository actions (issue edits, run rerun/cancel, pull request follow and metadata, new issues) can be
 * offered. The remote transport has the methods, but the desktop refuses them from a browser and from a paired
 * desktop, so a control must never be shown just because the method exists.
 */
import { effectScope, watch } from "vue";
import type { GitHubActionsCommandOutcome } from "../../electron/shared/github-actions-catalog.js";
import { useAppStore } from "../stores/app.js";
import { isPeerWindow } from "../window-backend.js";
import { mayHaveBeenCreated } from "./new-issue.js";

export function canRunRepositoryActions(
  capability:
    | "mobileRepositoryActions"
    | "mobileCiDispatch"
    | "mobileGitHubIssueCreate"
    | "mobileGitLabIssueCreate" = "mobileRepositoryActions",
  api: { isRemote?: boolean } | null | undefined = useAppStore().getApi(),
): boolean {
  if (!api) return false;
  if (!api.isRemote && !isPeerWindow()) return true;
  const store = useAppStore();
  return store.isMobileSession() && store.payload?.meta?.capabilities?.[capability] === true;
}

/** For `.catch` on a write: an answer lost on the way from the desktop must not read as "nothing happened". */
export function lostAnswerAs(message: string) {
  return (cause: unknown): never => {
    throw mayHaveBeenCreated(cause) ? new Error(message, { cause }) : cause;
  };
}

// Phone commands return before GitHub responds. Watch outside the component scope so
// switching away still delivers a toast. A disconnected viewer must not wait forever.
export function waitForGitHubAction(operationId: string): Promise<GitHubActionsCommandOutcome> {
  const store = useAppStore();
  const scope = effectScope(true);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      scope.stop();
      resolve({ kind: "uncertain" });
    }, 120_000);
    scope.run(() =>
      watch(
        () => store.payload?.operations?.lastResults.find((entry) => entry.operationId === operationId),
        (finished) => {
          if (!finished) return;
          clearTimeout(timeout);
          scope.stop();
          const result = "result" in finished ? finished.result : undefined;
          const kind = result?.kind;
          if (kind === "accepted")
            resolve({ kind, runId: typeof result?.runId === "number" ? result.runId : undefined });
          else if (kind === "observed" || kind === "stale" || kind === "rejected") resolve({ kind });
          else resolve({ kind: "uncertain" });
        },
        { immediate: true },
      ),
    );
  });
}
