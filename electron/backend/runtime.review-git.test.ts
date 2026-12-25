import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { AzureDevOpsManager } from "./azure-devops-manager.js";
import { GitHubManager } from "./github-manager.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { buildRemoteCore } from "./remote-core.js";
import { reviewPrActionSnapshotSchema } from "../shared/review-pr-actions.js";
import { registerRuntimeCleanup, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

describe("runtime integration", () => {
  describe("review Git operations", () => {
    const reviewWorkspace = (overrides: Record<string, unknown> = {}) => ({
      id: "workspace-review",
      name: "Review",
      kind: "terminal",
      cwd: "/tmp/review",
      activePanelId: "shell",
      profileId: "default",
      review: {
        provider: "github",
        prKey: "gh-main:repo:7",
        connectionId: "gh-main",
        sourceRepository: {
          id: "1",
          name: "repo",
          fullName: "acme/repo",
          remoteUrl: "https://example.com/acme/repo.git",
          sameAsTarget: true,
          canPush: null,
        },
        pullRequest: { id: 7, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/main" },
      },
      panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
      ...overrides,
    });

    test("the payload carries a profile-scoped, runtime-only reviewGit list that starts empty", async () => {
      const fixture = await createFixture({ initialState: { workspaces: [reviewWorkspace()] } });
      fixtures.push(fixture);
      expect(fixture.runtime.getPayload().reviewGit).toEqual({ running: [], lastRuns: [] });
    });

    test("starting is validated synchronously: an unknown workspace is an immediate error, not a failed operation", async () => {
      const fixture = await createFixture({ initialState: { workspaces: [reviewWorkspace()] } });
      fixtures.push(fixture);
      await expect(
        fixture.runtime.startReviewGitOperation({ kind: "refresh", workspaceId: "nope" }, undefined),
      ).rejects.toThrow("Review workspace not found");
      expect(fixture.runtime.getPayload().reviewGit).toEqual({ running: [], lastRuns: [] });
    });

    test("starting without a usable provider connection fails at once instead of starting anything", async () => {
      const fixture = await createFixture({ initialState: { workspaces: [reviewWorkspace()] } });
      fixtures.push(fixture);
      await expect(
        fixture.runtime.startReviewGitOperation({ kind: "push", workspaceId: "workspace-review" }, undefined),
      ).rejects.toThrow();
      expect(fixture.runtime.getPayload().reviewGit.running).toEqual([]);
    });

    test("a workspace that is not linked to a pull request cannot start one", async () => {
      const fixture = await createFixture({ initialState: { workspaces: [reviewWorkspace({ review: null })] } });
      fixtures.push(fixture);
      await expect(
        fixture.runtime.startReviewGitOperation({ kind: "refresh", workspaceId: "workspace-review" }, undefined),
      ).rejects.toThrow("Review workspace not found");
    });

    test("PR action confirmation requires a registered application viewer bound to the proposal profile", async () => {
      const fixture = await createFixture({ initialState: { workspaces: [reviewWorkspace()] } });
      fixtures.push(fixture);

      await expect(
        fixture.runtime.confirmReviewPrAction({ proposalId: "missing-proposal", approved: true }),
      ).rejects.toThrow("authenticated application client");
      await expect(
        fixture.runtime.confirmReviewPrAction({ proposalId: "missing-proposal", approved: true }, "unknown-window"),
      ).rejects.toThrow("calling profile is no longer available");
    });

    test("the authenticated runtime click starts once, replay returns the same operation, and payload is profile scoped", async () => {
      const workspace = reviewWorkspace({ profileId: "default" });
      const snapshot = reviewPrActionSnapshotSchema.parse({
        provider: "github",
        prKey: "gh-main:repo:7",
        connectionId: "gh-main",
        repository: "acme/repo",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        title: "Runtime confirmation fixture",
        state: "open",
        isDraft: false,
        autoMerge: false,
        source: { repository: "acme/repo", branch: "feature", sha: "head-runtime" },
        target: { repository: "acme/repo", branch: "main", sha: "target-runtime" },
        checks: { state: "success", total: 1, successful: 1, failed: 0, pending: 0, items: [] },
        mergeReadiness: { state: "ready" },
        review: { approvals: 1, changesRequested: 0, requiredApprovals: 1 },
        supportedActions: ["merge"],
      });
      const getSnapshot = vi.spyOn(GitHubManager.prototype, "getPullRequestActionSnapshot").mockResolvedValue(snapshot);
      const executeAction = vi.spyOn(GitHubManager.prototype, "executePullRequestAction").mockResolvedValue({
        provider: "github",
        prKey: "gh-main:repo:7",
        action: "merge",
        status: "completed",
        message: "Merged by test adapter.",
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let actionService: any;
      let getActionService: (() => unknown) | undefined;
      const fixture = await createFixture({
        initialState: {
          profiles: [
            { id: "default", name: "Default" },
            { id: "profile-b", name: "B" },
          ],
          workspaces: [workspace],
          windowSlots: [
            { id: "win-a", profileId: "default", activeWorkspaceId: workspace.id, activeSessionId: "" },
            { id: "win-b", profileId: "profile-b", activeWorkspaceId: "", activeSessionId: "" },
          ],
        },
        dependencies: {
          enableInternalMcp: true,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          createReviewGitBroker: (options: any) => {
            getActionService = options.prActions;
            return {
              start: async () => ({ url: "http://127.0.0.1/review-git" }),
              close: async () => {},
              mintGrant: () => ({}),
              revokeSession() {},
              revokeInvalid: async () => {},
            };
          },
        },
      });
      fixtures.push(fixture);
      try {
        const target = { workspaceId: workspace.id, prKey: snapshot.prKey };
        await expect(fixture.runtime.prepareReviewPrAction(target)).rejects.toThrow("authenticated application client");
        await expect(fixture.runtime.prepareReviewPrAction(target, "win-b")).rejects.toThrow("Cross-profile");
        await expect(
          fixture.runtime.prepareReviewPrAction({ ...target, prKey: "another-pr" }, "win-a"),
        ).rejects.toThrow("pull request for this workspace changed");
        await expect(fixture.runtime.prepareReviewPrAction(target, "win-a")).resolves.toEqual({ snapshot });
        expect(fixture.runtime.getPayload().reviewPrActions.pending).toEqual([]);

        await expect(fixture.runtime.prepareReviewPrAction({ ...target, action: "merge" }, "win-a")).resolves.toEqual({
          proposed: true,
        });
        const uiProposal = fixture.runtime.getPayload().reviewPrActions.pending[0];
        expect(uiProposal).toMatchObject({ workspaceId: workspace.id, action: "merge", snapshot });
        expect(executeAction).not.toHaveBeenCalled();
        await fixture.runtime.confirmReviewPrAction({ proposalId: uiProposal.proposalId, approved: false }, "win-a");
        expect(fixture.runtime.getPayload().reviewPrActions.pending).toEqual([]);

        const registry = new RemoteClientRegistry();
        fixture.runtime.setRemoteClientRegistry(registry);
        registry.getOrCreate("review-remote-a", fixture.store.getState(), "default");
        registry.getOrCreate("review-remote-b", fixture.store.getState(), "profile-b");
        await expect(fixture.runtime.prepareReviewPrAction(target, "remote:review-remote-a")).resolves.toEqual({
          snapshot,
        });
        await expect(fixture.runtime.prepareReviewPrAction(target, "remote:review-remote-b")).rejects.toThrow(
          "Cross-profile",
        );

        getSnapshot.mockImplementationOnce(async () => {
          registry.remove("review-remote-a");
          return snapshot;
        });
        await expect(
          fixture.runtime.prepareReviewPrAction({ ...target, action: "merge" }, "remote:review-remote-a"),
        ).rejects.toThrow("calling profile changed");
        expect(fixture.runtime.getPayload().reviewPrActions.pending).toEqual([]);

        actionService = getActionService?.();
        const started = await actionService.startProposal(
          { action: "merge", options: { mergeMethod: "squash" }, idempotencyKey: "runtime-confirmation-001" },
          {
            profileId: "default",
            workspaceId: workspace.id,
            requester: { source: "mcp", agent: "test", panelId: "shell" },
          },
        );
        await vi.waitFor(() => expect(fixture.runtime.getPayload().reviewPrActions.pending).toHaveLength(1));
        expect(fixture.runtime.getPayload().reviewPrActions.pending[0].snapshot.source.sha).toBe("head-runtime");

        await expect(
          fixture.runtime.confirmReviewPrAction({ proposalId: "unknown", approved: true }, "win-a"),
        ).rejects.toThrow("unavailable or expired");
        const proposalId = fixture.runtime.getPayload().reviewPrActions.pending[0].proposalId;
        expect(
          buildRemoteCore(fixture.runtime.getPayload(), { profileId: "default" }).reviewPrActions.pending,
        ).toHaveLength(1);
        expect(
          buildRemoteCore(fixture.runtime.getPayload(), { profileId: "profile-b" }).reviewPrActions.pending,
        ).toEqual([]);
        await expect(fixture.runtime.confirmReviewPrAction({ proposalId, approved: true }, "win-b")).rejects.toThrow();
        await fixture.runtime.activateProfileInWindow("profile-b", "win-a");
        await expect(fixture.runtime.confirmReviewPrAction({ proposalId, approved: true }, "win-a")).rejects.toThrow();
        await fixture.runtime.activateProfileInWindow("default", "win-a");
        const decision = await fixture.runtime.confirmReviewPrAction({ proposalId, approved: true }, "win-a");
        const replay = await fixture.runtime.confirmReviewPrAction({ proposalId, approved: true }, "win-a");
        expect(decision.status).toBe("started");
        expect(replay).toEqual(decision);
        await vi.waitFor(() => expect(executeAction).toHaveBeenCalledTimes(1));
        expect(fixture.runtime.getPayload().reviewPrActions.pending).toEqual([]);
        expect(started.started).toBe(true);
      } finally {
        getSnapshot.mockRestore();
        executeAction.mockRestore();
      }
    });

    test("a persisted source baseline and source repository survive a normalize/save round trip, and the retired writable flag does not", async () => {
      const fixture = await createFixture({
        initialState: {
          workspaces: [
            reviewWorkspace({
              review: {
                ...reviewWorkspace().review,
                writable: true,
                sourceBaselineSha: "a".repeat(40),
              },
            }),
          ],
        },
      });
      fixtures.push(fixture);
      const review = fixture.runtime
        .getPayload()
        .appState.workspaces.find((ws) => ws.id === "workspace-review")?.review;
      expect(review?.sourceBaselineSha).toBe("a".repeat(40));
      expect(review?.sourceRepository).toMatchObject({ fullName: "acme/repo" });
      expect(review).not.toHaveProperty("writable");
    });
  });

  test("repairs persisted azure review workspaces that lost review metadata", async () => {
    class FakeAzureManager extends EventEmitter {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      declare snapshot: any;

      constructor() {
        super();
        this.snapshot = {
          connections: [],
          inbox: {
            needsMyReview: [],
            myPullRequests: [],
            recentlyUpdated: [],
            needsAttention: [],
          },
          trackedPullRequests: {},
          pullRequests: {
            "ado-main:repo-1:123": {
              prKey: "ado-main:repo-1:123",
              connectionId: "ado-main",
              orgUrl: "https://dev.azure.com/acme",
              project: { id: "project-1", name: "Platform" },
              repository: {
                id: "repo-1",
                name: "web-app",
                remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
              },
              sourceRepository: {
                id: "repo-1",
                name: "web-app",
                fullName: "Platform/web-app",
                remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
                sameAsTarget: true,
                canPush: null,
              },
              pullRequest: {
                id: 123,
                title: "Fix login redirect",
                status: "active",
                sourceRefName: "refs/heads/feature/login-fix",
                targetRefName: "refs/heads/main",
              },
              role: "reviewer",
            },
          },
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }

      getSnapshot() {
        return structuredClone(this.snapshot);
      }

      async sync() {
        return this.getSnapshot();
      }

      stopPolling() {}

      configurePolling() {}

      findConnection() {
        return { id: "ado-main", reviewRoot: "C:/reviews", login: "me@example.com", tokenRef: "cred:ado-main" };
      }

      buildManagedReviewPaths() {
        return {
          parentWorkspaceId: "azure-root",
          reviewRoot: "C:/reviews",
          cacheRepoPath: "C:/reviews/repos/ado-main/repo-1",
          rootPath: "C:/reviews/reviews/ado-main/pr-123",
        };
      }

      // The real implementation, so the test holds the caller to its real
      // (summary, checkout, extra) signature. A hand-written 4-argument double
      // used to agree with a caller that passed a stray `mode` argument, which
      // dropped parentWorkspaceId and the source baseline in production.
      buildReviewMetadata = AzureDevOpsManager.prototype.buildReviewMetadata;
    }

    const azureReviewStore = {
      getState: () => ({ trackedPullRequests: {}, connections: {} }),
      getTrackedPullRequest: () => null,
      upsertTrackedPullRequest: vi.fn().mockResolvedValue(undefined),
      upsertConnectionState: vi.fn().mockResolvedValue(undefined),
    };

    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "workspace-review",
        workspaces: [
          {
            id: "azure-root",
            name: "Azure DevOps",
            kind: "azure",
            cwd: "C:/reviews",
            profileId: "default",
            panels: [],
          },
          {
            id: "workspace-review",
            name: "web-app PR #123",
            kind: "terminal",
            cwd: "C:/reviews/reviews/ado-main/pr-123",
            notes: "Azure DevOps review workspace for web-app PR #123",
            profileId: "default",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
            // Metadata that lost its parent link but kept its source baseline, which
            // is bound to the PR's source ref and source repository.
            review: {
              provider: "azure-devops",
              prKey: "ado-main:repo-1:123",
              connectionId: "ado-main",
              parentWorkspaceId: "",
              sourceBaselineSha: "b".repeat(40),
              sourceRepository: {
                id: "repo-1",
                name: "web-app",
                fullName: "Platform/web-app",
                remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
                sameAsTarget: true,
                canPush: null,
              },
              pullRequest: { id: 123, sourceRefName: "refs/heads/feature/login-fix" },
              checkout: { mode: "managed-worktree", rootPath: "C:/reviews/reviews/ado-main/pr-123" },
            },
          },
        ],
      },
      dependencies: {
        AzureDevOpsManager: FakeAzureManager,
        createAzureReviewStore: async () => azureReviewStore,
      },
    });
    fixtures.push(fixture);

    const repairedWorkspace = fixture.runtime
      .getPayload()
      .appState.workspaces.find((workspace) => workspace.id === "workspace-review");
    expect(repairedWorkspace?.review).toMatchObject({
      provider: "azure-devops",
      parentWorkspaceId: "azure-root",
      sourceBaselineSha: "b".repeat(40),
      checkout: { mode: "managed-worktree", rootPath: "C:/reviews/reviews/ado-main/pr-123" },
    });
    expect(repairedWorkspace?.review).not.toHaveProperty("writable");
    expect(azureReviewStore.upsertTrackedPullRequest).toHaveBeenCalledWith("ado-main:repo-1:123", {
      reviewWorkspaceId: "workspace-review",
    });
  });

  test("repairs persisted inactive azure review workspaces from tracked pull requests", async () => {
    class FakeAzureManager extends EventEmitter {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      declare snapshot: any;

      constructor() {
        super();
        this.snapshot = {
          connections: [],
          inbox: {
            needsMyReview: [],
            myPullRequests: [],
            recentlyUpdated: [],
            needsAttention: [],
          },
          trackedPullRequests: {},
          pullRequests: {},
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }

      getSnapshot() {
        return structuredClone(this.snapshot);
      }

      async sync() {
        return this.getSnapshot();
      }

      stopPolling() {}

      configurePolling() {}
    }

    const azureReviewStore = {
      getState: () => ({
        trackedPullRequests: {
          "ado-main:repo-1:123": {
            key: "ado-main:repo-1:123",
            connectionId: "ado-main",
            pullRequestId: 123,
            repositoryId: "repo-1",
            repositoryName: "web-app",
            projectName: "Platform",
          },
        },
        connections: {},
      }),
      getTrackedPullRequest: () => null,
      upsertTrackedPullRequest: vi.fn().mockResolvedValue(undefined),
      upsertConnectionState: vi.fn().mockResolvedValue(undefined),
    };

    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "workspace-review",
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              reviewRoot: "C:/reviews",
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "ado-main",
                  enabled: true,
                  orgUrl: "https://dev.azure.com/acme",
                  login: "me@example.com",
                  tokenRef: "cred:ado-main",
                  reviewRoot: "C:/reviews",
                },
              ],
            },
          },
        },
        workspaces: [
          {
            id: "azure-root",
            name: "Azure DevOps",
            kind: "azure",
            cwd: "C:/reviews",
            profileId: "default",
            panels: [],
          },
          {
            id: "workspace-review",
            name: "web-app PR #123",
            kind: "terminal",
            cwd: "C:/reviews/reviews/ado-main-a2ae23c8c9/pr-123",
            notes: "Azure DevOps review workspace for web-app PR #123",
            profileId: "default",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
          },
        ],
      },
      dependencies: {
        AzureDevOpsManager: FakeAzureManager,
        createAzureReviewStore: async () => azureReviewStore,
      },
    });
    fixtures.push(fixture);

    const repairedWorkspace = fixture.runtime
      .getPayload()
      .appState.workspaces.find((workspace) => workspace.id === "workspace-review");
    expect(repairedWorkspace?.review).toMatchObject({
      provider: "azure-devops",
      prKey: "ado-main:repo-1:123",
      parentWorkspaceId: "azure-root",
    });
  });

  test("raises and clears project alerts for background terminal exits", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd: "/tmp/frontend",
            activePanelId: "claude",
            panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
          },
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "shell",
            panels: [
              { id: "shell", title: "Shell", command: "", shell: true, startup: "default" },
              // alertsForceOn: shell-completion alerts are globally suppressed by
              // notifications.agentsOnly (default true). This panel opts back in
              // explicitly because the test asserts the exit-alert fires.
              {
                id: "tests",
                title: "Tests",
                command: "npm test",
                shell: true,
                startup: "manual",
                alertsForceOn: true,
              },
            ],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });

    // Create signal and mark session as user-interactive
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    fixture.runtime.writeToSession("backend:tests", "npm test\r");

    fixture.sessionManager.emit("terminal:exit", {
      sessionId: "backend:tests",
      exitCode: 2,
      intentional: false,
    });

    expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({
      count: 1,
    });
    expect(fixture.runtime.getPayload().attention.byProject.backend.alerts[0]).toMatchObject({
      panelId: "tests",
      exitCode: 2,
    });

    // Switching to the tab should NOT clear the alert — it stays until user types
    const payload = await fixture.runtime.activateSession("backend:tests");

    expect(payload.attention.byProject.backend).toMatchObject({ count: 1 });
    expect(payload.appState.activeProjectId).toBe("backend");
    expect(payload.workspace.project.activePanelId).toBe("tests");

    // Typing before 15s should NOT clear the alert
    fixture.runtime.writeToSession("backend:tests", "x");
    expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

    // Typing after 15s should clear the alert
    const originalNow = Date.now;
    Date.now = () => originalNow() + 16_000;
    try {
      fixture.runtime.writeToSession("backend:tests", "x");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      Date.now = originalNow;
    }
  });
});
