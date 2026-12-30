import { describe, expect, test } from "vitest";
import type { WorkspaceState } from "../../shared/types/state.js";
import { projectMobileWorkspaces } from "./mobile-workspace-projection.js";

describe("mobile completion times", () => {
  const at = "2026-12-26T14:00:00.000Z";
  const ms = Date.parse(at);
  const workspace = {
    id: "job",
    name: "Job",
    kind: "task",
    panels: [],
    task: { state: "completed", finishedAt: at },
  } as unknown as WorkspaceState;

  test("normalizes persisted and live timestamps and forgets a previous run", () => {
    expect(projectMobileWorkspaces([workspace], {})[0].lastFinishedAt).toBe(at);
    for (const finishedAt of [ms + 5000, String(ms + 5000)]) {
      const taskRunner = { job: { state: "completed", finishedAt } };
      expect(projectMobileWorkspaces([workspace], { taskRunner })[0].lastFinishedAt).toBe(
        new Date(ms + 5000).toISOString(),
      );
    }
    for (const job of [
      { state: "running" },
      { state: "completed", finishedAt: null },
      { state: "completed", finishedAt: 0 },
      { state: "completed", finishedAt: "invalid" },
    ]) {
      expect(projectMobileWorkspaces([workspace], { taskRunner: { job } })[0]).not.toHaveProperty("lastFinishedAt");
    }
  });

  const terminal = { ...workspace, kind: "terminal", task: null, lastAgentFinishedAt: at } as WorkspaceState;

  test("persists the last success independently of a terminal's status, exit and restart", () => {
    const session = { workspaceId: "job", agentLike: true, hasUserInput: true, lastCommandFinishedAt: ms + 1000 };
    for (const previous of [
      undefined,
      { ...session, activity: "idle" },
      { ...session, activity: "done", lastExitCode: 1 },
    ]) {
      const sessions = previous ? { previous } : undefined;
      const [row] = projectMobileWorkspaces([terminal], { attention: { sessions } });
      expect(row.lastFinishedAt).toBe(at);
      expect(row).not.toHaveProperty("agentDoneCount");
      expect(row).not.toHaveProperty("agentActivityState");
      const [noHistory] = projectMobileWorkspaces([{ ...terminal, lastAgentFinishedAt: undefined, lastWorkedAt: at }], {
        attention: { sessions },
      });
      expect(noHistory).not.toHaveProperty("lastFinishedAt");
    }
  });

  test("a tab's command status cannot replace a confirmed completion or finish a task round", () => {
    const done = {
      workspaceId: "job",
      agentLike: true,
      hasUserInput: true,
      activity: "done",
      lastCommandFinishedAt: ms + 1000,
    };
    const sessions = {
      newest: { ...done, lastCommandFinishedAt: ms + 2000 },
      older: done,
      ignored: { ...done, hasUserInput: false, lastCommandFinishedAt: ms + 3000 },
      running: { ...done, activity: "running", lastCommandFinishedAt: ms + 4000 },
      other: { ...done, workspaceId: "other", lastCommandFinishedAt: ms + 5000 },
    };
    expect(projectMobileWorkspaces([terminal], { attention: { sessions } })[0]).toMatchObject({
      agentActivityState: "running",
      agentDoneCount: 2,
      lastFinishedAt: at,
    });
    expect(
      projectMobileWorkspaces([{ ...terminal, lastAgentFinishedAt: undefined }], { attention: { sessions } })[0],
    ).not.toHaveProperty("lastFinishedAt");
    expect(projectMobileWorkspaces([workspace], { attention: { sessions } })[0].lastFinishedAt).toBe(at);
    const runtime = { attention: { sessions }, taskRunner: { job: { state: "running" } } };
    expect(projectMobileWorkspaces([workspace], runtime)[0]).not.toHaveProperty("lastFinishedAt");
  });
});

function reviewWorkspace(provider: string, prKey: string): WorkspaceState {
  return {
    id: "rev",
    name: "Review",
    kind: "manual",
    cwd: "/tmp/rev",
    panels: [],
    review: { provider, prKey, checkout: { mode: "managed-worktree" } },
  } as unknown as WorkspaceState;
}

function rowFor(provider: string, pullRequest: Record<string, unknown> | undefined) {
  const prKey = "conn:42:7";
  const payload = pullRequest
    ? { [provider === "azure-devops" ? "azureDevops" : provider]: { pullRequests: { [prKey]: { pullRequest } } } }
    : {};
  return projectMobileWorkspaces([reviewWorkspace(provider, prKey)], payload)[0];
}

describe("mobile workspace projection - GitLab merge request status", () => {
  test("an opened or locked merge request is active, not abandoned", () => {
    expect(rowFor("gitlab", { state: "opened" })).toMatchObject({ prStatus: "active" });
    expect(rowFor("gitlab", { state: "locked" })).toMatchObject({ prStatus: "active" });
    expect(rowFor("gitlab", undefined)).toMatchObject({ prStatus: "active" });
  });

  test("merged maps to completed with the merge time", () => {
    expect(rowFor("gitlab", { state: "merged", mergedAt: "2026-01-02T00:00:00Z" })).toMatchObject({
      prStatus: "completed",
      prClosedAt: "2026-01-02T00:00:00Z",
    });
  });

  test("closed maps to abandoned with the close time", () => {
    expect(rowFor("gitlab", { state: "closed", closedAt: "2026-01-03T00:00:00Z" })).toMatchObject({
      prStatus: "abandoned",
      prClosedAt: "2026-01-03T00:00:00Z",
    });
  });

  test("GitHub semantics are unchanged: an open pull request is active", () => {
    expect(rowFor("github", { state: "open" })).toMatchObject({ prStatus: "active" });
    expect(rowFor("github", { state: "closed", closedAt: "2026-01-03T00:00:00Z" })).toMatchObject({
      prStatus: "abandoned",
    });
  });
});

describe("mobile workspace projection - GitLab provider gate", () => {
  const rows = (provider: string, options?: { supportsGitLabProvider?: boolean }) =>
    projectMobileWorkspaces([reviewWorkspace(provider, "conn:42:7")], {}, options)[0];

  test("a GitLab review row names its provider only for a device that announced review-provider-gitlab-v1", () => {
    expect(rows("gitlab")).not.toHaveProperty("reviewProvider");
    expect(rows("gitlab", { supportsGitLabProvider: false })).not.toHaveProperty("reviewProvider");
    expect(rows("gitlab", { supportsGitLabProvider: true })).toMatchObject({ reviewProvider: "gitlab" });
  });

  test("GitHub and Azure DevOps rows are never gated", () => {
    expect(rows("github")).toMatchObject({ reviewProvider: "github" });
    expect(rows("azure-devops")).toMatchObject({ reviewProvider: "azure-devops" });
  });
});
