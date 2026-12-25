/**
 * Helpers of the "runtime integration" suite that several of its test files use.
 */

// ── Same-cwd task-workspace duplicate-guard tests ──────────────────
// These tests cover the three guards that close the "delete-then-create
// race" footgun (two task agents fighting over the same directory):
//   1. createTaskWorkspace refuses while another task is actively working.
//   2. createTaskWorkspace refuses while a delete is mid-flight on the cwd.
//   3. Inactive task states (paused/completed/failed/idle) are allowed to
//      coexist — they don't write the worktree.
// Plus a resilience test: deleteWorkspace clears state.workspaces even if
// taskRunner cleanup throws, so the cwd never gets permanently locked.

// Helper: minimal task-workspace shape that survives normalizeState and
// exercises the same-cwd filter. State value drives the guard.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeTaskWorkspace(id: string, name: string, cwd: string, state: string): any {
  return {
    id,
    name,
    kind: "task",
    cwd,
    activePanelId: "worker",
    panels: [
      { id: "worker", title: "Worker", command: "claude", shell: true, startup: "default" },
      { id: "judge", title: "Judge", command: "claude", shell: true, startup: "default" },
    ],
    task: {
      taskId: `${id}-tid`,
      state,
      workerPanelId: "worker",
      judgePanelId: "judge",
      currentRound: state === "running" ? 1 : 0,
      description: "preexisting",
    },
  };
}

// AgentTaskRunner#reconcileOnStartup flips active task states to "paused"
// when the runtime initializes (it assumes the app just restarted so no
// PTY can still be doing work). To exercise the live-active conflict
// guard we have to flip the state back through the store *after* fixture
// setup — the same dance any real running task goes through.
export async function setTaskStateAfterInit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fixture: any,
  workspaceId: string,
  state: string,
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await fixture.store.mutate((draft: any) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws = draft.workspaces.find((w: any) => w.id === workspaceId);
    if (ws?.task) ws.task.state = state;
  });
}

// --- Step 1: deleteWorkspace disk-delete double-failure ---

export function makeReviewWorkspace(id: string, diskPath: string) {
  return {
    id,
    name: "Review WS",
    kind: "terminal",
    cwd: diskPath,
    activePanelId: "shell",
    panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    review: {
      checkout: {
        mode: "managed-worktree",
        rootPath: diskPath,
        cacheRepoPath: diskPath,
      },
      parentWorkspaceId: "parent",
      provider: "github",
      prKey: "org/repo#1",
    },
  };
}
