/**
 * Shared set-up for the `session-manager*.test.ts` files: the state fixture and the per-test reset of the PTY mock.
 */
import { beforeEach } from "vitest";
import { handles, spawnCalls, spawnState } from "./session-manager-mocks.js";

export function createState() {
  return {
    activeWorkspaceId: "workspace-a",
    workspaces: [
      {
        id: "workspace-a",
        cwd: "/home/user/workspace",
        activePanelId: "shell",
        panels: [
          {
            id: "shell",
            title: "Shell",
            command: "",
            startup: "default",
          },
        ],
      },
    ],
  };
}

/** Call first inside the suite of every test file of this suite. */
export function registerSessionManagerSuiteHooks(): void {
  beforeEach(() => {
    handles.length = 0;
    spawnCalls.length = 0;
    spawnState.error = null;
  });
}
