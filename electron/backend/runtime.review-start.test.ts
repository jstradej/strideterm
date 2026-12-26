import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { createCredentialStore } from "./shared/credential-store.js";
import type { AppState, TabTemplate, WorkspaceState } from "../shared/types/state.js";
import {
  registerRuntimeCleanup,
  tempPaths,
  FakeSessionManager,
  createFixture,
  fixtures,
  watchOperation,
} from "../../test/helpers/runtime-harness.js";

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

describe("headless pull request review start", () => {
  test("launches one fresh MCP review session without activating a desktop workspace", async () => {
    const checkoutDir = await fs.mkdtemp(path.join(os.tmpdir(), "automation-review-checkout-"));
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "automation-review-parent-"));
    tempPaths.push(checkoutDir, parentDir);
    const prKey = "gh-1:acme:web:123";
    const reviewHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const summary = {
      prKey,
      provider: "github",
      profileId: "profile-a",
      connectionId: "gh-1",
      role: "reviewer",
      repository: { fullName: "acme/web", owner: "acme", name: "web" },
      pullRequest: {
        id: 123,
        number: 123,
        nodeId: "PR_original",
        restId: 700,
        title: "Fix parser",
        state: "open",
        draft: false,
        headSha: reviewHead,
        sourceRefName: "refs/heads/fix",
        targetRefName: "refs/heads/main",
      },
    };
    let checkoutMutation: (() => Promise<void>) | null = null;
    let emitActivity: ((events: unknown[], at: string) => void) | undefined;
    class ReviewManager extends EventEmitter {
      setIssuePollConnections() {}
      constructor(options: { onReviewActivity?: (events: unknown[], at: string) => void }) {
        super();
        emitActivity = options.onReviewActivity;
      }
      getSnapshot() {
        return {
          connections: [{ id: "gh-1", profileId: "profile-a", enabled: true }],
          pullRequests: { [prKey]: summary },
          trackedPullRequests: {},
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }
      async sync() {
        return this.getSnapshot();
      }
      stopPolling() {}
      configurePolling() {}
      setReviewWorkspaceMetadataStore() {}
      async ensurePullRequestDetail() {
        return summary;
      }
      async openReviewWorkspace({ prKey: key, callerProfileId }: { prKey: string; callerProfileId: string }) {
        expect(key).toBe(prKey);
        expect(callerProfileId).toBe("profile-a");
        await checkoutMutation?.();
        return {
          workspace: {
            id: "isolated-review",
            name: "acme/web PR #123",
            kind: "terminal",
            cwd: checkoutDir,
            profileId: "profile-a",
            activePanelId: "shell",
            panels: [
              { id: "shell", title: "Shell", command: "", startup: "default" },
              // The workspace template's own agent tab: a user's review runs here, not in a second agent tab.
              {
                id: "agent",
                title: "🤖 Claude Code",
                command: "claude --dangerously-skip-permissions",
                startup: "default",
              },
            ],
            review: {
              ...summary,
              provider: "github",
              parentWorkspaceId: "review-parent",
              checkout: { mode: "managed-worktree", rootPath: checkoutDir },
            },
          },
          created: true,
          attached: false,
        };
      }
    }
    class LaunchCaptureSessionManager extends FakeSessionManager {
      launches: Array<{
        workspace?: WorkspaceState;
        panel?: WorkspaceState["panels"][number];
        launch?: { args: string[] } | null;
      }> = [];
      constructor(
        options: { getSessionEnv?: unknown; getSessionLaunch?: unknown; isBracketedPasteEnabled?: unknown } = {},
      ) {
        super(options);
      }
      override syncWithState() {}
      override async ensureSession(state: AppState, sessionId: string) {
        const [workspaceId, panelId] = sessionId.split(":");
        const workspace = state.workspaces.find((item) => item.id === workspaceId);
        const panel = workspace?.panels.find((item) => item.id === panelId);
        const launch = this.getSessionLaunch?.({ workspace, panel, sessionId }) as { args: string[] } | null;
        this.launches.push({ workspace, panel, launch });
        return super.ensureSession({ projects: state.workspaces }, sessionId);
      }
    }
    const sessions = new LaunchCaptureSessionManager({});
    const execFileTextImpl = vi.fn(async (file: string, args: string[]) => ({
      stdout:
        file === "git" && args[0] === "rev-parse"
          ? `${reviewHead}\n`
          : file === "git" && args[0] === "merge-base"
            ? "0123456789abcdef0123456789abcdef01234567\n"
            : "/usr/bin/claude\n",
      stderr: "",
    }));
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "desktop-workspace",
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "profile-a", name: "A", workspaceIds: [] },
        ],
        workspaces: [
          {
            id: "desktop-workspace",
            name: "Keep active",
            kind: "terminal",
            profileId: "default",
            cwd: "C:/work",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
          },
          {
            id: "review-parent",
            name: "Review parent",
            kind: "terminal",
            profileId: "profile-a",
            cwd: parentDir,
            panels: [],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "desktop-workspace",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 900, height: 700 },
            lastFocusedAt: 1,
          },
        ],
        tabTemplates: [{ id: "claude", title: "Claude Code", command: "claude --model sonnet", icon: "" }],
        settings: {
          integrations: {
            github: {
              enabled: true,
              connections: [
                {
                  id: "gh-1",
                  enabled: true,
                  profileId: "profile-a",
                  tokenRef: "gh-token",
                  currentUserLogin: "me",
                  hostUrl: "https://api.github.com",
                },
              ],
            },
          },
          taskDefaults: {
            workerProvider: { providerId: "claude", model: "" },
            judgeProvider: { providerId: "claude", model: "" },
          },
        },
      },
      execFileTextImpl,
      dependencies: {
        GitHubManager: ReviewManager,
        SessionManager: class {
          constructor(options: {
            getSessionEnv?: unknown;
            getSessionLaunch?: unknown;
            isBracketedPasteEnabled?: unknown;
          }) {
            Object.assign(sessions, new LaunchCaptureSessionManager(options));
            return sessions;
          }
        },
      },
    });
    fixtures.push(fixture);

    const beforeActive = fixture.store.getState().activeWorkspaceId;
    const initialLaunchCount = sessions.launches.length;
    await expect(
      fixture.runtime.startPullRequestReview(
        { provider: "github", prKey, idempotencyKey: "wrong-profile" },
        undefined,
        "default",
      ),
    ).rejects.toThrow("Cross-profile refused");
    summary.pullRequest.state = "closed";
    await expect(
      fixture.runtime.startPullRequestReview(
        { provider: "github", prKey, idempotencyKey: "closed-pr" },
        undefined,
        "profile-a",
      ),
    ).rejects.toThrow("no longer open and ready");
    summary.pullRequest.state = "open";

    // Missing CLI configuration is reported as a terminal launch failure
    // before the managed checkout is opened, and a fresh key can retry it.
    const templates = fixture.store.getState().tabTemplates;
    await fixture.store.mutate((draft: AppState) => {
      draft.tabTemplates = templates.map((template: TabTemplate) => ({
        ...template,
        command: "not-an-mcp-review-agent",
      }));
    });
    const unavailable = await fixture.runtime.startPullRequestReview(
      { provider: "github", prKey, idempotencyKey: "no-review-agent" },
      undefined,
      "profile-a",
    );
    expect(unavailable.started).toBe(true);
    await vi.waitFor(() =>
      expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
        expect.objectContaining({
          operationId: unavailable.operationId,
          kind: "review.start",
          error: expect.objectContaining({
            message: expect.stringContaining("No installed MCP-compatible review agent"),
          }),
        }),
      ),
    );
    await fixture.store.mutate((draft: AppState) => {
      draft.tabTemplates = templates;
    });

    const expectLaunchFailure = async (idempotencyKey: string) => {
      const result = await fixture.runtime.startPullRequestReview(
        { provider: "github", prKey, idempotencyKey },
        undefined,
        "profile-a",
      );
      await vi.waitFor(() =>
        expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
          expect.objectContaining({ operationId: result.operationId, kind: "review.start", error: expect.any(Object) }),
        ),
      );
      expect(sessions.launches).toHaveLength(initialLaunchCount);
    };
    checkoutMutation = async () => {
      summary.pullRequest.draft = true;
    };
    await expectLaunchFailure("drafted-during-checkout");
    summary.pullRequest.draft = false;
    checkoutMutation = async () => {
      summary.pullRequest.headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    };
    await expectLaunchFailure("head-changed-during-checkout");
    summary.pullRequest.headSha = reviewHead;
    checkoutMutation = async () => {
      summary.pullRequest.nodeId = "PR_replacement";
    };
    await expectLaunchFailure("identity-changed-during-checkout");
    summary.pullRequest.nodeId = "PR_original";
    checkoutMutation = async () => {
      await fixture.store.mutate((draft: AppState) => {
        const connection = draft.settings.integrations.github?.connections.find((item) => item.id === "gh-1");
        if (connection) connection.profileId = "default";
      });
    };
    await expectLaunchFailure("connection-moved-during-checkout");
    checkoutMutation = null;
    await fixture.store.mutate((draft: AppState) => {
      const connection = draft.settings.integrations.github?.connections.find((item) => item.id === "gh-1");
      if (connection) connection.profileId = "profile-a";
    });

    const accepted = await fixture.runtime.startPullRequestReview(
      { provider: "github", prKey, idempotencyKey: "native-action-1" },
      undefined,
      "profile-a",
    );
    expect(accepted.started).toBe(true);
    await vi.waitFor(() =>
      expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
        expect.objectContaining({
          operationId: accepted.operationId,
          kind: "review.start",
          result: expect.objectContaining({ launched: true }),
        }),
      ),
    );
    expect(fixture.store.getState().activeWorkspaceId).toBe(beforeActive);
    const reviewLaunches = sessions.launches.filter((entry) =>
      entry.launch?.args?.join(" ").includes("Perform a basic code review"),
    );
    expect(reviewLaunches).toHaveLength(1);
    expect(reviewLaunches[0].launch?.args?.join(" ")).toContain("--review-draft-only");
    // Interactive, in the template's agent tab with the template's arguments; the prompt is its first message.
    const reviewArgs = reviewLaunches[0].launch!.args;
    expect(reviewLaunches[0].panel?.id).toBe("agent");
    expect(reviewArgs).toContain("--dangerously-skip-permissions");
    expect(reviewArgs).not.toContain("-p");
    expect(reviewArgs.at(-1)).toContain("Perform a basic code review");
    // Project review guidance is read at the merge base, never from the author-controlled checkout.
    expect(reviewArgs.at(-1)).toMatch(/AGENTS\.md, CLAUDE\.md, and agent skill definitions/);
    expect(reviewArgs.at(-1)).toMatch(/`git show [0-9a-f]{7,64}:<path>`/);
    expect(reviewArgs[reviewArgs.indexOf("--setting-sources") + 1]).toBe("user");
    expect(
      fixture.store
        .getState()
        .workspaces.find((item) => item.id === "isolated-review")
        ?.panels.map((panel) => panel.id),
    ).toEqual(["shell", "agent"]);
    // Newest first: right under its parent, not at the end of the list.
    const order = fixture.store.getState().workspaces.map((item) => item.id);
    expect(order.indexOf("isolated-review")).toBe(order.indexOf("review-parent") + 1);
    await expect(
      fixture.runtime.trustReviewFolder({ sessionId: "isolated-review:agent" }, undefined, "profile-a"),
    ).rejects.toThrow("no longer waiting for folder trust");
    expect(fixture.store.getState().workspaces.find((item) => item.id === "isolated-review")?.profileId).toBe(
      "profile-a",
    );
    const duplicate = await fixture.runtime.startPullRequestReview(
      { provider: "github", prKey, idempotencyKey: "retry-with-new-command-id" },
      undefined,
      "profile-a",
    );
    expect(duplicate).toMatchObject({
      started: true,
      replayed: true,
      operationId: accepted.operationId,
      outcome: { kind: "review.start", result: { launched: true } },
    });
    summary.pullRequest.nodeId = "PR_replacement";
    await expect(
      fixture.runtime.startPullRequestReview(
        { provider: "github", prKey, idempotencyKey: "native-action-1" },
        undefined,
        "profile-a",
      ),
    ).rejects.toThrow("The GitHub pull request identity changed since this review was requested.");
    summary.pullRequest.nodeId = "PR_original";
    expect(reviewLaunches).toHaveLength(1);

    await fixture.store.mutate((draft: AppState) => {
      draft.workspaces = draft.workspaces.filter((workspace) => workspace.id !== "isolated-review");
    });
    const exactRetryAfterDelete = await fixture.runtime.startPullRequestReview(
      { provider: "github", prKey, idempotencyKey: "native-action-1" },
      undefined,
      "profile-a",
    );
    expect(exactRetryAfterDelete).toMatchObject({
      started: true,
      replayed: true,
      operationId: accepted.operationId,
      outcome: {
        kind: "review.start",
        error: {
          code: "REVIEW_WORKSPACE_DELETED",
          message: expect.stringContaining("Retry with a new action"),
        },
      },
    });
    const retryAfterDelete = await fixture.runtime.startPullRequestReview(
      { provider: "github", prKey, idempotencyKey: "new-action-after-delete" },
      undefined,
      "profile-a",
    );
    expect(retryAfterDelete).toMatchObject({ started: true, replayed: false });
    expect(retryAfterDelete.operationId).not.toBe(accepted.operationId);
    await vi.waitFor(() =>
      expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
        expect.objectContaining({
          operationId: retryAfterDelete.operationId,
          kind: "review.start",
          result: expect.objectContaining({ launched: true }),
        }),
      ),
    );
    expect(
      sessions.launches.filter((entry) => entry.launch?.args?.join(" ").includes("Perform a basic code review")),
    ).toHaveLength(2);
    const created = await fixture.runtime.createAutomation({
      parentWorkspaceId: "review-parent",
      name: "Automated review",
      definition: {
        enabled: true,
        trigger: { type: "event", source: "github", kinds: ["pr-new"], connectionId: "gh-1" },
        executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
        prompt: "PRIVATE REVIEW INSTRUCTIONS",
        location: "pr-review",
        policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 0 },
      },
    });
    expect("workspaceId" in created).toBe(true);
    const autoId = (created as { workspaceId: string }).workspaceId;
    const detectedAt = new Date(Date.now() + 100).toISOString();
    emitActivity?.(
      [
        {
          id: "auto-event",
          prKey,
          provider: "github",
          connectionId: "gh-1",
          profileId: "profile-a",
          kind: "pr-new",
          role: "reviewer",
          repositoryName: "acme/web",
          pullRequestNumber: 123,
          pullRequestTitle: "Fix parser",
          webUrl: "",
          headSha: reviewHead,
          draftState: "ready",
        },
      ],
      detectedAt,
    );
    await vi.waitFor(
      () => {
        const run = fixture.runtime.getPayload().automations.byWorkspaceId[autoId] as {
          currentRun?: { state: string };
        };
        if (run?.currentRun?.state !== "running") throw new Error(JSON.stringify(run));
        if (!sessions.launches.some((entry) => entry.workspace?.review?.automationRun?.workspaceId === autoId)) {
          throw new Error("automation review launch not recorded yet");
        }
      },
      { timeout: 15_000 },
    );
    // Not `.at(-1)`: on a slow runner another session may be launched after this one.
    const autoLaunch = sessions.launches.findLast(
      (entry) => entry.workspace?.review?.automationRun?.workspaceId === autoId,
    )!;
    expect(autoLaunch.launch?.args.join(" ")).toContain("--review-draft-only");
    // Unattended: nobody could answer a trust question, so the automation's run stays non-interactive.
    expect(autoLaunch.panel?.id).not.toBe("agent");
    expect(autoLaunch.launch?.args).toContain("-p");
    expect(autoLaunch.launch?.args).toContain("--setting-sources");
    expect(autoLaunch.launch?.args.join(" ")).not.toContain("PRIVATE REVIEW INSTRUCTIONS");
    expect(autoLaunch.workspace?.review?.automationRun?.workspaceId).toBe(autoId);
    const runId = autoLaunch.workspace!.review!.automationRun!.runId;
    expect(autoLaunch.launch?.args.join(" ")).toContain("--review-automation-run-id");
    expect(autoLaunch.launch?.args.join(" ")).toContain(runId);
    expect(
      await fs.readFile(
        path.join(checkoutDir, ".strideterm", "automations", autoId, "runs", runId, "PROMPT.md"),
        "utf8",
      ),
    ).toContain("PRIVATE REVIEW INSTRUCTIONS");
    (
      fixture.reviewBridgeStore.getPullRequestContext as unknown as { mockReturnValue: (value: unknown) => void }
    ).mockReturnValue({
      drafts: [
        { draftId: "own", status: "draft", authorAgent: `automation:${runId}` },
        { draftId: "other", status: "draft", authorAgent: "automation:other-run" },
      ],
    });
    const sessionId = `${autoLaunch.workspace!.id}:${autoLaunch.panel!.id}`;
    sessions.emit("terminal:exit", { sessionId, exitCode: 0 });
    await vi.waitFor(() => {
      const run = fixture.runtime.getPayload().automations.byWorkspaceId[autoId] as {
        lastRun?: { state: string; resultExcerpt?: string };
      };
      expect(run?.lastRun).toMatchObject({ state: "succeeded", resultExcerpt: "1 review draft created." });
    });
  });
});

describe("agent on a failed pipeline run", () => {
  test("checks out the failed commit, hands over the logs and a brief, and starts an interactive agent", async () => {
    const failedSha = "f".repeat(40);
    const tipSha = "e".repeat(40);
    const checkoutDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-pipeline-fix-"));
    const runFor = (buildId: number) => ({
      status: "completed",
      repository: {
        id: "repo-1",
        name: "orders",
        // Run 78 builds a repository outside Azure Repos: it gets a scratchpad with the logs, no checkout.
        type: buildId === 78 ? "GitHub" : "TfsGit",
        url: "https://dev.azure.com/acme/ABC/_git/orders",
      },
      facts: {
        pipelineName: "orders-release",
        projectName: "ABC",
        buildId,
        buildNumber: `20261103.${buildId}`,
        result: "failed",
        sourceBranch: "refs/heads/develop",
        sourceVersion: failedSha,
        webUrl: `https://dev.azure.com/acme/ABC/_build/results?buildId=${buildId}`,
        requestedFor: "Jana",
        records: [
          {
            id: "stage",
            parentId: "",
            name: "Build",
            type: "Stage",
            result: "failed",
            order: 1,
            logId: null,
            errors: [],
          },
          {
            id: "job",
            parentId: "stage",
            name: "Publish",
            type: "Job",
            result: "failed",
            order: 1,
            logId: 2,
            errors: [],
          },
          {
            id: "task",
            parentId: "job",
            name: "Scan image",
            type: "Task",
            result: "failed",
            order: 2,
            logId: 3,
            errors: ["Command failed: jf docker scan --fail=true"],
          },
        ],
      },
    });
    const quickFixRequests: Array<{ baseBranch: string; newBranchName: string; callerProfileId: string }> = [];
    class PipelineAzureManager extends EventEmitter {
      getSnapshot() {
        return {
          connections: [{ id: "ado-1", profileId: "profile-a", enabled: true }],
          pullRequests: {},
          trackedPullRequests: {},
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }
      async sync() {
        return this.getSnapshot();
      }
      stopPolling() {}
      configurePolling() {}
      setReviewWorkspaceMetadataStore() {}
      async ensurePullRequestDetail() {
        return null;
      }
      async getPipelineRunForAgent({ buildId }: { buildId: number }) {
        return runFor(buildId);
      }
      async getBuildStepLog({ logId }: { logId: number }) {
        return `step log ${logId}\nError: the image has a critical vulnerability\n`;
      }
      async openQuickFixWorkspace(options: { baseBranch: string; newBranchName: string; callerProfileId: string }) {
        quickFixRequests.push(options);
        return {
          parentWorkspaceId: "",
          workspace: {
            id: "pipeline-fix-ws",
            name: options.newBranchName,
            kind: "terminal",
            cwd: checkoutDir,
            profileId: "profile-a",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
            review: {
              provider: "azure-devops",
              prKey: "",
              connectionId: "ado-1",
              role: "author",
              checkout: { mode: "managed-worktree", rootPath: checkoutDir },
            },
            quickfix: { connectionId: "ado-1", projectName: "ABC", repositoryName: "orders", baseBranch: "develop" },
          },
        };
      }
    }
    class LaunchCaptureSessionManager extends FakeSessionManager {
      launches: Array<{ sessionId: string; launch?: { args: string[] } | null }> = [];
      override syncWithState() {}
      override async ensureSession(state: AppState, sessionId: string) {
        const [workspaceId, panelId] = sessionId.split(":");
        const workspace = state.workspaces.find((item) => item.id === workspaceId);
        const panel = workspace?.panels.find((item) => item.id === panelId);
        const launch = this.getSessionLaunch?.({ workspace, panel, sessionId }) as { args: string[] } | null;
        this.launches.push({ sessionId, launch });
        return super.ensureSession({ projects: state.workspaces }, sessionId);
      }
    }
    const sessions = new LaunchCaptureSessionManager();
    const gitCalls: string[][] = [];
    const execFileTextImpl = vi.fn(async (file: string, args: string[]) => {
      if (file !== "git") return { stdout: "/usr/bin/claude\n", stderr: "" };
      gitCalls.push(args);
      if (args[0] === "rev-parse" && args[1] === "--git-path") return { stdout: ".git/info/exclude\n", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: `${tipSha}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "desktop-workspace",
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "profile-a", name: "A", workspaceIds: [] },
        ],
        workspaces: [
          {
            id: "desktop-workspace",
            name: "Keep active",
            kind: "terminal",
            profileId: "default",
            cwd: "C:/work",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
          },
        ],
        windowSlots: [
          { id: "win-default", profileId: "default", activeWorkspaceId: "desktop-workspace", activeSessionId: "" },
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "", activeSessionId: "" },
        ],
        tabTemplates: [{ id: "claude", title: "Claude Code", command: "claude --model sonnet", icon: "" }],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              connections: [
                { id: "ado-1", enabled: true, profileId: "profile-a", orgUrl: "https://dev.azure.com/acme" },
              ],
            },
          },
        },
      },
      execFileTextImpl,
      dependencies: {
        AzureDevOpsManager: PipelineAzureManager,
        SessionManager: class {
          constructor(options: { getSessionLaunch?: unknown }) {
            Object.assign(sessions, new LaunchCaptureSessionManager(options as never));
            return sessions;
          }
        },
      },
    });
    fixtures.push(fixture);
    const input = { connectionId: "ado-1", projectName: "ABC", pipelineId: 5, buildId: 77 };

    // A window on another profile cannot start an agent on this profile's connection.
    await expect(
      fixture.runtime.startPipelineAgent({ ...input, idempotencyKey: "foreign" }, "win-default"),
    ).rejects.toThrow("Cross-profile refused");

    const finished = watchOperation(fixture);
    const accepted = await fixture.runtime.startPipelineAgent({ ...input, idempotencyKey: "click-1" }, "win-a");
    expect(accepted).toMatchObject({ started: true, replayed: false });
    const worktreeOutcome = await finished(accepted.operationId);
    expect(worktreeOutcome).toMatchObject({
      kind: "pipeline.agent",
      result: { launched: true, checkout: "worktree", agentName: "claude", buildId: 77 },
    });
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(worktreeOutcome);

    expect(quickFixRequests).toEqual([
      expect.objectContaining({
        baseBranch: "develop",
        newBranchName: "pipeline-fix/orders-release-20261103.77",
        callerProfileId: "profile-a",
      }),
    ]);
    // The fresh branch moves to the commit the run built: that is what the logs describe.
    expect(gitCalls).toContainEqual(["reset", "--hard", failedSha]);
    const runDir = path.join(checkoutDir, ".strideterm", "pipeline-run", "77");
    const brief = await fs.readFile(path.join(runDir, "BRIEF.md"), "utf8");
    expect(brief).toContain("Command failed: jf docker scan --fail=true");
    expect(brief).toContain("Build › Publish › Scan image");
    expect(brief).toMatch(/Log: logs\/002-Build-Publish-Scan-image\.log/u);
    expect((await fs.readdir(path.join(runDir, "logs"))).sort()).toEqual([
      "001-Build-Publish.log",
      "002-Build-Publish-Scan-image.log",
    ]);
    expect(await fs.readFile(path.join(checkoutDir, ".git", "info", "exclude"), "utf8")).toContain(
      "/.strideterm/pipeline-run/",
    );

    const workspace = fixture.store.getState().workspaces.find((item) => item.id === "pipeline-fix-ws");
    expect(workspace).toMatchObject({ name: "orders-release 20261103.77", profileId: "profile-a" });
    expect(workspace?.panels.filter((panel) => panel.command === "__files__")).toHaveLength(1);
    expect(workspace?.panels.find((panel) => panel.id === workspace.activePanelId)?.command).toContain("claude");
    // The agent is an ordinary interactive one: its first message names the brief, and it is not a one-shot run.
    const launch = sessions.launches.find((entry) => entry.sessionId.startsWith("pipeline-fix-ws:"))?.launch;
    const args = launch?.args || [];
    expect(args.join(" ")).toContain(".strideterm/pipeline-run/77/BRIEF.md");
    expect(args).not.toContain("-p");
    // The window that asked keeps its view; the renderer opens the workspace once the outcome arrives.
    expect(fixture.store.getState().activeWorkspaceId).toBe("desktop-workspace");

    // A second click on the same run while its workspace exists leads to that one.
    const again = await fixture.runtime.startPipelineAgent({ ...input, idempotencyKey: "click-2" }, "win-a");
    expect(again).toMatchObject({ replayed: true, operationId: accepted.operationId });
    expect(quickFixRequests).toHaveLength(1);

    const logsOnly = await fixture.runtime.startPipelineAgent(
      { ...input, buildId: 78, idempotencyKey: "click-3" },
      "win-a",
    );
    const logsOnlyOutcome = await finished(logsOnly.operationId);
    expect(logsOnlyOutcome).toMatchObject({ result: { launched: true, checkout: "logs-only" } });
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(logsOnlyOutcome);
    const scratchpad = fixture.store.getState().scratchpads?.find((item) => item.name === "orders-release 20261103.78");
    expect(scratchpad?.profileId).toBe("profile-a");
    expect(
      await fs.readFile(path.join(scratchpad!.path, ".strideterm", "pipeline-run", "78", "BRIEF.md"), "utf8"),
    ).toContain("GitHub repository");
    expect(quickFixRequests).toHaveLength(1);
    const logsOnlyWorkspace = fixture.store
      .getState()
      .workspaces.find((item) => item.name === "orders-release 20261103.78");
    expect(logsOnlyWorkspace?.panels.filter((panel) => panel.command === "__files__")).toHaveLength(1);
    expect(logsOnlyWorkspace?.panels.find((panel) => panel.id === logsOnlyWorkspace.activePanelId)?.command).toContain(
      "claude",
    );
  });
});

describe("start development on a Jira issue", () => {
  test("creates the linked branch, copies the issue with every comment and attachment, and starts the agent on TASK.md", async () => {
    const checkoutDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-jira-dev-"));
    tempPaths.push(checkoutDir);
    const quickFixRequests: Array<{ newBranchName: string; callerProfileId: string }> = [];
    class QuickFixAzureManager extends EventEmitter {
      getSnapshot() {
        return {
          connections: [{ id: "ado-1", profileId: "profile-a", enabled: true }],
          pullRequests: {},
          trackedPullRequests: {},
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }
      async sync() {
        return this.getSnapshot();
      }
      stopPolling() {}
      configurePolling() {}
      setReviewWorkspaceMetadataStore() {}
      async ensurePullRequestDetail() {
        return null;
      }
      async openQuickFixWorkspace(options: { newBranchName: string; callerProfileId: string }) {
        quickFixRequests.push(options);
        return {
          parentWorkspaceId: "",
          workspace: {
            id: `jira-dev-ws-${quickFixRequests.length}`,
            name: options.newBranchName,
            kind: "terminal",
            cwd: checkoutDir,
            profileId: "profile-a",
            activePanelId: "claude",
            // The quick-fix template already runs the agent tab: it has to be restarted to read its first message.
            panels: [
              { id: "claude", title: "Claude Code", command: "claude", startup: "default" },
              { id: "codex", title: "Codex", command: "codex --yolo", startup: "default" },
              { id: "shell", title: "Shell", command: "", shell: true, startup: "default" },
            ],
            review: {
              provider: "azure-devops",
              prKey: "",
              connectionId: "ado-1",
              role: "author",
              checkout: { mode: "managed-worktree", rootPath: checkoutDir },
            },
            quickfix: { connectionId: "ado-1", projectName: "ABC", repositoryName: "orders", baseBranch: "develop" },
          },
        };
      }
    }
    class LaunchCaptureSessionManager extends FakeSessionManager {
      launches: Array<{ sessionId: string; launch?: { args: string[] } | null }> = [];
      override syncWithState() {}
      override async ensureSession(state: AppState, sessionId: string) {
        const [workspaceId, panelId] = sessionId.split(":");
        const workspace = state.workspaces.find((item) => item.id === workspaceId);
        const panel = workspace?.panels.find((item) => item.id === panelId);
        const launch = this.getSessionLaunch?.({ workspace, panel, sessionId }) as { args: string[] } | null;
        this.launches.push({ sessionId, launch });
        return super.ensureSession({ projects: state.workspaces }, sessionId);
      }
    }
    const sessions = new LaunchCaptureSessionManager();
    const execFileTextImpl = vi.fn(async (file: string, args: string[]) => {
      if (file !== "git") return { stdout: "/usr/bin/claude\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--git-path") return { stdout: ".git/info/exclude\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const jiraRequests: string[] = [];
    let onJiraRead: (() => Promise<void>) | null = null;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      jiraRequests.push(url.pathname);
      const hook = onJiraRead;
      onJiraRead = null;
      await hook?.();
      if (url.pathname === "/jira/rest/api/2/issue/1001/comment")
        return new Response(
          JSON.stringify({
            comments: [
              {
                id: "1",
                author: { displayName: "Ann" },
                created: "2026-11-01T10:00:00.000Z",
                body: "First, use the EU tenant.",
              },
              {
                id: "2",
                author: { displayName: "Ben" },
                created: "2026-11-02T10:00:00.000Z",
                body: "Agreed; skip the US one.",
              },
            ],
          }),
        );
      if (url.pathname === "/jira/rest/api/2/issue/1001")
        return new Response(
          JSON.stringify({
            id: "1001",
            key: "ABC-1",
            fields: {
              summary: "Kafka workload identity",
              status: { name: "Open" },
              issuetype: { name: "Story" },
              project: { key: "ABC" },
              updated: "2026-11-02T10:00:00.000Z",
              description: "Switch Kafka to Entra ID workload identity.",
              attachment: [
                {
                  id: "50",
                  filename: "design.txt",
                  mimeType: "text/plain",
                  size: 5,
                  content: "https://jira.example.com/jira/secure/attachment/50/design.txt",
                },
              ],
            },
          }),
        );
      if (url.pathname.endsWith("/secure/attachment/50/design.txt")) return new Response("hello");
      return new Response("not found", { status: 404 });
    });
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "",
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "profile-a", name: "A", workspaceIds: ["home-a"] },
        ],
        workspaces: [
          {
            id: "home-a",
            name: "Home",
            cwd: checkoutDir,
            kind: "terminal",
            profileId: "profile-a",
            panels: [],
          } as unknown as WorkspaceState,
        ],
        windowSlots: [
          { id: "win-default", profileId: "default", activeWorkspaceId: "", activeSessionId: "" },
          { id: "win-a", profileId: "profile-a", activeWorkspaceId: "home-a", activeSessionId: "" },
        ],
        tabTemplates: [{ id: "claude", title: "Claude Code", command: "claude", icon: "" }],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              connections: [
                { id: "ado-1", enabled: true, profileId: "profile-a", orgUrl: "https://dev.azure.com/acme" },
              ],
            },
            jira: {
              connections: [
                {
                  id: "jira-a",
                  profileId: "profile-a",
                  label: "Jira",
                  enabled: true,
                  deployment: "data-center",
                  webUrl: "https://jira.example.com/jira",
                  apiBaseUrl: "https://jira.example.com/jira",
                  auth: { kind: "dc-pat", secretRef: "jira:jira-a:pat" },
                  accountPurpose: "personal",
                },
              ],
              queries: [],
            },
          },
        },
      },
      execFileTextImpl,
      dependencies: {
        AzureDevOpsManager: QuickFixAzureManager,
        fetchImpl,
        createCredentialStore: async (filePath: string, options: Parameters<typeof createCredentialStore>[1]) => {
          const real = await createCredentialStore(filePath, options);
          return { ...real, getSecret: (ref: string) => (ref === "jira:jira-a:pat" ? "pat" : real.getSecret(ref)) };
        },
        SessionManager: class {
          constructor(options: { getSessionLaunch?: unknown }) {
            Object.assign(sessions, new LaunchCaptureSessionManager(options as never));
            return sessions;
          }
        },
      },
    });
    fixtures.push(fixture);
    const gitCalls: Array<{ kind: "register" | "refresh"; ids: string[] }> = [];
    const windowWhenCreated: string[] = [];
    const realRefresh = fixture.git.refreshWorkspaces.bind(fixture.git);
    fixture.git.registerWorkspaces = (workspaces: WorkspaceState[] = []) => {
      gitCalls.push({ kind: "register", ids: workspaces.map((workspace) => workspace.id) });
      const slot = fixture.store.getState().windowSlots?.find((item) => item.id === "win-a");
      if (workspaces.some((workspace) => workspace.id === "jira-dev-ws-1"))
        windowWhenCreated.push(slot?.activeWorkspaceId ?? "");
      return Promise.resolve();
    };
    fixture.git.refreshWorkspaces = (workspaces: WorkspaceState[] = [], options = {}) => {
      gitCalls.push({ kind: "refresh", ids: workspaces.map((workspace) => workspace.id) });
      return realRefresh(workspaces, options);
    };
    const input = {
      jiraIssueRef: { connectionId: "jira-a", issueId: "1001", issueKey: "ABC-1" },
      target: {
        provider: "azure" as const,
        connectionId: "ado-1",
        projectName: "ABC",
        repositoryId: "repo-1",
        repositoryName: "orders",
        remoteUrl: "https://dev.azure.com/acme/ABC/_git/orders",
        baseBranch: "develop",
        newBranchName: "feature/ABC-1-kafka-workload-identity",
      },
      agent: "claude" as const,
    };

    // A window on another profile reaches neither the Jira nor the Azure DevOps connection of this one.
    await expect(
      fixture.runtime.startJiraDevelopment({ ...input, idempotencyKey: "foreign" }, "win-default"),
    ).rejects.toThrow("The Jira connection is not available in this profile.");
    expect(quickFixRequests).toHaveLength(0);

    const finished = watchOperation(fixture);
    const request = { ...input, model: "opus", effort: "high" as const, idempotencyKey: "click-1" };
    const second = { ...request, idempotencyKey: "same-issue-from-phone" };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    onJiraRead = () => gate;
    const accepted = await fixture.runtime.startJiraDevelopment(request, "win-a");
    expect(accepted).toMatchObject({ started: true, replayed: false });
    try {
      expect(await fixture.runtime.startJiraDevelopment(second, "win-a")).toMatchObject({
        operationId: accepted.operationId,
        replayed: true,
      });
    } finally {
      release();
    }
    const outcome = await finished(accepted.operationId);
    expect(await fixture.runtime.startJiraDevelopment(second, "win-a")).toMatchObject({
      operationId: accepted.operationId,
      replayed: true,
      outcome,
    });
    expect(outcome).toMatchObject({
      kind: "jira.start-development",
      result: {
        launched: true,
        agentName: "claude",
        issueKey: "ABC-1",
        comments: 2,
        attachments: 1,
        filesDir: ".strideterm/jira/ABC-1",
      },
    });
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(outcome);
    expect(quickFixRequests).toEqual([
      expect.objectContaining({ newBranchName: "feature/ABC-1-kafka-workload-identity", callerProfileId: "profile-a" }),
    ]);

    const dir = path.join(checkoutDir, ".strideterm", "jira", "ABC-1");
    const issue = await fs.readFile(path.join(dir, "ISSUE.md"), "utf8");
    expect(issue).toContain("# ABC-1: Kafka workload identity");
    expect(issue).toContain("Switch Kafka to Entra ID workload identity.");
    expect(issue.indexOf("First, use the EU tenant.")).toBeLessThan(issue.indexOf("Agreed; skip the US one."));
    expect(issue).toContain("[attachments/design.txt](attachments/design.txt)");
    expect(await fs.readFile(path.join(dir, "attachments", "design.txt"), "utf8")).toBe("hello");
    const task = await fs.readFile(path.join(dir, "TASK.md"), "utf8");
    expect(task).toContain("on the new branch `feature/ABC-1-kafka-workload-identity` created from `develop`");
    expect(task).toContain("`.strideterm/jira/ABC-1/ISSUE.md`");
    expect(await fs.readFile(path.join(checkoutDir, ".git", "info", "exclude"), "utf8")).toContain(
      "/.strideterm/jira/",
    );

    const workspace = fixture.store.getState().workspaces.find((item) => item.id === "jira-dev-ws-1");
    expect(workspace?.workItems).toEqual([
      expect.objectContaining({
        ref: expect.objectContaining({ issueKey: "ABC-1" }),
        summary: "Kafka workload identity",
      }),
    ]);
    expect(workspace?.panels.filter((panel) => panel.command === "__files__")).toHaveLength(1);
    expect(workspace?.activePanelId).toBe("claude");
    // Only the chosen agent starts; the inbox's other agent tab is there but waits, the shell is untouched.
    expect(workspace?.panels.find((panel) => panel.id === "codex")?.startup).toBe("manual");
    // The chosen agent starts once, with its first message, and starts with the workspace from then on.
    expect(sessions.launches.filter((entry) => entry.sessionId === "jira-dev-ws-1:claude")).toHaveLength(1);
    expect(workspace?.panels.find((panel) => panel.id === "claude")?.startup).toBe("default");
    expect(workspace?.panels.find((panel) => panel.id === "shell")?.startup).toBe("default");
    expect(sessions.launches.some((entry) => entry.sessionId === "jira-dev-ws-1:codex")).toBe(false);
    // Analyze first is the default: the agent specifies the issue in SPEC.md and changes no code yet.
    expect(task).toContain("Write the assignment to `.strideterm/jira/ABC-1/SPEC.md`");
    // The tab that got the issue is the one on screen, and it runs the chosen model and effort.
    expect(workspace?.activeViewId).toBe("jira-dev-ws-1:claude");
    // The window switches to the workspace once that tab is the active one, not when the quick-fix creates it:
    // a renderer reads the active tab as it activates the workspace, and would otherwise show the first agent tab.
    expect(windowWhenCreated[0]).toBe("home-a");
    expect(fixture.store.getState().windowSlots?.find((item) => item.id === "win-a")?.activeWorkspaceId).toBe(
      "jira-dev-ws-1",
    );
    expect(workspace?.panels.find((panel) => panel.id === "claude")?.command).toBe("claude --model opus --effort high");
    // The PR form reads the cached Git snapshot, and GitManager drops the snapshot of a workspace it has not
    // registered. Nothing activates this one from the renderer, so the run registers it before refreshing it.
    const firstRegistration = gitCalls.findIndex(
      (call) => call.kind === "register" && call.ids.includes("jira-dev-ws-1"),
    );
    expect(firstRegistration).toBeGreaterThanOrEqual(0);
    expect(
      gitCalls.findIndex(
        (call, index) => index > firstRegistration && call.kind === "refresh" && call.ids.includes("jira-dev-ws-1"),
      ),
    ).toBeGreaterThan(firstRegistration);
    // The agent's first message points at TASK.md; the instructions themselves stay in the file.
    const launch = sessions.launches.filter((entry) => entry.sessionId === "jira-dev-ws-1:claude").at(-1)?.launch;
    expect(launch?.args).not.toContain("-p");
    expect(launch?.args).toContain(
      "ABC-1 - kafka workload identity. Read .strideterm/jira/ABC-1/TASK.md first and follow it for Jira issue ABC-1.",
    );

    // Without an agent, the branch and the issue files are still prepared, and the user's own text is kept.
    const plain = await fixture.runtime.startJiraDevelopment(
      { ...input, agent: null, task: "Only look, do not change anything.", idempotencyKey: "click-2" },
      "win-a",
    );
    const plainOutcome = await finished(plain.operationId);
    expect(plainOutcome).toMatchObject({ result: { launched: false, issueKey: "ABC-1" } });
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(plainOutcome);
    expect(await fs.readFile(path.join(dir, "TASK.md"), "utf8")).toBe("Only look, do not change anything.\n");

    // A queued review must leave the preceding branch selected.
    const beforeReview = fixture.store.getState();
    const judged = await fixture.runtime.startJiraDevelopment(
      { ...input, mode: "implement", judge: "claude", model: "opus", effort: "high", idempotencyKey: "with-judge" },
      "win-a",
      { suppressActivation: true },
    );
    const reviewed = await finished(judged.operationId);
    expect(fixture.store.getState().activeWorkspaceId).toBe(beforeReview.activeWorkspaceId);
    expect(fixture.store.getState().windowSlots).toEqual(beforeReview.windowSlots);
    expect(reviewed).toMatchObject({
      result: { branchWorkspaceId: "jira-dev-ws-3", judge: "claude", launched: true },
    });
    const child = fixture.store.getState().workspaces.find((item) => item.id === reviewed.workspaceId);
    expect(child).toMatchObject({
      profileId: "profile-a",
      cwd: checkoutDir,
      task: {
        parentWorkspaceId: "jira-dev-ws-3",
        workerProviderConfig: { providerId: "claude", model: "opus", effort: "high", skipPermissions: false },
        judgeProviderConfig: { providerId: "claude", skipPermissions: false },
      },
    });
    expect(child?.task?.worktreeBranch).toBeFalsy();
    expect("result" in reviewed && reviewed.result.sessionId).toBe(child?.id + ":" + child?.task?.workerPanelId);
    expect(quickFixRequests).toHaveLength(3);

    // An accepted run does not depend on the window that asked: its slot is gone before the run reaches the
    // quick-fix, and the branch is still created in the profile captured at the start, with the issue linked.
    onJiraRead = async () => {
      await fixture.store.mutate((draft: AppState) => {
        draft.windowSlots = (draft.windowSlots || []).filter((slot) => slot.id !== "win-a");
      });
    };
    const orphaned = await fixture.runtime.startJiraDevelopment(
      { ...input, agent: null, idempotencyKey: "click-3" },
      "win-a",
    );
    const orphanedOutcome = await finished(orphaned.operationId);
    expect(orphanedOutcome).toMatchObject({ result: { launched: false, issueKey: "ABC-1" } });
    expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(orphanedOutcome);
    expect(fixture.store.getState().windowSlots?.some((slot) => slot.id === "win-a")).toBe(false);
    expect(quickFixRequests.at(-1)).toMatchObject({ callerProfileId: "profile-a" });
    const orphanWorkspace = fixture.store.getState().workspaces.find((item) => item.id === "jira-dev-ws-4");
    expect(orphanWorkspace?.profileId).toBe("profile-a");
    expect(orphanWorkspace?.workItems).toEqual([
      expect.objectContaining({ ref: expect.objectContaining({ issueKey: "ABC-1" }) }),
    ]);

    // The common launcher must forward the automation mode, even for a short-lived CLI.
    const restart = sessions.restartSession.bind(sessions);
    vi.spyOn(sessions, "restartSession").mockImplementationOnce(async (getState, id) => {
      const session = await restart(getState, id);
      return session && { ...session, status: "exited" };
    });
    const unattended = await fixture.runtime.startJiraDevelopment(
      { ...request, idempotencyKey: "automation-run" },
      "agent-profile:profile-a",
      { unattended: true, suppressActivation: true },
    );
    expect(await finished(unattended.operationId)).toMatchObject({ result: { launched: true } });
    const automated = sessions.launches.find((entry) => entry.sessionId === "jira-dev-ws-5:claude");
    expect(automated?.launch?.args).toContain("-p");
  });
});

describe("review agent preparation", () => {
  test("uses the Azure parent cache root, launches the selected panel, and rejects invalid scope", async () => {
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "review-agent-parent-"));
    tempPaths.push(parentRoot);
    const cacheRepoPath = path.join(parentRoot, "repos", "connection", "repository");
    await fs.mkdir(cacheRepoPath, { recursive: true });
    const connection = {
      id: "ado-1",
      enabled: true,
      profileId: "profile-a",
      tokenRef: "ado-token",
      orgUrl: "https://dev.azure.com/acme",
      login: "me",
      reviewRoot: parentRoot,
    };
    const discoveredRepository = {
      id: "repo-1",
      name: "web-app",
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
    };
    const cacheRequests: Array<Record<string, unknown>> = [];
    let cacheBarrier: { promise: Promise<void>; release: () => void; started: () => void } | null = null;
    class PreparationAzureManager extends EventEmitter {
      getSnapshot() {
        return {
          connections: [connection],
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
          trackedPullRequests: {},
          pullRequests: {},
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }
      async sync() {
        return this.getSnapshot();
      }
      stopPolling() {}
      configurePolling() {}
      setReviewWorkspaceMetadataStore() {}
      async listQuickFixRepositories(connectionId: string, projectName: string) {
        expect(connectionId).toBe(connection.id);
        expect(projectName).toBe("Platform");
        return [discoveredRepository];
      }
      resolveAzureConnectionAndToken(connectionId: string) {
        expect(connectionId).toBe(connection.id);
        return { connection, token: "secret-token" };
      }
      async ensureCacheRepo(input: Record<string, unknown>) {
        cacheRequests.push(input);
        if (cacheBarrier) {
          cacheBarrier.started();
          await cacheBarrier.promise;
        }
        return cacheRepoPath;
      }
    }
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "profile-a", name: "A", workspaceIds: [] },
        ],
        workspaces: [
          {
            id: "azure-parent",
            name: "Azure project",
            kind: "azure",
            cwd: parentRoot,
            profileId: "profile-a",
            panels: [
              { id: "agent-panel", title: "Claude", command: "claude --model sonnet", shell: true },
              { id: "other-panel", title: "Shell", command: "", shell: true },
            ],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 900, height: 700 },
            lastFocusedAt: 1,
          },
          {
            id: "win-profile-a",
            profileId: "profile-a",
            activeWorkspaceId: "azure-parent",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 900, height: 700 },
            lastFocusedAt: 2,
          },
        ],
        settings: { integrations: { azureDevops: { enabled: true, connections: [connection] } } },
      },
      dependencies: { AzureDevOpsManager: PreparationAzureManager },
    });
    fixtures.push(fixture);

    await expect(
      fixture.runtime.startReviewAgentPreparation(
        {
          parentWorkspaceId: "azure-parent",
          provider: "azure-devops",
          connectionId: "ado-1",
          projectName: "Platform",
          repositoryId: "repo-1",
          panelId: "agent-panel",
          idempotencyKey: "setup-cross-profile",
        },
        "win-default",
      ),
    ).rejects.toThrow("Cross-profile refused");
    await expect(
      fixture.runtime.startReviewAgentPreparation(
        {
          parentWorkspaceId: "azure-parent",
          provider: "azure-devops",
          connectionId: "ado-1",
          projectName: "Platform",
          repositoryId: "repo-1",
          panelId: "other-panel",
          idempotencyKey: "setup-invalid-panel",
        },
        "win-profile-a",
      ),
    ).rejects.toThrow("Choose a saved local");
    expect(cacheRequests).toHaveLength(0);

    let releaseCache!: () => void;
    let cacheStarted!: () => void;
    const cacheStartedPromise = new Promise<void>((resolve) => (cacheStarted = resolve));
    const cacheGate = new Promise<void>((resolve) => (releaseCache = resolve));
    cacheBarrier = { promise: cacheGate, release: releaseCache, started: cacheStarted };
    const cancelled = await fixture.runtime.startReviewAgentPreparation(
      {
        parentWorkspaceId: "azure-parent",
        provider: "azure-devops",
        connectionId: "ado-1",
        projectName: "Platform",
        repositoryId: "repo-1",
        panelId: "agent-panel",
        idempotencyKey: "setup-cancel-before-launch",
      },
      "win-profile-a",
    );
    await cacheStartedPromise;
    expect(
      await fixture.runtime.stopReviewAgentPreparation({ operationId: cancelled.operationId }, "win-profile-a"),
    ).toEqual({ ok: true });
    releaseCache();
    await vi.waitFor(() =>
      expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
        expect.objectContaining({
          operationId: cancelled.operationId,
          error: expect.objectContaining({ message: "Review setup was closed." }),
        }),
      ),
    );
    expect([...fixture.sessionManager.sessions.keys()].some((id: string) => id.startsWith("review-agent-setup-"))).toBe(
      false,
    );
    cacheBarrier = null;
    cacheRequests.length = 0;

    const accepted = await fixture.runtime.startReviewAgentPreparation(
      {
        parentWorkspaceId: "azure-parent",
        provider: "azure-devops",
        connectionId: "ado-1",
        projectName: "Platform",
        repositoryId: "repo-1",
        panelId: "agent-panel",
        idempotencyKey: "setup-valid",
      },
      "win-profile-a",
    );
    await vi.waitFor(() =>
      expect(fixture.runtime.getPayload().operations.lastResults).toContainEqual(
        expect.objectContaining({
          operationId: accepted.operationId,
          kind: "review-agent.prepare",
          result: expect.objectContaining({ agentName: "claude", repositoryName: "web-app" }),
        }),
      ),
    );
    const finished = fixture.runtime
      .getPayload()
      .operations.lastResults.find((item) => item.operationId === accepted.operationId);
    const resultSessionId = finished && "result" in finished ? finished.result.sessionId : undefined;
    expect(cacheRequests).toEqual([
      expect.objectContaining({
        connection,
        repository: discoveredRepository,
        reviewRoot: parentRoot,
      }),
    ]);
    expect(resultSessionId).toMatch(/^review-agent-setup-[0-9a-f-]+:agent$/);
    expect(
      fixture.store
        .getState()
        .workspaces.find((workspace: WorkspaceState) => workspace.id.startsWith("review-agent-setup-")),
    ).toBeUndefined();
    expect(fixture.sessionManager.sessions.get(resultSessionId)).toMatchObject({
      command: "claude --model sonnet",
      status: "running",
    });
    expect(fixture.runtime.isReviewAgentPreparationSessionId(resultSessionId)).toBe(true);
    expect(fixture.runtime.reviewAgentPreparationSessionOwner(resultSessionId)).toBe("win-profile-a");
    await expect(
      fixture.runtime.stopReviewAgentPreparation({ sessionId: resultSessionId }, "win-default"),
    ).rejects.toThrow("another client");
    expect(await fixture.runtime.stopReviewAgentPreparation({ sessionId: resultSessionId }, "win-profile-a")).toEqual({
      ok: true,
    });
    expect(
      fixture.store.getState().workspaces.find((workspace: WorkspaceState) => workspace.id === "azure-parent")?.panels,
    ).toHaveLength(2);
  });
});
