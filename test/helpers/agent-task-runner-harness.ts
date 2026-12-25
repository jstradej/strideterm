/**
 * Shared set-up for the `agent-task-runner*.test.ts` files: wait helpers, task-log reading and mock dependencies.
 */
import path from "node:path";
import fs from "node:fs/promises";
import { vi } from "vitest";
import { TASK_LOG_FILE, taskDir } from "../../electron/backend/agent-task-utils.js";

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 5000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: predicate did not become true within ${timeoutMs}ms`);
}

// Read TASK_LOG.jsonl events for a task dir, tolerating an absent/partial file.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readTaskLogEvents(cwd: string, taskId: string): Promise<any[]> {
  try {
    const raw = await fs.readFile(path.join(taskDir(cwd, taskId), TASK_LOG_FILE), "utf8");
    return raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createMockDeps(workspaces: any[] = []): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const written: any[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const alerts: any[] = [];
  let broadcastCount = 0;
  let currentWorkspaces = workspaces;

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    writeToSession: vi.fn((sessionId: any, data: any, signal?: AbortSignal) =>
      written.push({ sessionId, data, signal }),
    ),
    getState: () => ({ workspaces: currentWorkspaces, activeProfileId: "default" }),
    replaceStateSnapshot: () => {
      currentWorkspaces = structuredClone(currentWorkspaces);
      return currentWorkspaces;
    },
    get workspaces() {
      return currentWorkspaces;
    },
    broadcastState: vi.fn(() => broadcastCount++),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    raiseAlert: vi.fn((alert: any) => alerts.push(alert)),
    restartSession: vi.fn(async () => {}),
    written,
    alerts,
    get broadcastCount() {
      return broadcastCount;
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createTaskWorkspace(runner: any, overrides: any = {}) {
  const ws = runner.createTaskWorkspace({
    state: {},
    description: overrides.description || "Implement feature X",
    cwd: overrides.cwd || "/tmp/test-project",
    parentWorkspaceId: "",
    maxRounds: overrides.maxRounds || 3,
    ...(typeof overrides.jiraMcpEnabled === "boolean" ? { jiraMcpEnabled: overrides.jiraMcpEnabled } : {}),
  });
  return ws;
}
