import { describe, expect, test } from "vitest";
import type { WorkspaceState } from "../../shared/types/state.js";
import { projectMobileWorkspaces } from "./mobile-workspace-projection.js";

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
