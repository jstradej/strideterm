import type { GitHubManager } from "./github-manager.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import * as githubIssueContext from "./github-issue-context.js";
import { GitHubHttpError } from "./github-api.js";
import type { GitHubWorkspacePullRequest } from "../shared/github-workspace-pr.js";
import { gitHubProjectPageRetryMessage } from "../shared/github-project.js";
import { createAzureReviewStore } from "./azure-review-store.js";
import { createOperationRegistry } from "./operation-registry.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";

// The GitHub per-PR mutations (mark-seen / comment / submit-review) moved into
// slotAwareRoute this round, so the runtime now receives the caller's viewer id
// and must refuse a PR outside that viewer's profile — otherwise a remote client
// bound to profile B could clear badges on / comment on / review a profile-A PR
// it sees in the global snapshot (#32/#58/#63).
describe("GitHub per-PR mutations — cross-profile viewer guard", () => {
  function makeHandlers(callerProfileId: string | null) {
    const markPullRequestSeen = vi.fn(async () => {});
    const addPullRequestComment = vi.fn(async () => {});
    const submitPullRequestReview = vi.fn(async () => {});
    const setReviewThreadResolved = vi.fn(async () => {});
    const broadcastState = vi.fn();
    const refreshGitHub = vi.fn(async () => {});
    // A review action credits the workspace this PR is checked out in with
    // work (V2 plan, Fáze 3), so the handler resolves it from state.
    const recordWorkspaceWork = vi.fn(async () => {});
    // The review workspace must live in the PR's own profile: since V6 the
    // local lookup is scoped to the profile the PR snapshot declares, so a
    // marker in another profile is no longer picked up ahead of the fallback.
    const getState = () => ({ workspaces: [{ id: "ws-review", profileId: "p1", review: { prKey: "gh:pr1" } }] });
    const handlers = createGitHubHandlers({
      github: { markPullRequestSeen, addPullRequestComment, submitPullRequestReview, setReviewThreadResolved },
      broadcastState,
      refreshGitHub,
      getState,
      recordWorkspaceWork,
      getPayload: () => ({ github: { pullRequests: { "gh:pr1": { prKey: "gh:pr1", profileId: "p1" } } } }),
      getViewerProfileId: () => callerProfileId,
      getViewerActiveWorkspaceId: () => "",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return {
      handlers,
      markPullRequestSeen,
      addPullRequestComment,
      submitPullRequestReview,
      recordWorkspaceWork,
      setReviewThreadResolved,
      broadcastState,
    };
  }

  test("mark-seen / comment / review are refused from a different-profile window", async () => {
    const { handlers, markPullRequestSeen, addPullRequestComment, submitPullRequestReview } = makeHandlers("p2");
    await expect(handlers.markGitHubPullRequestSeen("gh:pr1", "remote:sess-b")).rejects.toThrow(/Cross-profile/);
    await expect(handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "x" }, "remote:sess-b")).rejects.toThrow(
      /Cross-profile/,
    );
    await expect(
      handlers.submitGitHubPullRequestReview({ prKey: "gh:pr1", event: "APPROVE" }, "remote:sess-b"),
    ).rejects.toThrow(/Cross-profile/);
    expect(markPullRequestSeen).not.toHaveBeenCalled();
    expect(addPullRequestComment).not.toHaveBeenCalled();
    expect(submitPullRequestReview).not.toHaveBeenCalled();
  });

  test("only resolves a GitHub review thread in the caller's profile", async () => {
    const input = { prKey: "gh:pr1", rootCommentId: 7, resolved: true };
    const denied = makeHandlers("p2");
    await expect(denied.handlers.setGitHubReviewThreadResolved(input, "remote:sess-b")).rejects.toThrow(
      /Cross-profile/,
    );
    expect(denied.setReviewThreadResolved).not.toHaveBeenCalled();

    const allowed = makeHandlers("p1");
    await allowed.handlers.setGitHubReviewThreadResolved(input, "remote:sess-a");
    expect(allowed.setReviewThreadResolved).toHaveBeenCalledExactlyOnceWith("gh:pr1", 7, true, "p1");
    expect(allowed.broadcastState).toHaveBeenCalledOnce();
  });

  test("rejects invalid workspace-open options before opening a GitHub review", async () => {
    const { handlers } = makeHandlers("p1");
    await expect(
      handlers.openGitHubPullRequest({ prKey: "gh:pr1", forceReview: "true" }, "remote:sess-a"),
    ).rejects.toThrow("forceReview");
    await expect(handlers.openGitHubPullRequest({ prKey: "gh:pr1", workspaceId: 7 }, "remote:sess-a")).rejects.toThrow(
      "workspaceId",
    );
  });

  test("rejects malformed comments without falling back to a general PR comment", async () => {
    const { handlers, addPullRequestComment } = makeHandlers("p1");
    await expect(
      handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "reply", threadId: 0 }, "remote:sess-a"),
    ).rejects.toThrow();
    await expect(handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "" }, "remote:sess-a")).rejects.toThrow();
    expect(addPullRequestComment).not.toHaveBeenCalled();

    await handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "reply", threadId: "7" }, "remote:sess-a");
    expect(addPullRequestComment).toHaveBeenCalledExactlyOnceWith({
      prKey: "gh:pr1",
      body: "reply",
      threadId: "7",
      viewerProfileId: "p1",
    });
  });

  test("validates the review event and strips internal options from web requests", async () => {
    const { handlers, submitPullRequestReview } = makeHandlers("p1");
    await expect(
      handlers.submitGitHubPullRequestReview({ prKey: "gh:pr1", event: "PENDING" }, "remote:sess-a"),
    ).rejects.toThrow();
    expect(submitPullRequestReview).not.toHaveBeenCalled();

    await handlers.submitGitHubPullRequestReview(
      {
        prKey: "gh:pr1",
        event: "APPROVE",
        commitId: "untrusted",
        expectedIdentity: { nodeId: "untrusted" },
        assertActionCurrent: "untrusted",
      },
      "remote:sess-a",
    );
    expect(submitPullRequestReview).toHaveBeenCalledExactlyOnceWith({
      prKey: "gh:pr1",
      event: "APPROVE",
      viewerProfileId: "p1",
    });
  });

  test("allowed for the caller's own profile, and credits the review workspace with work", async () => {
    const { handlers, markPullRequestSeen, addPullRequestComment, submitPullRequestReview, recordWorkspaceWork } =
      makeHandlers("p1");
    await handlers.markGitHubPullRequestSeen("gh:pr1", "remote:sess-a");
    await handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "x" }, "remote:sess-a");
    await handlers.submitGitHubPullRequestReview({ prKey: "gh:pr1", event: "APPROVE" }, "remote:sess-a");
    expect(markPullRequestSeen).toHaveBeenCalledWith("gh:pr1");
    expect(addPullRequestComment).toHaveBeenCalledExactlyOnceWith({
      prKey: "gh:pr1",
      body: "x",
      viewerProfileId: "p1",
    });
    expect(submitPullRequestReview).toHaveBeenCalledExactlyOnceWith({
      prKey: "gh:pr1",
      event: "APPROVE",
      viewerProfileId: "p1",
    });
    // Comment + review submission are work; mark-seen is not.
    expect(recordWorkspaceWork.mock.calls).toEqual([
      ["ws-review", "remote:sess-a"],
      ["ws-review", "remote:sess-a"],
    ]);
  });

  test("a comment answers without waiting for the follow-up GitHub refresh", async () => {
    // A full sync can outlast the 30 s mobile-relay response limit; the comment
    // is already published, so the refresh runs in the background.
    let finishRefresh: (() => void) | undefined;
    const refreshGitHub = vi.fn(() => new Promise<void>((resolve) => (finishRefresh = resolve)));
    const addPullRequestComment = vi.fn(async () => {});
    const handlers = createGitHubHandlers({
      github: { addPullRequestComment },
      broadcastState: vi.fn(),
      refreshGitHub,
      getState: () => ({ workspaces: [] }),
      recordWorkspaceWork: vi.fn(async () => {}),
      getPayload: () => ({ github: { pullRequests: { "gh:pr1": { prKey: "gh:pr1", profileId: "p1" } } } }),
      getViewerProfileId: () => "p1",
      getViewerActiveWorkspaceId: () => "",
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "x" }, "remote:sess-a")).resolves.toEqual(
      expect.objectContaining({ github: expect.anything() }),
    );
    expect(refreshGitHub).toHaveBeenCalledOnce();
    finishRefresh?.();
  });

  test("a review answers without waiting for the follow-up GitHub refresh, and logs its failure", async () => {
    let failRefresh: ((error: Error) => void) | undefined;
    const refreshGitHub = vi.fn(() => new Promise<void>((_resolve, reject) => (failRefresh = reject)));
    const submitPullRequestReview = vi.fn(async () => {});
    const warn = vi.fn();
    const handlers = createGitHubHandlers({
      github: { submitPullRequestReview },
      broadcastState: vi.fn(),
      refreshGitHub,
      getState: () => ({ workspaces: [] }),
      recordWorkspaceWork: vi.fn(async () => {}),
      getPayload: () => ({ github: { pullRequests: { "gh:pr1": { prKey: "gh:pr1", profileId: "p1" } } } }),
      getViewerProfileId: () => "p1",
      getViewerActiveWorkspaceId: () => "",
      log: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(
      handlers.submitGitHubPullRequestReview({ prKey: "gh:pr1", event: "APPROVE" }, "remote:sess-a"),
    ).resolves.toEqual(expect.objectContaining({ github: expect.anything() }));
    expect(submitPullRequestReview).toHaveBeenCalledOnce();
    expect(refreshGitHub).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    failRefresh?.(new Error("sync down"));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "submitGitHubPullRequestReview: refresh after review failed",
        expect.objectContaining({ prKey: "gh:pr1", error: "sync down" }),
      ),
    );
  });

  test("a failed follow-up refresh is logged and does not fail the published comment", async () => {
    const warn = vi.fn();
    const handlers = createGitHubHandlers({
      github: { addPullRequestComment: vi.fn(async () => {}) },
      broadcastState: vi.fn(),
      refreshGitHub: vi.fn(async () => {
        throw new Error("sync down");
      }),
      getState: () => ({ workspaces: [] }),
      recordWorkspaceWork: vi.fn(async () => {}),
      getPayload: () => ({ github: { pullRequests: { "gh:pr1": { prKey: "gh:pr1", profileId: "p1" } } } }),
      getViewerProfileId: () => "p1",
      getViewerActiveWorkspaceId: () => "",
      log: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(
      handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "x" }, "remote:sess-a"),
    ).resolves.toBeDefined();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "commentGitHubPullRequest: refresh after comment failed",
        expect.objectContaining({ prKey: "gh:pr1", error: "sync down" }),
      ),
    );
  });

  test("a refused cross-profile review action credits nothing", async () => {
    const { handlers, recordWorkspaceWork } = makeHandlers("p2");
    await expect(handlers.commentGitHubPullRequest({ prKey: "gh:pr1", body: "x" }, "remote:sess-b")).rejects.toThrow();
    expect(recordWorkspaceWork).not.toHaveBeenCalled();
  });

  test("desktop IPC (no viewer id → null profile) is unaffected", async () => {
    const { handlers, markPullRequestSeen } = makeHandlers(null);
    await handlers.markGitHubPullRequestSeen("gh:pr1");
    expect(markPullRequestSeen).toHaveBeenCalledWith("gh:pr1");
  });
});

describe("githubCreatePullRequest — a quickfix branch becomes a review workspace", () => {
  const SHA = "a".repeat(40);
  const remoteUrl = "https://github.com/acme/repo.git";

  function promotionFixture(
    withFork = false,
    operations?: ReturnType<typeof createOperationRegistry>,
    filters: { repositoryFilters?: string[]; ownerFilters?: string[] } = {},
  ) {
    const workspace = {
      id: "ws-qf",
      profileId: "default",
      cwd: "C:/fake/qf",
      githubPullRequestLinks: [] as GitHubWorkspacePullRequest[],
      connectionId: "conn-1",
      review: {
        provider: "github",
        prKey: "",
        connectionId: "conn-1",
        repository: { owner: "acme", name: "repo", fullName: "acme/repo", remoteUrl },
        pullRequest: null,
        checkout: { mode: "managed-worktree", rootPath: "C:/fake/qf", cacheRepoPath: "" },
      },
      quickfix: {
        connectionId: "conn-1",
        projectName: "",
        repositoryId: "",
        repositoryName: "",
        remoteUrl,
        baseBranch: "main",
        parentWorkspaceId: "",
        branchName: "fix/login",
        sourceBaselineSha: SHA,
      },
    };
    const state = { workspaces: [workspace] };
    const createPullRequestForWorkspace = vi.fn(async () => ({
      pullRequestNumber: 9,
      nodeId: "created-pr-node",
      restId: 709,
      repositoryId: "501",
      sourceRepositoryId: 77,
      title: "T",
      url: "https://github.com/acme/repo/pull/9",
    }));
    const refreshGit = vi.fn(async () => {});
    const refreshGitHub = vi.fn(async () => {});
    const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const snapshot = {
      available: true,
      remotes: withFork
        ? { origin: remoteUrl, upstream: "git@github.com:project/upstream.git" }
        : { origin: remoteUrl },
      branch: "fix/login",
      upstream: withFork ? "origin/remote-login" : "",
    };
    const listRemoteBranches = vi.fn(async () => ["main", "release/main"]);
    const getPullRequestTemplate = vi.fn(async () => ({
      path: ".github/pull_request_template.md",
      body: "## Summary",
    }));
    const listPullRequestTemplates = vi.fn(async () => ({
      paths: [".github/PULL_REQUEST_TEMPLATE/bug.md"],
      partial: false,
    }));
    const verifyPullRequestFork = vi.fn(async () => ({ id: "77", canPush: true, targetRepositoryId: "88" }));
    const findOpenPullRequestForWorkspace = vi.fn(async () => ({
      pullRequestNumber: 9,
      nodeId: "created-pr-node",
      restId: 709,
      repositoryId: "501",
      sourceRepositoryId: 77,
      url: "https://github.com/acme/repo/pull/9",
      title: "T",
    }));
    const lookupResult = {
      restId: 709,
      repositoryId: "501",
      number: 9,
      nodeId: "pr-node",
      repository: "project/upstream",
      webUrl: "https://github.com/project/upstream/pull/9",
      state: "open",
      sourceRepository: "acme/repo",
      sourceBranch: "remote-login",
      targetBranch: "main",
      draft: true,
    };
    const inspectWorkspacePullRequest = vi.fn(async () => lookupResult);
    const upsertTrackedPullRequest = vi.fn(async (_key: string, _patch: unknown, validate?: () => void) => {
      validate?.();
    });
    const recordAuthenticationFailure = vi.fn();
    const inspectPullRequestLabels = vi.fn(async () => ({ id: 183, labels: ["existing"] }));
    const addPullRequestLabels = vi.fn(async () => {});
    const addPullRequestAssignees = vi.fn(async () => {});
    const inspectWorkspaceReviewRequest = vi.fn(async () => ({
      id: 183,
      revision: [["head"], ["base"]],
      reviewer: { login: "Alice", id: 99 },
    }));
    const requestWorkspacePullRequestReview = vi.fn(async () => {});
    const seedPullRequestSummary = vi.fn();
    const handlers = createGitHubHandlers({
      operations,
      getState: () => state,
      getGitHubConnections: () => [
        { id: "conn-1", ...filters },
        { id: "conn-2", ...filters },
      ],
      getViewerProfileId: () => "default",
      credentialStore: { getSecret: () => "test-token" },
      assertWorkspaceInViewerProfile: vi.fn(),
      store: { mutate: async (mutator: (draft: typeof state) => void) => mutator(state) },
      github: {
        createPullRequestForWorkspace,
        verifyPullRequestRepository: async () => "501",
        findOpenPullRequestForWorkspace,
        inspectWorkspacePullRequest,
        listRemoteBranches,
        getPullRequestTemplate,
        listPullRequestTemplates,
        inspectPullRequestLabels,
        recordAuthenticationFailure,
        addPullRequestLabels,
        addPullRequestAssignees,
        inspectWorkspaceReviewRequest,
        requestWorkspacePullRequestReview,
        inspectPullRequestAssignees: vi.fn(async () => ({ id: 183, entries: ["existing"] })),
        _getAuthenticatedUserIdentity: vi.fn(async () => ({ id: "77", login: "operator" })),
        verifyPullRequestFork,
        seedPullRequestSummary,
      },
      azureReviewStore: { upsertTrackedPullRequest },
      git: { getSnapshot: () => snapshot },
      resolveGitWorkspace: () => workspace,
      resolveGitRootPath: () => "",
      refreshGit,
      refreshGitHub,
      log,
      broadcastState: vi.fn(),
      getPayload: () => ({}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const create = (payload: Record<string, unknown> = {}) =>
      handlers.githubCreatePullRequest({ workspaceId: "ws-qf", targetBranch: "main", title: "T", ...payload });
    const listBranches = (payload: Record<string, unknown>) =>
      handlers.githubListRemoteBranches({ workspaceId: "ws-qf", ...payload });
    const loadTemplate = (payload: Record<string, unknown>) =>
      handlers.githubGetPullRequestTemplate({ workspaceId: "ws-qf", ...payload });
    const labelPr = (payload: Record<string, unknown>, windowId = "desktop") =>
      handlers.githubUpdatePullRequestLabels({ workspaceId: "ws-qf", ...payload }, windowId);
    const assignPr = (payload: Record<string, unknown>, windowId = "desktop") =>
      handlers.githubUpdatePullRequestAssignees({ workspaceId: "ws-qf", ...payload }, windowId);
    const requestReview = (payload: Record<string, unknown>, windowId = "desktop") =>
      handlers.githubRequestPullRequestReviewer({ workspaceId: "ws-qf", ...payload }, windowId);
    return {
      create,
      changeLink: (payload: Record<string, unknown>) =>
        handlers.changeGitHubWorkspacePullRequest({ workspaceId: "ws-qf", ...payload }),
      lookupResult,
      inspectWorkspacePullRequest,
      labelPr,
      assignPr,
      requestReview,
      inspectWorkspaceReviewRequest,
      requestWorkspacePullRequestReview,
      addPullRequestAssignees,
      addPullRequestLabels,
      inspectPullRequestLabels,
      recordAuthenticationFailure,
      createPullRequestForWorkspace,
      seedPullRequestSummary,
      refreshGit,
      refreshGitHub,
      log,
      state,
      snapshot,
      listBranches,
      listRemoteBranches,
      getPullRequestTemplate,
      listPullRequestTemplates,
      loadTemplate,
      verifyPullRequestFork,
      findOpenPullRequestForWorkspace,
      upsertTrackedPullRequest,
    };
  }

  test("rejects malformed pull request creation fields before calling GitHub", async () => {
    const { create, createPullRequestForWorkspace } = promotionFixture();
    await expect(create({ isDraft: "false" })).rejects.toThrow("isDraft");
    await expect(create({ targetBranch: "-invalid" })).rejects.toThrow("targetBranch");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
  });

  test("verifies and persists a fork pull request association, refreshes it and unlinks locally", async () => {
    const { changeLink, state, lookupResult, inspectWorkspacePullRequest } = promotionFixture(true);
    const target = { connectionId: "conn-1", origin: "https://github.com", repository: "project/upstream", number: 9 };
    const source = { sourceRepository: "acme/repo", sourceBranch: "remote-login", targetBranch: "main" };
    await expect(changeLink({ action: "link", target, ...source, sourceBranch: "fix/login" })).rejects.toThrow(
      "tracking branch",
    );
    expect(inspectWorkspacePullRequest).not.toHaveBeenCalled();
    lookupResult.sourceRepository = "other/repo";
    await expect(changeLink({ action: "link", target, ...source })).rejects.toThrow("verified repository and branches");
    expect(state.workspaces[0].githubPullRequestLinks).toEqual([]);

    lookupResult.sourceRepository = source.sourceRepository;
    await expect(changeLink({ action: "link", target: { ...target, nodeId: "old-node" }, ...source })).rejects.toThrow(
      "pull request identity changed",
    );
    await changeLink({ action: "link", target: { ...target, nodeId: "pr-node" }, ...source });
    expect(state.workspaces[0].githubPullRequestLinks).toEqual([
      {
        ...target,
        ...source,
        rootPath: "C:/fake/qf",
        state: "open",
        draft: true,
        nodeId: "pr-node",
        restId: 709,
        repositoryId: "501",
      },
    ]);

    state.workspaces[0].githubPullRequestLinks[0].requiresVerification = true;
    lookupResult.nodeId = "replacement";
    await expect(changeLink({ action: "refresh", target })).rejects.toThrow("pull request identity changed");
    expect(state.workspaces[0].githubPullRequestLinks[0]).toMatchObject({ state: "open", nodeId: "pr-node" });
    lookupResult.nodeId = "pr-node";
    lookupResult.repositoryId = "502";
    await expect(changeLink({ action: "refresh", target })).rejects.toThrow("pull request identity changed");
    lookupResult.repositoryId = "501";
    lookupResult.restId = 710;
    await expect(changeLink({ action: "refresh", target })).rejects.toThrow("pull request identity changed");
    lookupResult.restId = 709;
    lookupResult.state = "merged";
    lookupResult.draft = false;
    await changeLink({ action: "refresh", target });
    expect(state.workspaces[0].githubPullRequestLinks[0]).toMatchObject({ state: "merged", draft: false });
    expect(state.workspaces[0].githubPullRequestLinks[0]).not.toHaveProperty("requiresVerification");
    await expect(changeLink({ action: "unlink", target: { ...target, number: 10 } })).rejects.toThrow(
      "linked pull request changed",
    );
    const count = inspectWorkspacePullRequest.mock.calls.length;
    await changeLink({ action: "unlink", target });
    expect(state.workspaces[0].githubPullRequestLinks).toEqual([]);
    expect(inspectWorkspacePullRequest).toHaveBeenCalledTimes(count);
  });

  test("binds a separate label confirmation to the account, pull request and label selection", async () => {
    const { labelPr, addPullRequestLabels, createPullRequestForWorkspace, inspectPullRequestLabels } =
      promotionFixture();
    const request = {
      connectionId: "conn-1",
      pullRequestUrl: "https://github.com/acme/repo/pull/9",
      labels: ["needs review", "Needs Review", "bug"],
    };
    await expect(labelPr(request, "remote:viewer")).rejects.toThrow("from the desktop");
    await expect(labelPr({ ...request, pullRequestUrl: "https://github.com/acme/other/pull/9" })).rejects.toThrow(
      "outside the configured GitHub remotes",
    );
    expect(inspectPullRequestLabels).not.toHaveBeenCalled();
    const preview = await labelPr(request);
    expect(preview).toMatchObject({
      kind: "preview",
      account: "operator",
      repository: "acme/repo",
      number: 9,
      labels: ["Needs Review", "bug"],
    });
    expect(addPullRequestLabels).not.toHaveBeenCalled();
    if (preview.kind !== "preview") throw new Error("Expected a label preview.");
    await expect(labelPr({ ...request, confirmation: preview.confirmation, labels: ["different"] })).rejects.toThrow(
      "labels changed",
    );
    expect(addPullRequestLabels).not.toHaveBeenCalled();
    inspectPullRequestLabels.mockResolvedValueOnce({ id: 184, labels: [] });
    await expect(labelPr({ ...request, confirmation: preview.confirmation })).rejects.toThrow("pull request");
    expect(addPullRequestLabels).not.toHaveBeenCalled();
    await expect(labelPr({ ...request, confirmation: preview.confirmation })).resolves.toMatchObject({
      kind: "applied",
    });
    expect(addPullRequestLabels).toHaveBeenCalledOnce();
    await expect(labelPr({ ...request, confirmation: preview.confirmation })).rejects.toThrow("expired");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
  });

  test("rejects metadata changes when the linked PR has a different REST identity", async () => {
    const { labelPr, state, addPullRequestLabels } = promotionFixture();
    state.workspaces[0].githubPullRequestLinks.push({
      rootPath: "C:/fake/qf",
      connectionId: "conn-1",
      origin: "https://github.com",
      repository: "acme/repo",
      number: 9,
      restId: 184,
      sourceRepository: "acme/repo",
      sourceBranch: "fix/login",
      targetBranch: "main",
      state: "open",
      draft: false,
    });
    await expect(
      labelPr({
        connectionId: "conn-1",
        pullRequestUrl: "https://github.com/acme/repo/pull/9",
        labels: ["bug"],
      }),
    ).rejects.toThrow("The linked GitHub pull request identity changed");
    expect(addPullRequestLabels).not.toHaveBeenCalled();
  });

  test("records revoked GitHub credentials during metadata verification and submission", async () => {
    const { labelPr, inspectPullRequestLabels, addPullRequestLabels, recordAuthenticationFailure } = promotionFixture();
    const target = { connectionId: "conn-1", pullRequestUrl: "https://github.com/acme/repo/pull/9", labels: ["bug"] };
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const forbidden = new GitHubHttpError(new Response(null, { status: 403 }), "Repository access refused");
    inspectPullRequestLabels.mockRejectedValueOnce(forbidden).mockRejectedValueOnce(denied);
    await expect(labelPr(target)).rejects.toBe(forbidden);
    expect(recordAuthenticationFailure).not.toHaveBeenCalled();
    await expect(labelPr(target)).rejects.toBe(denied);
    expect(recordAuthenticationFailure).toHaveBeenCalledExactlyOnceWith({ id: "conn-1" }, denied);
    expect(addPullRequestLabels).not.toHaveBeenCalled();

    const preview = await labelPr(target);
    if (preview.kind !== "preview") throw new Error("Expected a label preview.");
    addPullRequestLabels.mockRejectedValueOnce(denied);
    await expect(labelPr({ ...target, confirmation: preview.confirmation })).rejects.toBe(denied);
    expect(recordAuthenticationFailure).toHaveBeenCalledTimes(2);
  });

  test("assigns users only after confirming the independent assignee preview", async () => {
    const { labelPr, assignPr, addPullRequestAssignees, addPullRequestLabels } = promotionFixture();
    const target = { connectionId: "conn-1", pullRequestUrl: "https://github.com/acme/repo/pull/9" };
    const request = { ...target, assignees: ["alice", "Alice"] };
    await expect(assignPr({ ...target, assignees: ["not a user"] })).rejects.toThrow();
    const assignment = await assignPr(request);
    expect(assignment).toMatchObject({ kind: "preview", account: "operator", assignees: ["Alice"] });
    const labels = await labelPr({ ...target, labels: ["bug"] });
    if (assignment.kind !== "preview" || labels.kind !== "preview") throw new Error("Expected both previews.");
    await expect(assignPr({ ...request, confirmation: labels.confirmation })).rejects.toThrow("confirmation expired");
    expect(addPullRequestAssignees).not.toHaveBeenCalled();
    await expect(assignPr({ ...request, confirmation: assignment.confirmation })).resolves.toEqual({
      kind: "applied",
      assignees: ["Alice"],
    });
    expect(addPullRequestAssignees).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "conn-1" }),
      "test-token",
      "acme",
      "repo",
      9,
      { id: 183, entries: ["existing"] },
      ["Alice"],
      expect.any(Function),
    );
    expect(addPullRequestLabels).not.toHaveBeenCalled();
  });

  test("binds a workspace review request to the reviewer ID and the confirmed PR revisions", async () => {
    const {
      requestReview,
      inspectWorkspaceReviewRequest,
      requestWorkspacePullRequestReview,
      createPullRequestForWorkspace,
    } = promotionFixture();
    const input = { connectionId: "conn-1", pullRequestUrl: "https://github.com/acme/repo/pull/9", reviewer: "alice" };
    const preview = await requestReview(input);
    expect(preview).toMatchObject({ kind: "preview", reviewer: "Alice", account: "operator" });
    if (preview.kind !== "preview") throw new Error("Expected a reviewer preview.");
    expect(requestWorkspacePullRequestReview).not.toHaveBeenCalled();
    const confirmed = { ...input, confirmation: preview.confirmation };
    inspectWorkspaceReviewRequest.mockResolvedValueOnce({
      id: 183,
      revision: [["changed"], ["base"]],
      reviewer: { login: "Alice", id: 99 },
    });
    await expect(requestReview(confirmed)).rejects.toThrow("changed");
    expect(requestWorkspacePullRequestReview).not.toHaveBeenCalled();
    await expect(requestReview(confirmed)).resolves.toEqual({ kind: "applied", reviewer: "Alice" });
    expect(requestWorkspacePullRequestReview).toHaveBeenCalledOnce();
    await expect(requestReview(confirmed)).rejects.toThrow("confirmation expired");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
  });

  test("binds a workspace team request to the confirmed team identity", async () => {
    const { requestReview, inspectWorkspaceReviewRequest, requestWorkspacePullRequestReview } = promotionFixture();
    const input = {
      connectionId: "conn-1",
      pullRequestUrl: "https://github.com/acme/repo/pull/9",
      reviewer: "acme/platform",
    };
    const target = { id: 183, revision: [["head"], ["base"]], reviewer: { login: "Acme/platform", id: 42 } };
    inspectWorkspaceReviewRequest.mockResolvedValueOnce(target);
    const preview = await requestReview(input);
    expect(preview).toMatchObject({ kind: "preview", reviewer: "Acme/platform" });
    if (preview.kind !== "preview") throw new Error("Expected a reviewer preview.");
    const confirmed = { ...input, confirmation: preview.confirmation };
    inspectWorkspaceReviewRequest.mockResolvedValueOnce({ ...target, reviewer: { ...target.reviewer, id: 43 } });
    await expect(requestReview(confirmed)).rejects.toThrow("changed");
    expect(requestWorkspacePullRequestReview).not.toHaveBeenCalled();
    inspectWorkspaceReviewRequest.mockResolvedValueOnce({
      ...target,
      reviewer: { ...target.reviewer, login: "Acme/other" },
    });
    await expect(requestReview(confirmed)).rejects.toThrow("changed");
    expect(requestWorkspacePullRequestReview).not.toHaveBeenCalled();
    inspectWorkspaceReviewRequest.mockResolvedValueOnce(target);
    await expect(requestReview(confirmed)).resolves.toEqual({ kind: "applied", reviewer: "Acme/platform" });
  });

  async function promote(payload: Record<string, unknown>) {
    const { create, state } = promotionFixture();
    await create(payload);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return state.workspaces[0] as any;
  }

  test("the pre-PR baseline moves into the review for a PR from the same branch", async () => {
    const promoted = await promote({});
    expect(promoted.quickfix).toBeNull();
    expect(promoted.review).toMatchObject({
      prKey: expect.stringContaining("9"),
      sourceBaselineSha: SHA,
      pullRequest: { nodeId: "created-pr-node" },
    });
  });

  test.each([{ repositoryFilters: ["acme/other"] }, { ownerFilters: ["other"] }])(
    "refuses to create a PR outside the configured GitHub scope (%o)",
    async (filters) => {
      const { create, createPullRequestForWorkspace } = promotionFixture(false, undefined, filters);
      await expect(create()).rejects.toThrow("The repository is outside the configured GitHub scope");
      expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
    },
  );

  test.each(["conn-1", "conn-2"])(
    "rejects a concurrent PR creation for the same branches on %s",
    async (connectionId) => {
      const { create, createPullRequestForWorkspace, state } = promotionFixture();
      const complete = createPullRequestForWorkspace.getMockImplementation()!;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const submitting = new Promise<void>((resolve) => {
        started = resolve;
      });
      createPullRequestForWorkspace.mockImplementationOnce(async () => {
        started();
        await pending;
        return complete();
      });
      const first = create();
      const original = state.workspaces[0].review.connectionId;
      try {
        await submitting;
        state.workspaces[0].review.connectionId = connectionId;
        await expect(create()).rejects.toThrow("already being created");
        expect(createPullRequestForWorkspace).toHaveBeenCalledOnce();
      } finally {
        state.workspaces[0].review.connectionId = original;
        release();
        await first;
      }
    },
  );

  test("answers PR creation before the follow-up refreshes finish, and logs their failures", async () => {
    // A full sync can outlast the 30 s mobile-relay response limit; the PR
    // exists, so both refreshes run in the background.
    const { create, createPullRequestForWorkspace, refreshGit, refreshGitHub, log } = promotionFixture();
    let failGit!: (error: Error) => void;
    let failGitHub!: (error: Error) => void;
    refreshGit.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (failGit = reject)));
    refreshGitHub.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (failGitHub = reject)));
    await expect(create()).resolves.toMatchObject({ result: { pullRequestNumber: 9 } });
    expect(refreshGit).toHaveBeenCalledWith("ws-qf");
    expect(refreshGitHub).toHaveBeenCalledOnce();
    expect(createPullRequestForWorkspace).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();
    failGit(new Error("checkout busy"));
    failGitHub(new Error("sync down"));
    await vi.waitFor(() => {
      expect(log.warn).toHaveBeenCalledWith(
        "Git refresh failed after GitHub PR creation",
        expect.objectContaining({ workspaceId: "ws-qf", error: "checkout busy" }),
      );
      expect(log.warn).toHaveBeenCalledWith(
        "GitHub refresh failed after PR creation",
        expect.objectContaining({ workspaceId: "ws-qf", error: "sync down" }),
      );
    });
  });

  test("does not promote a workspace that changed while creating a PR without a journal", async () => {
    const { create, createPullRequestForWorkspace, snapshot, state } = promotionFixture();
    const complete = createPullRequestForWorkspace.getMockImplementation()!;
    createPullRequestForWorkspace.mockImplementationOnce(async () => {
      snapshot.branch = "other-branch";
      return complete();
    });
    await expect(create()).rejects.toThrow("The GitHub checkout or account changed");
    expect(createPullRequestForWorkspace).toHaveBeenCalledOnce();
    expect(state.workspaces[0].quickfix).toBeTruthy();
    expect(state.workspaces[0].review).toMatchObject({ prKey: "", pullRequest: null });
  });

  test("revalidates the checkout when queued PR tracking begins", async () => {
    const { create, createPullRequestForWorkspace, snapshot, state, upsertTrackedPullRequest } = promotionFixture();
    upsertTrackedPullRequest.mockImplementationOnce(async (_key, _patch, validate) => {
      snapshot.branch = "other-branch";
      validate?.();
    });
    await expect(create()).rejects.toThrow("The GitHub checkout or account changed");
    expect(createPullRequestForWorkspace).toHaveBeenCalledOnce();
    expect(state.workspaces[0].quickfix).toBeTruthy();
    expect(state.workspaces[0].review).toMatchObject({ prKey: "", pullRequest: null });
  });

  test("releases the PR creation lock when the provider rejects the request", async () => {
    const { create, createPullRequestForWorkspace } = promotionFixture();
    createPullRequestForWorkspace.mockRejectedValueOnce(new Error("GitHub refused the pull request"));
    await expect(create()).rejects.toThrow("refused");
    await expect(create()).resolves.toMatchObject({ result: { pullRequestNumber: 9 } });
    expect(createPullRequestForWorkspace).toHaveBeenCalledTimes(2);
  });

  test("returns the confirmed PR when the checkout refresh fails after creation", async () => {
    const { create, createPullRequestForWorkspace, refreshGit, seedPullRequestSummary, state } = promotionFixture();
    refreshGit.mockRejectedValueOnce(new Error("Checkout refresh failed"));

    await expect(create()).resolves.toMatchObject({
      result: { pullRequestNumber: 9, url: "https://github.com/acme/repo/pull/9" },
    });
    expect(createPullRequestForWorkspace).toHaveBeenCalledOnce();
    expect(seedPullRequestSummary).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ repository: expect.objectContaining({ id: "501" }) }),
    );
    expect(state.workspaces[0].quickfix).toBeNull();
  });

  test.each([
    "unconfirmed",
    "confirmed",
    "rejected",
    "wrong receipt repository",
    "wrong observed host",
    "interrupted before submission",
    "legacy unconfirmed",
    "changed node ID",
    "changed repository ID",
    "changed source repository ID",
    "rejected by another account",
    "rejected for another target repository",
    "rejected for another source repository",
  ])("recovers %s PR creation from the operation journal after restart", async (outcome) => {
    const legacyUnconfirmed = outcome === "legacy unconfirmed";
    const unconfirmed = outcome === "unconfirmed" || legacyUnconfirmed;
    const wrongAccount = outcome === "rejected by another account";
    const wrongRepository = outcome.startsWith("rejected for another");
    const invalidReceipt = [
      "wrong receipt repository",
      "wrong observed host",
      "changed node ID",
      "changed repository ID",
      "changed source repository ID",
    ].includes(outcome);
    const interruptedBeforeSubmission = outcome === "interrupted before submission";
    const rejected = outcome === "rejected" || wrongAccount || wrongRepository || interruptedBeforeSubmission;
    const dir = await mkdtemp(join(tmpdir(), "strideterm-pr-create-"));
    const makeRegistry = () =>
      createOperationRegistry({
        dir,
        log: { error: vi.fn(), warn: vi.fn() } as never,
        emitFinished: vi.fn(),
        onChange: vi.fn(),
      });
    try {
      const firstRegistry = makeRegistry();
      const first = promotionFixture(false, firstRegistry);
      if (outcome === "confirmed" || invalidReceipt) {
        first.upsertTrackedPullRequest.mockRejectedValueOnce(new Error("Local PR tracking could not be saved"));
      } else {
        first.createPullRequestForWorkspace.mockRejectedValueOnce(
          rejected
            ? new GitHubHttpError(new Response(null, { status: 422 }), "Validation rejected")
            : new Error("The write response was lost"),
        );
      }
      const submission = first.create({ description: "private description", isDraft: unconfirmed });
      if (unconfirmed) {
        await expect(submission).resolves.toMatchObject({
          result: { ok: false, url: "https://github.com/acme/repo/pulls", operationId: expect.any(String) },
        });
      } else {
        await expect(submission).rejects.toThrow();
      }
      expect(first.createPullRequestForWorkspace).toHaveBeenCalledOnce();
      const [operation] = firstRegistry.list("default");
      expect(JSON.stringify(operation)).not.toContain("private description");
      expect(operation.intent).toMatchObject({ accountId: "77", isDraft: unconfirmed, targetRepositoryId: "501" });
      expect(operation.artifacts.submissionStatus).toBe(unconfirmed ? "pending" : rejected ? "rejected" : "confirmed");
      if (outcome === "confirmed" || invalidReceipt) {
        expect(operation.artifacts.receipt).toMatchObject({ pullRequestNumber: 9 });
        expect(first.state.workspaces[0].quickfix).toBeTruthy();
      }

      if (outcome === "wrong receipt repository") {
        await writeFile(
          join(dir, `${operation.operationId}.json`),
          JSON.stringify({
            ...operation,
            artifacts: {
              ...operation.artifacts,
              receipt: { pullRequestNumber: 9, title: "T", url: "https://github.com/acme/other/pull/9" },
            },
          }),
        );
      }
      if (outcome === "rejected by another account") {
        await writeFile(
          join(dir, `${operation.operationId}.json`),
          JSON.stringify({ ...operation, intent: { ...operation.intent, accountId: "999" } }),
        );
      }
      if (wrongRepository) {
        const field = outcome.includes("target") ? "targetRepositoryId" : "sourceRepositoryId";
        await writeFile(
          join(dir, `${operation.operationId}.json`),
          JSON.stringify({ ...operation, intent: { ...operation.intent, [field]: "999" } }),
        );
      }
      if (interruptedBeforeSubmission) {
        await writeFile(
          join(dir, `${operation.operationId}.json`),
          JSON.stringify({ ...operation, status: "interrupted", artifacts: {} }),
        );
      }
      if (legacyUnconfirmed) {
        await writeFile(
          join(dir, `${operation.operationId}.json`),
          JSON.stringify({
            ...operation,
            status: "interrupted",
            intent: { ...operation.intent, submissionJournalVersion: undefined },
            artifacts: {},
          }),
        );
      }
      const restarted = makeRegistry();
      const reconcile = vi.fn();
      await restarted.load(reconcile);
      expect(reconcile).not.toHaveBeenCalled();
      const retry = promotionFixture(false, restarted);
      if (unconfirmed) {
        await expect(retry.create()).resolves.toMatchObject({
          result: {
            ok: false,
            summary: expect.stringContaining("Open PR #9 matches these branches"),
            operationId: operation.operationId,
          },
        });
        expect(retry.findOpenPullRequestForWorkspace).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ isDraft: true }),
        );
        expect(retry.createPullRequestForWorkspace).not.toHaveBeenCalled();
        expect(retry.state.workspaces[0].quickfix).toBeTruthy();
        await expect(restarted.discard(operation.operationId, "default")).resolves.toBe(true);
        await expect(retry.create()).resolves.toMatchObject({ result: { pullRequestNumber: 9 } });
        expect(retry.createPullRequestForWorkspace).toHaveBeenCalledOnce();
      } else if (invalidReceipt) {
        if (outcome !== "wrong receipt repository") {
          retry.findOpenPullRequestForWorkspace.mockResolvedValueOnce({
            pullRequestNumber: 9,
            nodeId: outcome === "changed node ID" ? "changed-node" : "created-pr-node",
            restId: 709,
            repositoryId: outcome === "changed repository ID" ? "502" : "501",
            sourceRepositoryId: outcome === "changed source repository ID" ? 78 : 77,
            url:
              outcome === "wrong observed host"
                ? "https://github.example.com/acme/repo/pull/9"
                : "https://github.com/acme/repo/pull/9",
            title: "T",
          });
        }
        await expect(retry.create()).resolves.toMatchObject({
          result: {
            ok: false,
            operationId: operation.operationId,
            summary: expect.not.stringContaining("Open PR #9 matches these branches"),
          },
        });
        expect(retry.createPullRequestForWorkspace).not.toHaveBeenCalled();
        expect(retry.state.workspaces[0].quickfix).toBeTruthy();
      } else if (outcome === "rejected by another account") {
        await expect(retry.create()).rejects.toThrow("A previous creation request used another checkout or account");
        expect(retry.createPullRequestForWorkspace).not.toHaveBeenCalled();
      } else if (wrongRepository) {
        await expect(retry.create()).rejects.toThrow(
          "A previous creation request used a different GitHub repository identity",
        );
        expect(retry.createPullRequestForWorkspace).not.toHaveBeenCalled();
      } else {
        await expect(retry.create()).resolves.toMatchObject({ result: { pullRequestNumber: 9 } });
        expect(retry.createPullRequestForWorkspace).toHaveBeenCalledTimes(rejected ? 1 : 0);
        expect(retry.state.workspaces[0].quickfix).toBeNull();
      }
      expect(restarted.list("default").map(({ operationId }) => operationId)).toEqual(
        invalidReceipt || wrongAccount || wrongRepository ? [operation.operationId] : [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validates the displayed repository and account before creating the PR", async () => {
    await expect(promote({ expectedGitHubRepositoryUrl: "https://github.com/ACME/REPO" })).resolves.toMatchObject({
      quickfix: null,
    });
    await expect(promote({ expectedGitHubRepositoryUrl: "https://github.com/acme/fork" })).rejects.toThrow(
      "The GitHub repository changed",
    );
    await expect(promote({ expectedGitHubRepositoryUrl: "https://github.example.com/acme/repo" })).rejects.toThrow(
      "The GitHub repository changed",
    );
    await expect(
      promote({ expectedGitHubRepositoryUrl: "https://github.com/acme/repo", connectionId: "another-account" }),
    ).rejects.toThrow("The GitHub connection changed");
  });

  test("rejects a stale source branch from the GitHub creation form before submitting", async () => {
    const { create, createPullRequestForWorkspace } = promotionFixture();
    await expect(
      create({
        expectedGitHubRepositoryUrl: "https://github.com/acme/repo",
        connectionId: "conn-1",
        sourceBranch: "stale-branch",
      }),
    ).rejects.toThrow("The GitHub checkout branch changed");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
  });

  test("it is dropped when the PR comes from another branch than the one the baseline was bound to", async () => {
    const promoted = await promote({ sourceBranch: "something-else" });
    expect(promoted.review.prKey).toBeTruthy();
    expect(promoted.review.sourceBaselineSha).toBeUndefined();
  });

  const forkSelection = {
    connectionId: "conn-1",
    expectedGitHubRepositoryUrl: "https://github.com/acme/repo",
    sourceBranch: "fix/login",
    githubForkTarget: { repository: "project/upstream", sourceRepository: "acme/repo", sourceBranch: "remote-login" },
  };

  test("loads the configured fork target's template and rejects changed checkout context", async () => {
    const { loadTemplate, getPullRequestTemplate, listPullRequestTemplates, snapshot } = promotionFixture(true);
    const { sourceBranch: _, ...request } = forkSelection;
    await expect(loadTemplate(request)).resolves.toEqual({
      template: { path: ".github/pull_request_template.md", body: "## Summary" },
    });
    expect(getPullRequestTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "conn-1" }),
      "test-token",
      "project",
      "upstream",
      undefined,
    );
    await expect(loadTemplate({ ...request, includeAlternatives: true })).resolves.toMatchObject({
      alternatives: { paths: [".github/PULL_REQUEST_TEMPLATE/bug.md"] },
    });
    listPullRequestTemplates.mockRejectedValueOnce(new Error("Template listing unavailable"));
    await expect(loadTemplate({ ...request, includeAlternatives: true })).resolves.toMatchObject({
      template: { path: ".github/pull_request_template.md", body: "## Summary" },
      alternatives: { paths: [], partial: true },
    });
    getPullRequestTemplate.mockRejectedValueOnce(new Error("Default template exceeds size limit"));
    await expect(loadTemplate({ ...request, includeAlternatives: true })).resolves.toMatchObject({
      template: null,
      alternatives: { paths: [".github/PULL_REQUEST_TEMPLATE/bug.md"] },
    });
    getPullRequestTemplate.mockImplementationOnce(async () => {
      snapshot.upstream = "origin/different-branch";
      return { path: ".github/pull_request_template.md", body: "## Summary" };
    });
    await expect(loadTemplate(request)).rejects.toThrow("tracking branch changed");
  });

  test("discards a loaded template when the alternatives request rejects the token", async () => {
    const { loadTemplate, listPullRequestTemplates, recordAuthenticationFailure } = promotionFixture(true);
    const { sourceBranch: _, ...request } = forkSelection;
    const unauthorized = new GitHubHttpError(new Response(null, { status: 401 }), "Unauthorized");
    listPullRequestTemplates.mockRejectedValueOnce(unauthorized);

    await expect(loadTemplate({ ...request, includeAlternatives: true })).rejects.toBe(unauthorized);
    expect(recordAuthenticationFailure).toHaveBeenCalledOnce();
  });

  test("lists the chosen upstream's branches and creates from the verified remote fork branch", async () => {
    const { create, createPullRequestForWorkspace, listBranches, listRemoteBranches, verifyPullRequestFork, state } =
      promotionFixture(true);
    await expect(listBranches(forkSelection)).resolves.toEqual({ branches: ["main", "release/main"] });
    expect(listRemoteBranches).toHaveBeenCalledWith(
      "conn-1",
      "project",
      "upstream",
      expect.objectContaining({ token: "test-token" }),
    );
    await expect(create(forkSelection)).resolves.toMatchObject({ result: { pullRequestNumber: 9 } });
    expect(verifyPullRequestFork).toHaveBeenCalledWith(
      expect.objectContaining({ id: "conn-1" }),
      "test-token",
      { owner: "acme", repo: "repo" },
      expect.objectContaining({ owner: "project", repo: "upstream" }),
    );
    expect(createPullRequestForWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "project",
        repo: "upstream",
        sourceRepository: { owner: "acme", repo: "repo", id: "77" },
        targetRepositoryId: "88",
        sourceBranch: "remote-login",
        targetBranch: "main",
      }),
    );
    expect(state.workspaces[0].review).toMatchObject({
      repository: { fullName: "project/upstream" },
      sourceRepository: { id: "77", fullName: "acme/repo", remoteUrl, sameAsTarget: false },
      pullRequest: { sourceRefName: "remote-login", targetRefName: "main" },
    });
  });

  test("does not submit a fork PR after a forged target or a tracking change during verification", async () => {
    const { create, createPullRequestForWorkspace, snapshot, verifyPullRequestFork, recordAuthenticationFailure } =
      promotionFixture(true);
    await expect(
      create({
        ...forkSelection,
        githubForkTarget: { ...forkSelection.githubForkTarget, repository: "project/unconfigured" },
      }),
    ).rejects.toThrow("different configured remote");
    expect(verifyPullRequestFork).not.toHaveBeenCalled();
    const unauthorized = new GitHubHttpError(new Response(null, { status: 401 }), "Unauthorized");
    verifyPullRequestFork.mockRejectedValueOnce(unauthorized);
    await expect(create(forkSelection)).rejects.toBe(unauthorized);
    expect(recordAuthenticationFailure).toHaveBeenCalledOnce();
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
    verifyPullRequestFork.mockRejectedValueOnce(new Error("Repositories are not in the same GitHub fork network."));
    await expect(create(forkSelection)).rejects.toThrow("not in the same GitHub fork network");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
    verifyPullRequestFork.mockImplementationOnce(async () => {
      snapshot.upstream = "origin/different-branch";
      return { id: "77", canPush: true, targetRepositoryId: "88" };
    });
    await expect(create(forkSelection)).rejects.toThrow("tracking branch changed");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();
  });
});

test("GitHub stack base preview rechecks the selected checkout and account", async () => {
  const account = {
    id: "gh",
    profileId: "work",
    tokenRef: "ref",
    hostUrl: "https://github.com",
    repositoryFilters: ["acme/other"],
  };
  let token = "mock-token";
  const workspace = { id: "ws-1", profileId: "work", cwd: "/root", connectionId: "gh" };
  const gitSnapshot = {
    available: true,
    upstream: "origin/topic",
    branch: "topic",
    remotes: { origin: "https://github.com/acme/repo.git" },
  };
  const previewPullRequestStackBase = vi.fn(async () => ({ status: "none" }));
  const handlers = createGitHubHandlers({
    getState: () => ({}),
    getGitHubConnections: () => [account],
    github: { previewPullRequestStackBase },
    git: { getSnapshot: () => gitSnapshot },
    resolveGitWorkspace: () => workspace,
    resolveGitRootPath: () => "/root/sub",
    assertWorkspaceInViewerProfile: vi.fn(),
    getViewerProfileId: () => "work",
    credentialStore: { getSecret: () => token },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const input = { workspaceId: "ws-1", rootPath: "/root/sub", targetBranch: "parent/topic" };
  await expect(handlers.previewGitHubStackBase(input, "remote:one")).rejects.toThrow("from the desktop");
  expect(previewPullRequestStackBase).not.toHaveBeenCalled();
  await expect(handlers.previewGitHubStackBase(input, "viewer")).rejects.toThrow("outside the configured GitHub scope");
  expect(previewPullRequestStackBase).not.toHaveBeenCalled();
  account.repositoryFilters = ["acme/repo"];
  await expect(handlers.previewGitHubStackBase(input, "viewer")).resolves.toEqual({ status: "none" });
  expect(previewPullRequestStackBase).toHaveBeenLastCalledWith(account, "mock-token", "acme", "repo", "parent/topic");

  previewPullRequestStackBase.mockImplementationOnce(async () => {
    token = "changed";
    return { status: "none" };
  });
  await expect(handlers.previewGitHubStackBase(input, "viewer")).rejects.toThrow("changed while checking");
});

test.each([true, false])(
  "recovers stack registration after reopening the state file (pending saved: %s)",
  async (pendingSaved) => {
    const account = {
      id: "gh",
      profileId: "work",
      tokenRef: "ref",
      hostUrl: "https://github.com",
      repositoryFilters: ["acme/repo"],
    };
    const workspace = { id: "ws-1", profileId: "work", cwd: "/root", connectionId: "gh" };
    const gitSnapshot = {
      available: true,
      upstream: "origin/topic",
      branch: "topic",
      remotes: { origin: "https://github.com/acme/repo.git" },
    };
    const base = {
      status: "create",
      parentNumber: 42,
      parentUrl: "https://github.com/acme/repo/pull/42",
      parentHeadSha: "a".repeat(40),
      trunk: "main",
    };
    const result = {
      pullRequestNumber: 43,
      url: "https://github.com/acme/repo/pull/43",
      title: "PR",
      nodeId: "pr-node",
      restId: 700,
      repositoryId: "501",
      sourceRepositoryId: 501,
    };
    let lookupPin: { expectedDiffNodeId?: string; expectedDiffRestId?: number } | undefined;
    let liveNodeId = result.nodeId;
    let liveRepositoryId = result.repositoryId;
    let liveRestId = result.restId;
    let liveNumber = result.pullRequestNumber;
    let token = "token";
    let rotateTokenOnLookup = false;
    let rotateTokenOnIdentity = false;
    let prLookups = 0;
    const prKey = "gh:acme/repo:43";
    const dataDir = await mkdtemp(join(tmpdir(), "strideterm-stack-registration-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const stateFile = join(dataDir, "review.json");
    let reviewStore = await createAzureReviewStore(stateFile);
    const makeOperations = () =>
      createOperationRegistry({
        dir: join(dataDir, "operations"),
        log: { error: vi.fn(), warn: vi.fn() } as never,
        emitFinished: vi.fn(),
        onChange: vi.fn(),
      });
    const createPullRequestForWorkspace = vi.fn(async () => result);
    const registerPullRequestInStack = vi
      .fn(async () => {
        expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toMatchObject({
          accountId: "16",
          pullRequestNodeId: result.nodeId,
          pullRequestRestId: result.restId,
          repositoryId: result.repositoryId,
          sourceRepositoryId: result.sourceRepositoryId,
          base,
        });
        return 9;
      })
      .mockRejectedValueOnce(new Error("network interrupted"));
    const previewPullRequestStackBase = vi.fn(async () => base);
    const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const makeHandlers = (azureReviewStore: typeof reviewStore, operations: ReturnType<typeof makeOperations>) =>
      createGitHubHandlers({
        operations,
        getState: () => ({ workspaces: [workspace] }),
        getPayload: () => ({}),
        getGitHubConnections: () => [account],
        github: {
          previewPullRequestStackBase,
          createPullRequestForWorkspace,
          verifyPullRequestRepository: async () => "501",
          findOpenPullRequestForWorkspace: async () => ({ ...result, nodeId: liveNodeId }),
          registerPullRequestInStack,
          _getAuthenticatedUserIdentity: async () => {
            if (rotateTokenOnIdentity) token = "replacement-token";
            return { id: "16" };
          },
          seedPullRequestSummary: vi.fn(),
          findPullRequestByReference: async (...args: Parameters<GitHubManager["findPullRequestByReference"]>) => {
            lookupPin = args[5];
            prLookups++;
            if (rotateTokenOnLookup) token = "replacement-token";
            return {
              summary: { repository: { id: liveRepositoryId }, sourceRepository: { id: result.sourceRepositoryId } },
              result: {
                prKey,
                repository: "Acme/Repo",
                number: liveNumber,
                webUrl: result.url,
                pullRequestNodeId: liveNodeId,
                pullRequestRestId: liveRestId,
              },
            };
          },
        },
        azureReviewStore,
        git: { getSnapshot: () => gitSnapshot },
        resolveGitWorkspace: () => workspace,
        resolveGitRootPath: () => "/root",
        assertWorkspaceInViewerProfile: vi.fn(),
        getViewerProfileId: () => "work",
        credentialStore: { getSecret: () => token },
        refreshGit: vi.fn(async () => {}),
        refreshGitHub: vi.fn(async () => {}),
        broadcastState: vi.fn(),
        log,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
    const handlers = makeHandlers(reviewStore, makeOperations());
    const input = { workspaceId: "ws-1", targetBranch: "parent", title: "PR" };
    const preview = await handlers.previewGitHubStackBase(
      { workspaceId: input.workspaceId, targetBranch: input.targetBranch },
      "viewer",
    );
    expect(preview).toMatchObject({ ...base, confirmation: expect.any(String) });
    await expect(
      handlers.githubCreatePullRequest({ ...input, stackBaseConfirmation: "0".repeat(64) }, "viewer"),
    ).rejects.toThrow("stack base changed");
    expect(createPullRequestForWorkspace).not.toHaveBeenCalled();

    const confirmation = "confirmation" in preview ? preview.confirmation : undefined;
    if (!pendingSaved) {
      vi.spyOn(reviewStore, "upsertTrackedPullRequest").mockRejectedValueOnce(new Error("Local write interrupted"));
    }
    await expect(
      handlers.githubCreatePullRequest({ ...input, stackBaseConfirmation: confirmation }, "viewer"),
    ).resolves.toMatchObject({
      result: { ...result, stackRegistration: { status: pendingSaved ? "pending" : "not-saved" } },
    });
    // PR creation still succeeds, but the registration failure reaches strideterm.log.
    expect(log.warn).toHaveBeenCalledWith(
      ...(pendingSaved
        ? ["GitHub stack registration failed after PR creation", { prKey, error: "network interrupted" }]
        : [
            "Could not save the pending GitHub stack registration after PR creation",
            { prKey, status: "not-saved", error: "Local write interrupted" },
          ]),
    );
    reviewStore = await createAzureReviewStore(stateFile);
    const operations = makeOperations();
    await operations.load(vi.fn());
    const restarted = makeHandlers(reviewStore, operations);
    account.repositoryFilters = ["acme/other"];
    const lookupCount = prLookups;
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("outside the configured GitHub scope");
    expect(prLookups).toBe(lookupCount);
    account.repositoryFilters = ["acme/repo"];
    liveNumber = 44;
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("pull request identity changed");
    expect(registerPullRequestInStack).toHaveBeenCalledTimes(pendingSaved ? 1 : 0);
    liveNumber = result.pullRequestNumber;
    liveRepositoryId = "502";
    await expect(
      restarted.lookupGitHubPullRequest({ connectionId: "gh", reference: result.url, includeStack: true }, "viewer"),
    ).resolves.not.toHaveProperty("stackRegistrationPending");
    liveRepositoryId = result.repositoryId;
    liveRestId = 701;
    await expect(
      restarted.lookupGitHubPullRequest({ connectionId: "gh", reference: result.url, includeStack: true }, "viewer"),
    ).resolves.not.toHaveProperty("stackRegistrationPending");
    if (pendingSaved) {
      await expect(
        restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
      ).rejects.toThrow("pending GitHub stack registration no longer matches this pull request");
      expect(registerPullRequestInStack).toHaveBeenCalledTimes(1);
    }
    liveRestId = result.restId;
    if (!pendingSaved) {
      expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toBeUndefined();
      await expect(
        restarted.lookupGitHubPullRequest({ connectionId: "gh", reference: result.url, includeStack: true }, "viewer"),
      ).resolves.toMatchObject({ stackRegistrationPending: true });
      await expect(
        restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
      ).rejects.toThrow("network interrupted");
    }
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toMatchObject({
      accountId: "16",
      base,
    });
    rotateTokenOnLookup = true;
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("The GitHub connection changed while loading the pending stack registration");
    expect(registerPullRequestInStack).toHaveBeenCalledTimes(1);
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toMatchObject({ accountId: "16" });
    rotateTokenOnLookup = false;
    token = "token";
    rotateTokenOnIdentity = true;
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("The GitHub connection changed during stack registration");
    expect(registerPullRequestInStack).toHaveBeenCalledTimes(1);
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toMatchObject({ accountId: "16" });
    rotateTokenOnIdentity = false;
    token = "token";
    liveNodeId = "replacement";
    await expect(
      restarted.retryGitHubStackRegistration(
        { connectionId: "gh", reference: result.url, expectedNodeId: result.nodeId, expectedRestId: result.restId },
        "viewer",
      ),
    ).rejects.toThrow("pull request identity changed");
    expect(lookupPin).toEqual({ expectedDiffNodeId: result.nodeId, expectedDiffRestId: result.restId });
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("pending GitHub stack registration no longer matches this pull request");
    expect(registerPullRequestInStack).toHaveBeenCalledTimes(1);
    liveNodeId = result.nodeId;
    const replacementRegistration = {
      profileId: "work",
      origin: account.hostUrl,
      accountId: "16",
      pullRequestNodeId: result.nodeId,
      pullRequestRestId: result.restId,
      repositoryId: result.repositoryId,
      sourceRepositoryId: result.sourceRepositoryId,
      targetBranch: input.targetBranch,
      sourceBranch: "replacement-branch",
      base,
    };
    registerPullRequestInStack.mockImplementationOnce(async () => {
      await reviewStore.upsertTrackedPullRequest(prKey, { githubPendingStackRegistration: replacementRegistration });
      return 9;
    });
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("The GitHub connection changed during stack registration");
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toEqual(replacementRegistration);
    if (!pendingSaved) {
      const registrationCalls = registerPullRequestInStack.mock.calls.length;
      await expect(restarted.githubCreatePullRequest(input, "viewer")).resolves.toMatchObject({
        result: { ...result, stackRegistration: { status: "not-saved" } },
      });
      expect(registerPullRequestInStack).toHaveBeenCalledTimes(registrationCalls);
      expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toEqual(replacementRegistration);
    }
    expect(
      (await createAzureReviewStore(stateFile)).getTrackedPullRequest(prKey)?.githubPendingStackRegistration,
    ).toEqual(replacementRegistration);
    registerPullRequestInStack.mockResolvedValueOnce(0);
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).rejects.toThrow("GitHub did not confirm the expected stack");
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toEqual(replacementRegistration);
    await expect(
      restarted.retryGitHubStackRegistration({ connectionId: "gh", reference: result.url }, "viewer"),
    ).resolves.toEqual({ status: "registered", stackNumber: 9 });
    expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toBeNull();
    const persisted = await createAzureReviewStore(stateFile);
    expect(persisted.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toBeNull();
    await expect(
      restarted.lookupGitHubPullRequest({ connectionId: "gh", reference: result.url, includeStack: true }, "viewer"),
    ).resolves.not.toHaveProperty("stackRegistrationPending");
    expect(createPullRequestForWorkspace).toHaveBeenCalledTimes(1);
  },
);

describe("GitHub repository resolution from the selected root", () => {
  function setup({
    remotes = { origin: "git@ghe.example:team/main.repo.git", upstream: "https://ghe.example/team/other.repo.git" },
    upstream = "upstream/feature",
    profileId = "work",
  } = {}) {
    const listRemoteBranches = vi.fn(async () => ["main"]);
    const getToken = vi.fn(() => "token");
    const assertWorkspaceInViewerProfile = vi.fn();
    const getSnapshot = vi.fn(() => ({ available: true, upstream, remotes }));
    const workspace = { id: "ws-1", profileId: "work", cwd: "/root", connectionId: "ghe" };
    const handlers = createGitHubHandlers({
      getState: () => ({}),
      getViewerProfileId: () => "work",
      credentialStore: { getSecret: getToken },
      getGitHubConnections: () => [{ id: "ghe", profileId, hostUrl: "https://ghe.example" }],
      github: { listRemoteBranches },
      git: { getSnapshot },
      resolveGitWorkspace: () => workspace,
      resolveGitRootPath: () => "/root/sub",
      assertWorkspaceInViewerProfile,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, getSnapshot, listRemoteBranches, assertWorkspaceInViewerProfile, getToken };
  }

  test.each([
    ["upstream/feature", "other.repo"],
    ["origin/feature", "main.repo"],
  ])("prefers %s for the selected root and preserves dots in the repository name", async (upstream, repo) => {
    const { handlers, getSnapshot, listRemoteBranches, assertWorkspaceInViewerProfile } = setup({ upstream });
    await expect(
      handlers.githubListRemoteBranches({ workspaceId: "ws-1", rootPath: "/root/sub" }, "viewer"),
    ).resolves.toEqual({ branches: ["main"] });
    expect(getSnapshot).toHaveBeenCalledWith("ws-1", "/root/sub");
    expect(listRemoteBranches).toHaveBeenCalledWith("ghe", "team", repo, expect.objectContaining({ token: "token" }));
    expect(assertWorkspaceInViewerProfile).toHaveBeenCalledWith("ws-1", "viewer");
  });

  test("discards target branches if the token changes during the read", async () => {
    const { handlers, getToken, listRemoteBranches } = setup();
    listRemoteBranches.mockImplementationOnce(async () => {
      getToken.mockReturnValue("new-token");
      return ["main"];
    });
    await expect(handlers.githubListRemoteBranches({ workspaceId: "ws-1" }, "viewer")).rejects.toThrow(
      "The GitHub connection changed while loading the target branches",
    );
  });

  test("discards target branches if the tracked repository changes during the read", async () => {
    const { handlers, getSnapshot, listRemoteBranches } = setup();
    listRemoteBranches.mockImplementationOnce(async () => {
      getSnapshot.mockReturnValue({
        available: true,
        upstream: "origin/feature",
        remotes: { origin: "git@ghe.example:team/main.repo.git", upstream: "https://ghe.example/team/other.repo.git" },
      });
      return ["main"];
    });
    await expect(handlers.githubListRemoteBranches({ workspaceId: "ws-1" }, "viewer")).rejects.toThrow(
      "The GitHub repository changed while loading the target branches",
    );
  });

  test("does not guess between different untracked repositories", async () => {
    const { handlers, listRemoteBranches } = setup({ upstream: "" });
    await expect(handlers.githubListRemoteBranches({ workspaceId: "ws-1" })).rejects.toThrow("Multiple GitHub");
    expect(listRemoteBranches).not.toHaveBeenCalled();
  });

  test("does not use a connection in another profile", async () => {
    const { handlers, listRemoteBranches } = setup({ profileId: "personal" });
    await expect(handlers.githubListRemoteBranches({ workspaceId: "ws-1" })).rejects.toThrow("another profile");
    expect(listRemoteBranches).not.toHaveBeenCalled();
  });
});

test("GitHub issue search validates the workspace repository before and after the provider request", async () => {
  const repository = { fullName: "acme/widgets", remoteUrl: "https://github.com/acme/widgets.git" };
  const review = { provider: "github", connectionId: "other", repository };
  const searchIssues = vi.fn(async () => ({ issues: [], exact: false, partial: false }));
  const handlers = createGitHubHandlers({
    github: { searchIssues },
    getState: () => ({ workspaces: [{ id: "ws", profileId: "p1", review }] }),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [{ id: "gh", profileId: "p1", hostUrl: "https://github.com", tokenRef: "ref" }],
    credentialStore: { getSecret: () => "mock-token" },
    assertWorkspaceInViewerProfile: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", workspaceId: "ws", query: "login" };

  await expect(handlers.searchGitHubIssues(request)).rejects.toThrow("not linked");
  review.connectionId = "gh";
  repository.remoteUrl = "https://other.example/acme/widgets.git";
  await expect(handlers.searchGitHubIssues(request)).rejects.toThrow("could not be verified");
  expect(searchIssues).not.toHaveBeenCalled();

  repository.remoteUrl = "https://github.com/acme/widgets.git";
  await expect(handlers.searchGitHubIssues(request)).resolves.toMatchObject({ issues: [] });
  expect(searchIssues).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "gh" }),
    "mock-token",
    expect.objectContaining({ repositoryScope: "acme/widgets" }),
  );

  searchIssues.mockImplementationOnce(async () => {
    repository.remoteUrl = "https://github.com/acme/renamed.git";
    return { issues: [], exact: false, partial: false };
  });
  await expect(handlers.searchGitHubIssues(request)).rejects.toThrow("repository changed");
});

test.each(["repositoryFilters", "ownerFilters"] as const)(
  "GitHub issue search discards results when the connection's %s change during the request",
  async (field) => {
    const account = {
      id: "gh",
      profileId: "p1",
      hostUrl: "https://github.com",
      tokenRef: "ref",
      repositoryFilters: ["acme/widgets"],
      ownerFilters: ["acme"],
    };
    const searchIssues = vi.fn(async () => {
      account[field].pop();
      return { issues: [], exact: false, partial: false };
    });
    const handlers = createGitHubHandlers({
      github: { searchIssues },
      getState: () => ({}),
      getViewerProfileId: () => "p1",
      getGitHubConnections: () => [account],
      credentialStore: { getSecret: () => "mock-token" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(handlers.searchGitHubIssues({ connectionId: "gh", query: "login" })).rejects.toThrow(
      "connection changed while searching",
    );
    expect(searchIssues).toHaveBeenCalledOnce();
  },
);

test("GitHub issue search accepts only repositories configured for the selected connection", async () => {
  const searchIssues = vi.fn(async () => ({ issues: [], exact: true, partial: false }));
  const handlers = createGitHubHandlers({
    github: { searchIssues },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [{ id: "gh", profileId: "p1", tokenRef: "ref", repositoryFilters: ["Acme/Widgets"] }],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", query: "#42" };
  await expect(handlers.searchGitHubIssues({ ...request, repository: "acme/other" })).rejects.toThrow("outside");
  await expect(
    handlers.searchGitHubIssues({ ...request, repository: "acme/widgets", workspaceId: "ws" }),
  ).rejects.toThrow("Choose either");
  expect(searchIssues).not.toHaveBeenCalled();
  await handlers.searchGitHubIssues({ ...request, repository: "acme/widgets" });
  expect(searchIssues).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "gh" }),
    "mock-token",
    expect.objectContaining({ query: "#42", repositoryScope: "acme/widgets" }),
  );
});

describe("GitHub issue filter options", () => {
  function setup(connection: Record<string, unknown> = {}) {
    const listIssueFilterOptions = vi.fn(async () => ({ labels: ["bug"], milestones: [], users: ["alice"] }));
    const handlers = createGitHubHandlers({
      github: { listIssueFilterOptions },
      getState: () => ({}),
      getViewerProfileId: () => "p1",
      getGitHubConnections: () => [
        { id: "gh", profileId: "p1", tokenRef: "ref", ...connection },
        { id: "other", profileId: "p2", tokenRef: "ref" },
      ],
      credentialStore: { getSecret: () => "mock-token" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, listIssueFilterOptions };
  }

  test("refuses a connection of another profile and a repository outside the configured scope", async () => {
    const { handlers, listIssueFilterOptions } = setup({ repositoryFilters: ["Acme/Widgets"] });
    await expect(handlers.githubIssueFilterOptions({ connectionId: "other" })).rejects.toThrow("another profile");
    await expect(handlers.githubIssueFilterOptions({ connectionId: "gh", repository: "acme/other" })).rejects.toThrow(
      "outside",
    );
    expect(listIssueFilterOptions).not.toHaveBeenCalled();
    await expect(
      handlers.githubIssueFilterOptions({ connectionId: "gh", repository: "acme/widgets" }),
    ).resolves.toMatchObject({ labels: ["bug"] });
    expect(listIssueFilterOptions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "gh" }),
      "mock-token",
      ["acme/widgets"],
    );
  });

  test("falls back to at most five configured repositories and answers empty lists without any", async () => {
    const filters = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
    const { handlers, listIssueFilterOptions } = setup({ repositoryFilters: filters });
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    expect(listIssueFilterOptions).toHaveBeenCalledWith(expect.anything(), "mock-token", filters.slice(0, 5));

    const none = setup({ ownerFilters: ["acme"] });
    await expect(none.handlers.githubIssueFilterOptions({ connectionId: "gh" })).resolves.toEqual({
      labels: [],
      milestones: [],
      users: [],
    });
    expect(none.listIssueFilterOptions).not.toHaveBeenCalled();
  });

  test("passes the partial flag of the manager through", async () => {
    const { handlers, listIssueFilterOptions } = setup({ repositoryFilters: ["a/1"] });
    listIssueFilterOptions.mockResolvedValueOnce({ labels: [], milestones: [], users: [], partial: true } as never);
    await expect(handlers.githubIssueFilterOptions({ connectionId: "gh" })).resolves.toMatchObject({ partial: true });
  });
});

test("GitHub PR following verifies the reference and rejects remote or foreign callers", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", hostUrl: "https://github.com" };
  let profile = "p2";
  let token = "mock-token";
  const unfollowPullRequestByReference = vi.fn(async (_account, _reference, _nodeId, assertCurrent: () => void) =>
    assertCurrent(),
  );
  const result = { prKey: "gh:acme/widgets:42", repository: "acme/widgets", number: 42, pullRequestRestId: 700 };
  const findPullRequestByReference = vi.fn(async () => ({ result }));
  const setPullRequestFollow = vi.fn(async (_account, _target, _follow, assertCurrent: () => void) => assertCurrent());
  const handlers = createGitHubHandlers({
    github: {
      findPullRequestByReference,
      setPullRequestFollow,
      unfollowPullRequestByReference,
      isPullRequestFollowed: () => true,
    },
    getState: () => ({}),
    getViewerProfileId: () => profile,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => token },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", reference: "acme/widgets#42", follow: true };
  await expect(handlers.setGitHubPullRequestFollow(request, "remote:one")).rejects.toThrow("from the desktop");
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow("another profile");
  expect(findPullRequestByReference).not.toHaveBeenCalled();
  profile = "p1";
  await expect(
    handlers.setGitHubPullRequestFollow({ ...request, expectedNodeId: "different-node" }, "desktop"),
  ).rejects.toThrow("pull request identity changed");
  await expect(handlers.setGitHubPullRequestFollow({ ...request, expectedRestId: 701 }, "desktop")).rejects.toThrow(
    "pull request identity changed",
  );
  findPullRequestByReference.mockResolvedValueOnce({ result: { ...result, repository: "acme/other" } });
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow(
    "pull request identity changed",
  );
  findPullRequestByReference.mockResolvedValueOnce({ result: { ...result, number: 43 } });
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow(
    "pull request identity changed",
  );
  expect(setPullRequestFollow).not.toHaveBeenCalled();
  expect(findPullRequestByReference).toHaveBeenCalledWith(account, "mock-token", request.reference, "", [], {
    expectedDiffNodeId: "different-node",
    expectedDiffRestId: undefined,
  });
  findPullRequestByReference.mockClear();
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).resolves.toEqual({ followed: true });
  expect(findPullRequestByReference).toHaveBeenCalledExactlyOnceWith(account, "mock-token", request.reference, "", [], {
    expectedDiffNodeId: undefined,
    expectedDiffRestId: undefined,
  });
  expect(setPullRequestFollow).toHaveBeenCalledExactlyOnceWith(account, result, true, expect.any(Function), {});
  findPullRequestByReference.mockImplementationOnce(async () => {
    profile = "p2";
    return { result };
  });
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow("The profile changed");
  expect(setPullRequestFollow).toHaveBeenCalledOnce();
  profile = "p1";

  setPullRequestFollow.mockImplementationOnce(async (_account, _target, _follow, assertCurrent) => {
    token = "replacement";
    assertCurrent();
  });
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow("GitHub connection changed");

  token = "mock-token";
  setPullRequestFollow.mockImplementationOnce(async (_account, _target, _follow, assertCurrent) => {
    profile = "p2";
    assertCurrent();
  });
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop")).rejects.toThrow("The profile changed");
  profile = "p1";

  token = "";
  const unfollow = { ...request, follow: false };
  await expect(handlers.setGitHubPullRequestFollow(unfollow, "remote:one")).rejects.toThrow("from the desktop");
  profile = "p2";
  await expect(handlers.setGitHubPullRequestFollow(unfollow, "desktop")).rejects.toThrow("another profile");
  expect(unfollowPullRequestByReference).not.toHaveBeenCalled();
  profile = "p1";
  await expect(handlers.setGitHubPullRequestFollow(unfollow, "desktop")).resolves.toEqual({ followed: false });
  expect(unfollowPullRequestByReference).toHaveBeenCalledExactlyOnceWith(
    account,
    request.reference,
    undefined,
    expect.any(Function),
    undefined,
  );
  unfollowPullRequestByReference.mockImplementationOnce(async (_account, _reference, _nodeId, assertCurrent) => {
    account.hostUrl = "https://ghe.example";
    assertCurrent();
  });
  await expect(handlers.setGitHubPullRequestFollow(unfollow, "desktop")).rejects.toThrow("GitHub connection changed");
  expect(findPullRequestByReference).toHaveBeenCalledTimes(4);
});

test("does not remove a GitHub Project attachment after the caller switches profiles", async () => {
  let profile = "p1";
  const project = { projectId: "PVT_123", viewId: "PVTV_123" };
  const connection = { id: "gh", profileId: "p1", tokenRef: "ref", projects: [project] };
  const state = { settings: { integrations: { github: { connections: [connection] } } } };
  const updateProjectAttachments = vi.fn();
  const handlers = createGitHubHandlers({
    github: { updateProjectAttachments },
    getState: () => state,
    getViewerProfileId: () => profile,
    getGitHubConnections: () => [connection],
    credentialStore: { getSecret: () => "token" },
    store: {
      mutate: async (change: (draft: typeof state) => void) => {
        profile = "p2";
        change(state);
      },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  await expect(
    handlers.manageGitHubProject(
      {
        action: "remove",
        connectionId: "gh",
        projectId: project.projectId,
        viewId: project.viewId,
      },
      "desktop",
    ),
  ).rejects.toThrow("GitHub connection changed while saving the project");
  expect(connection.projects).toEqual([project]);
  expect(updateProjectAttachments).not.toHaveBeenCalled();
});

test("GitHub PR lookup does not seed a summary after connection scope changes", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    repositoryFilters: ["acme/widgets"],
  };
  const lookup = { result: { prKey: "gh:42" }, summary: { id: 42 } };
  const findPullRequestByReference = vi.fn(async () => lookup);
  const seedPullRequestSummary = vi.fn();
  const handlers = createGitHubHandlers({
    github: { findPullRequestByReference, seedPullRequestSummary },
    getState: () => ({ workspaces: [] }),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", reference: "#42" };
  await expect(handlers.lookupGitHubPullRequest(request)).resolves.toEqual(lookup.result);
  expect(seedPullRequestSummary).toHaveBeenCalledExactlyOnceWith("gh:42", lookup.summary);
  seedPullRequestSummary.mockClear();
  const authorLookup = {
    result: { ...lookup.result, state: "open" },
    summary: { ...lookup.summary, role: "author", existingWorkspaceId: "working-checkout" },
  };
  findPullRequestByReference.mockResolvedValueOnce(authorLookup);
  await expect(handlers.lookupGitHubPullRequest(request, "local")).resolves.toEqual({
    ...authorLookup.result,
    canWorkHere: true,
  });
  findPullRequestByReference.mockResolvedValueOnce(authorLookup);
  await expect(handlers.lookupGitHubPullRequest(request, "remote:one")).resolves.toEqual(authorLookup.result);
  seedPullRequestSummary.mockClear();
  const timelineRequest = { ...request, activityPage: 3, expectedHeadSha: "head", expectedBaseSha: "base" };
  await expect(handlers.lookupGitHubPullRequest(timelineRequest)).resolves.toEqual(lookup.result);
  expect(findPullRequestByReference).toHaveBeenLastCalledWith(
    account,
    "mock-token",
    "#42",
    "",
    [],
    expect.objectContaining({ activityPage: 3, expectedHeadSha: "head", expectedBaseSha: "base" }),
  );
  expect(seedPullRequestSummary).not.toHaveBeenCalled();

  const discussion = {
    ...request,
    expectedHeadSha: "head",
    expectedBaseSha: "base",
    expectedActivityNodeId: "pr-node",
    expectedActivityRestId: 700,
    reviewThread: { threadId: "thread-node", rootId: 44 },
  };
  await expect(handlers.lookupGitHubPullRequest(discussion)).resolves.toEqual(lookup.result);
  expect(findPullRequestByReference).toHaveBeenLastCalledWith(
    account,
    "mock-token",
    "#42",
    "",
    [],
    expect.objectContaining({
      expectedActivityNodeId: "pr-node",
      expectedActivityRestId: 700,
      reviewThread: discussion.reviewThread,
    }),
  );
  expect(seedPullRequestSummary).not.toHaveBeenCalled();

  const mergeRequestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
  await expect(handlers.lookupGitHubPullRequest({ ...request, mergeRequestId })).resolves.toEqual(lookup.result);
  expect(findPullRequestByReference).toHaveBeenLastCalledWith(
    account,
    "mock-token",
    "#42",
    "",
    [],
    expect.objectContaining({ mergeRequestId }),
  );
  const controller = new AbortController();
  findPullRequestByReference.mockImplementationOnce(async () => {
    controller.abort();
    return lookup;
  });
  await expect(handlers.lookupGitHubPullRequest(request, "remote:one", controller.signal)).rejects.toBe(
    controller.signal.reason,
  );
  expect(findPullRequestByReference).toHaveBeenLastCalledWith(
    account,
    "mock-token",
    "#42",
    "",
    [],
    expect.objectContaining({ signal: controller.signal }),
  );
  expect(seedPullRequestSummary).not.toHaveBeenCalled();
  expect(seedPullRequestSummary).not.toHaveBeenCalled();

  findPullRequestByReference.mockImplementationOnce(async () => {
    account.repositoryFilters[0] = "acme/other";
    return lookup;
  });
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toThrow("connection changed");
  expect(seedPullRequestSummary).not.toHaveBeenCalled();
});

test("validates GitHub rerun confirmations and keeps them in the caller's profile", async () => {
  const prKey = "gh:acme/widgets:42";
  const rerunCheck = vi.fn();
  const broadcastState = vi.fn();
  const payload = { github: { pullRequests: { [prKey]: { profileId: "owner-profile" } } } };
  const handlers = createGitHubHandlers({
    github: { rerunCheck },
    getState: () => ({ workspaces: [] }),
    getPayload: () => payload,
    getViewerProfileId: (windowId: string) => windowId,
    broadcastState,
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const confirmation = {
    id: "check:8",
    kind: "check",
    checkSuiteId: 98,
    expectedConnectionId: "gh",
    expectedConnectionRevision: 7,
  };
  await expect(handlers.rerunGitHubCheck(prKey, confirmation, "other-profile")).rejects.toThrow(
    "Cross-profile refused",
  );
  await expect(
    handlers.rerunGitHubCheck(prKey, { ...confirmation, expectedConnectionRevision: "7" }, "owner-profile"),
  ).rejects.toThrow("expectedConnectionRevision");
  expect(rerunCheck).not.toHaveBeenCalled();
  expect(broadcastState).not.toHaveBeenCalled();

  await expect(handlers.rerunGitHubCheck(prKey, confirmation, "owner-profile")).resolves.toEqual(payload);
  expect(rerunCheck).toHaveBeenCalledExactlyOnceWith(prKey, confirmation, "owner-profile");
  expect(broadcastState).toHaveBeenCalledOnce();
});

test("rejects a late GitHub lookup response after the same account has been invalidated", async () => {
  const account = { id: "gh", profileId: "p1", hostUrl: "https://github.com", tokenRef: "ref" };
  let revision = 0;
  const seedPullRequestSummary = vi.fn();
  const recordAuthenticationFailure = vi.fn();
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const findPullRequestByReference = vi
    .fn()
    .mockImplementationOnce(async () => {
      revision++;
      return { result: { prKey: "gh:acme/widgets:42" }, summary: {} };
    })
    .mockImplementationOnce(async () => {
      revision++;
      throw denied;
    });
  const handlers = createGitHubHandlers({
    github: {
      findPullRequestByReference,
      seedPullRequestSummary,
      recordAuthenticationFailure,
      getConnectionScopeRevision: () => revision,
    },
    getState: () => ({ workspaces: [] }),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "same-token" },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const request = { connectionId: "gh", reference: "acme/widgets#42" };
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toThrow("connection changed");
  expect(seedPullRequestSummary).not.toHaveBeenCalled();
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toBe(denied);
  expect(recordAuthenticationFailure).not.toHaveBeenCalled();
});

test("GitHub PR lookup records only a current token's authentication failure", async () => {
  const account = { id: "gh", profileId: "p1", hostUrl: "https://github.com", tokenRef: "ref" };
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const forbidden = new GitHubHttpError(new Response(null, { status: 403 }), "Repository access refused");
  const findPullRequestByReference = vi.fn();
  const recordAuthenticationFailure = vi.fn();
  const seedPullRequestSummary = vi.fn();
  let token = "first";
  const handlers = createGitHubHandlers({
    github: { findPullRequestByReference, recordAuthenticationFailure, seedPullRequestSummary },
    getState: () => ({ workspaces: [] }),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => token },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const request = { connectionId: "gh", reference: "#42" };
  findPullRequestByReference.mockRejectedValueOnce(forbidden);
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toBe(forbidden);
  expect(recordAuthenticationFailure).not.toHaveBeenCalled();

  findPullRequestByReference.mockImplementationOnce(async () => {
    token = "rotated";
    throw denied;
  });
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toBe(denied);
  expect(recordAuthenticationFailure).not.toHaveBeenCalled();

  findPullRequestByReference.mockRejectedValueOnce(denied);
  await expect(handlers.lookupGitHubPullRequest(request)).rejects.toBe(denied);
  expect(recordAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(account, denied);
  expect(seedPullRequestSummary).not.toHaveBeenCalled();
});

test("read-only GitHub Actions, Projects and Issues report an authentication failure", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    projects: [{ projectId: "project", accountId: "account", url: "https://github.com/orgs/acme/projects/1" }],
  };
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const read = vi.fn().mockRejectedValue(denied);
  const recordAuthenticationFailure = vi.fn();
  const handlers = createGitHubHandlers({
    github: {
      getActionsCatalog: read,
      getActionsJobLog: read,
      getProjectBoard: read,
      searchIssues: read,
      recordAuthenticationFailure,
    },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "test-token" },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const scope = { connectionId: "gh", repository: "acme/widgets" };
  await expect(handlers.getGitHubActionsCatalog({ ...scope, kind: "runs" })).rejects.toBe(denied);
  await expect(
    handlers.getGitHubActionsJobLog({
      ...scope,
      runId: 50,
      attempt: 2,
      headSha: "a".repeat(40),
      jobId: 56,
    }),
  ).rejects.toBe(denied);
  await expect(handlers.getGitHubProjectBoard({ connectionId: "gh", projectId: "project" })).rejects.toBe(denied);
  await expect(handlers.searchGitHubIssues({ connectionId: "gh", query: "widget" })).rejects.toBe(denied);
  expect(recordAuthenticationFailure.mock.calls).toEqual(Array.from({ length: 4 }, () => [account, denied]));
});

test("an issue search stays within the account's repositories unless it asks for all of GitHub", async () => {
  const account: Record<string, unknown> = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
  };
  const owners = [{ login: "jstr", organization: false }];
  const listAccountRepositoryOwners = vi.fn(async () => owners);
  const searchIssues = vi.fn(
    async (_connection: unknown, _token: string, _request: Record<string, unknown>) =>
      ({ issues: [], exact: false, partial: false }) as const,
  );
  const handlers = createGitHubHandlers({
    github: { listAccountRepositoryOwners, searchIssues },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "test-token" },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  // An older client sends no new field and still gets the narrow search.
  await handlers.searchGitHubIssues({ connectionId: "gh", query: "widget" });
  const readOwners = searchIssues.mock.calls[0]![2].readAccountOwners as () => Promise<unknown>;
  expect(listAccountRepositoryOwners).not.toHaveBeenCalled();
  await expect(readOwners()).resolves.toBe(owners);
  expect(listAccountRepositoryOwners).toHaveBeenCalledWith(account, "test-token");
  // Agent tools ask for all of GitHub.
  await handlers.searchGitHubIssues({ connectionId: "gh", query: "widget", anywhereOnGitHub: true });
  expect(searchIssues.mock.calls[1]![2]).not.toHaveProperty("readAccountOwners");
  expect(searchIssues.mock.calls[1]![2]).not.toHaveProperty("anywhereOnGitHub");
});

test("GitHub Actions catalog checks repository scope and rejects stale connection results", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    tokenRef: "ref",
    hostUrl: "https://github.com",
    repositoryFilters: ["Acme/Widgets"],
    ownerFilters: ["Acme"],
  };
  let profile = "p2";
  const getActionsCatalog = vi.fn(async () => {
    account.ownerFilters = ["other"];
    return { kind: "runs", items: [], partial: false };
  });
  const handlers = createGitHubHandlers({
    github: { getActionsCatalog },
    getState: () => ({}),
    getViewerProfileId: () => profile,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", repository: "acme/widgets", kind: "runs" } as const;
  await expect(handlers.getGitHubActionsCatalog(request)).rejects.toThrow("another profile");
  profile = "p1";
  await expect(handlers.getGitHubActionsCatalog({ ...request, repository: "acme/other" })).rejects.toThrow("outside");
  expect(getActionsCatalog).not.toHaveBeenCalled();
  await expect(handlers.getGitHubActionsCatalog(request)).rejects.toThrow("connection changed");
  expect(getActionsCatalog).toHaveBeenCalledTimes(1);
});

test("manual GitHub PR search rejects foreign profiles, qualifiers and stale connections", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", hostUrl: "https://github.com" };
  let profile = "p2";
  const searchPullRequestsByTitle = vi.fn(async () => {
    account.hostUrl = "https://ghe.example";
    return { items: [], partial: false };
  });
  const handlers = createGitHubHandlers({
    github: { searchPullRequestsByTitle },
    getState: () => ({}),
    getViewerProfileId: () => profile,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  await expect(handlers.searchGitHubPullRequests({ connectionId: "gh", query: "Fix rendering" })).rejects.toThrow(
    "another profile",
  );
  profile = "p1";
  await expect(
    handlers.searchGitHubPullRequests({ connectionId: "gh", query: "repo:other/private" }),
  ).rejects.toThrow();
  await expect(
    handlers.searchGitHubPullRequests({ connectionId: "gh", query: "", head: "feature repo:other/private" }),
  ).rejects.toThrow();
  await expect(
    handlers.searchGitHubPullRequests({ connectionId: "gh", query: "", label: 'bug" repo:other/private' }),
  ).rejects.toThrow();
  expect(searchPullRequestsByTitle).not.toHaveBeenCalled();
  await expect(handlers.searchGitHubPullRequests({ connectionId: "gh", query: "Fix rendering" })).rejects.toThrow(
    "connection changed",
  );
});

test("GitHub closed PR history rejects another profile or a connection that changed during loading", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", hostUrl: "https://github.com" };
  let profile = "p2";
  const listRecentlyClosedPullRequests = vi.fn(async () => {
    account.hostUrl = "https://ghe.example";
    return { items: [], partial: false };
  });
  const handlers = createGitHubHandlers({
    github: { listRecentlyClosedPullRequests },
    getState: () => ({}),
    getViewerProfileId: () => profile,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  await expect(handlers.listGitHubClosedPullRequests({ connectionId: "gh" })).rejects.toThrow("another profile");
  expect(listRecentlyClosedPullRequests).not.toHaveBeenCalled();
  profile = "p1";
  await expect(handlers.listGitHubClosedPullRequests({ connectionId: "gh", page: 6 })).rejects.toThrow();
  expect(listRecentlyClosedPullRequests).not.toHaveBeenCalled();
  await expect(handlers.listGitHubClosedPullRequests({ connectionId: "gh", page: 2 })).rejects.toThrow(
    "connection changed",
  );
  expect(listRecentlyClosedPullRequests).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "gh" }),
    "mock-token",
    2,
  );
});

test("allows project field changes only on the owning desktop and a still-attached view", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    projects: [
      {
        projectId: "project",
        viewId: "view",
        accountId: "account",
        url: "https://github.com/orgs/acme/projects/1/views/2",
      },
    ],
  };
  const setProjectCardField = vi.fn().mockResolvedValue({ state: "confirmed", optionId: "done" });
  const getProjectBoard = vi.fn().mockResolvedValue({ items: [], viewerCanUpdate: true });
  const getConnectionScopeRevision = vi.fn().mockReturnValue(1);
  let profileId = "p1";
  const handlers = createGitHubHandlers({
    github: { setProjectCardField, getProjectBoard, getConnectionScopeRevision },
    getState: () => ({}),
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = {
    connectionId: "gh",
    projectId: "project",
    viewId: "view",
    itemId: "card",
    fieldId: "status",
    fieldName: "Status",
    expectedOptionId: "open",
    expectedOptionName: "Open",
    targetOptionId: "done",
    targetOptionName: "Done",
  };
  await expect(handlers.setGitHubProjectCardField(request, "remote:one")).rejects.toThrow("from the desktop");
  profileId = "p2";
  await expect(handlers.setGitHubProjectCardField(request, "local")).rejects.toThrow("belongs to another profile");
  profileId = "p1";
  await expect(handlers.setGitHubProjectCardField({ ...request, viewId: "other" }, "local")).rejects.toThrow(
    "not attached",
  );
  expect(setProjectCardField).not.toHaveBeenCalled();

  await expect(handlers.setGitHubProjectCardField(request, "local")).resolves.toEqual({
    state: "confirmed",
    optionId: "done",
  });
  const [, , , , guard] = setProjectCardField.mock.calls[0];
  getConnectionScopeRevision.mockReturnValue(2);
  expect(() => guard()).toThrow("connection changed");
  getConnectionScopeRevision.mockReturnValue(1);
  expect(() => guard()).not.toThrow();
  getProjectBoard.mockImplementationOnce(async () => {
    getConnectionScopeRevision.mockReturnValue(2);
    return { items: [], viewerCanUpdate: true };
  });
  await expect(
    handlers.getGitHubProjectBoard(
      { connectionId: "gh", projectId: "project", viewId: "view", cursor: "next" },
      "local",
    ),
  ).rejects.toThrow("connection changed");
  getConnectionScopeRevision.mockReturnValue(1);
  getProjectBoard.mockImplementationOnce(async () => {
    account.projects = [];
    return { items: [], viewerCanUpdate: true };
  });
  await expect(
    handlers.getGitHubProjectBoard({ connectionId: "gh", projectId: "project", viewId: "view" }, "local"),
  ).rejects.toThrow("The GitHub project connection changed while loading the board.");
  expect(() => guard()).toThrow("connection changed");
});

test("marks a failed GitHub Projects page retryable only under the verified project connection", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    tokenRef: "ref",
    projects: [{ projectId: "project", accountId: "account", url: "https://github.com/orgs/acme/projects/1" }],
  };
  const unavailable = new GitHubHttpError(new Response(null, { status: 503 }), "Service unavailable");
  const denied = new GitHubHttpError(new Response(null, { status: 403 }), "Forbidden");
  const getProjectBoard = vi.fn().mockRejectedValue(unavailable);
  const handlers = createGitHubHandlers({
    github: { getProjectBoard },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", projectId: "project" };
  await expect(handlers.getGitHubProjectBoard(request)).rejects.toBe(unavailable);
  const controller = new AbortController();
  getProjectBoard.mockImplementationOnce(async (_connection, _token, _project, _cursor, _draft, signal) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    throw unavailable;
  });
  await expect(
    handlers.getGitHubProjectBoard({ ...request, cursor: "page-2" }, undefined, controller.signal),
  ).rejects.toBe(controller.signal.reason);
  await expect(handlers.getGitHubProjectBoard({ ...request, cursor: "page-2" })).rejects.toThrow(
    gitHubProjectPageRetryMessage,
  );
  getProjectBoard.mockRejectedValueOnce(denied);
  await expect(handlers.getGitHubProjectBoard({ ...request, cursor: "page-2" })).rejects.toBe(denied);
  getProjectBoard.mockImplementationOnce(async () => {
    account.projects = [];
    throw unavailable;
  });
  await expect(handlers.getGitHubProjectBoard({ ...request, cursor: "page-2" })).rejects.toThrow("connection changed");
});

test("allows issue state changes only in the owning desktop profile with the original credential", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    repositoryFilters: ["Team/Client.App"],
    ownerFilters: ["TEAM"],
  };
  const recordAuthenticationFailure = vi.fn();
  const updateIssue = vi.fn().mockResolvedValue({ state: "uncertain" });
  let profileId = "p1";
  let token = "mock-token";
  const handlers = createGitHubHandlers({
    github: { updateIssue, recordAuthenticationFailure },
    getState: () => ({}),
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => token },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = {
    connectionId: "gh",
    repository: "team/client.app",
    number: 42,
    issueId: "900",
    expectedUpdatedAt: "2026-03-01T04:20:00Z",
    action: "reopen",
  } as const;

  await expect(handlers.updateGitHubIssue(request, "remote:one")).rejects.toThrow("from the desktop");
  profileId = "p2";
  await expect(handlers.updateGitHubIssue(request, "local")).rejects.toThrow("belongs to another profile");
  expect(updateIssue).not.toHaveBeenCalled();

  profileId = "p1";
  await expect(handlers.updateGitHubIssue({ ...request, repository: "team/another" }, "local")).rejects.toThrow(
    "configured GitHub scope",
  );
  expect(updateIssue).not.toHaveBeenCalled();
  await expect(handlers.updateGitHubIssue(request, "local")).resolves.toEqual({ state: "uncertain" });
  expect(updateIssue).toHaveBeenCalledWith(account, "mock-token", request, expect.any(Function));
  const { action: _action, ...target } = request;
  const edit = { ...target, action: "edit", title: { expected: "Old title", value: "New title" } } as const;
  await expect(handlers.updateGitHubIssue({ ...edit, title: undefined }, "local")).rejects.toThrow(
    "Edit the issue title, body, labels, or assignees",
  );
  await expect(handlers.updateGitHubIssue(edit, "local")).resolves.toEqual({ state: "uncertain" });
  expect(updateIssue).toHaveBeenLastCalledWith(account, "mock-token", edit, expect.any(Function));
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  updateIssue.mockRejectedValueOnce(denied);
  await expect(handlers.updateGitHubIssue(request, "local")).rejects.toBe(denied);
  expect(recordAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(account, denied);
  const guard = updateIssue.mock.calls[0][3];
  token = "replacement";
  expect(() => guard()).toThrow("connection changed");
});

test("mobile GitHub issue comments require a live profile and a repository in scope", async () => {
  const account = {
    id: "gh",
    profileId: "default",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    repositoryFilters: ["team/client.app"],
  };
  const updateIssue = vi.fn().mockResolvedValue({ state: "uncertain" });
  let profileId: string | null = null;
  const handlers = createGitHubHandlers({
    github: { updateIssue },
    getState: () => ({}),
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const target = {
    connectionId: "gh",
    repository: "team/client.app",
    number: 42,
    issueId: "900",
    expectedUpdatedAt: "2026-03-01T04:20:00Z",
  };
  const note = { ...target, action: "comment", body: "Test", expectedCommentCount: 2 } as const;
  await expect(handlers.updateGitHubIssue(note, "remote:one", "mobile")).rejects.toThrow("bound to a profile");
  profileId = "default";
  await expect(handlers.updateGitHubIssue({ ...target, action: "reopen" }, "remote:one", "mobile")).rejects.toThrow(
    "Only posting a GitHub issue comment",
  );
  await expect(
    handlers.updateGitHubIssue({ ...note, repository: "team/another" }, "remote:one", "mobile"),
  ).rejects.toThrow("configured GitHub scope");
  expect(updateIssue).not.toHaveBeenCalled();

  await expect(handlers.updateGitHubIssue(note, "remote:one", "mobile")).resolves.toEqual({ state: "uncertain" });
  expect(updateIssue).toHaveBeenCalledExactlyOnceWith(account, "mock-token", note, expect.any(Function));
  const guard = updateIssue.mock.calls[0][3];
  profileId = null;
  expect(() => guard()).toThrow("The profile changed");
});

test("creates issues only on the owning desktop and inside the configured scope", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", repositoryFilters: ["Acme/Widgets"] };
  const createIssue = vi.fn().mockResolvedValue({ state: "rejected", message: "Issues disabled" });
  let profileId = "p1";
  const handlers = createGitHubHandlers({
    github: { createIssue },
    getState: () => ({}),
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", repository: "acme/widgets", title: "A new issue", body: "" };
  await expect(handlers.createGitHubIssue(request, "remote:one")).rejects.toThrow("from the desktop");
  profileId = "p2";
  await expect(handlers.createGitHubIssue(request, "local")).rejects.toThrow("belongs to another profile");
  profileId = "p1";
  await expect(handlers.createGitHubIssue({ ...request, repository: "acme/other" }, "local")).resolves.toMatchObject({
    state: "rejected",
  });
  expect(createIssue).not.toHaveBeenCalled();
  await handlers.createGitHubIssue(request, "local");
  expect(createIssue).toHaveBeenCalledWith(account, "mock-token", request, expect.any(Function));
});

test("allows an explicit GitHub issue repository when no repository filters are configured", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", ownerFilters: ["Acme"] };
  const searchIssues = vi.fn().mockResolvedValue({ state: "empty", issues: [] });
  const handlers = createGitHubHandlers({
    github: { searchIssues },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", repository: "acme/widgets", query: "" };
  await expect(handlers.searchGitHubIssues({ ...request, repository: "other/widgets" })).rejects.toThrow("outside");
  expect(searchIssues).not.toHaveBeenCalled();
  await handlers.searchGitHubIssues(request);
  expect(searchIssues).toHaveBeenCalledExactlyOnceWith(
    account,
    "mock-token",
    expect.objectContaining({ query: "", repositoryScope: "acme/widgets" }),
  );
  const controller = new AbortController();
  searchIssues.mockImplementationOnce(async (_connection, _token, options) => {
    expect(options.signal).toBe(controller.signal);
    controller.abort();
    return { issues: [], exact: false, partial: false };
  });
  await expect(handlers.searchGitHubIssues(request, undefined, controller.signal)).rejects.toBe(
    controller.signal.reason,
  );
});

test("links verified GitHub issues locally, refreshes renamed links and unlinks by origin", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", hostUrl: "https://ghe.example" };
  const issue = {
    connectionId: "gh",
    id: "100",
    number: 44,
    repository: "acme/widgets",
    url: "https://ghe.example/acme/widgets/issues/44",
    title: "Handle expired sessions",
    state: "open",
  };
  const renamed = {
    ...issue,
    repository: "acme/new-widgets",
    url: "https://ghe.example/acme/new-widgets/issues/44",
  };
  const ref = { connectionId: "gh", issueId: "100", number: 44, repository: issue.repository };
  const searchIssues = vi
    .fn()
    .mockResolvedValueOnce({ exact: true, issues: [{ ...issue, id: "101" }] })
    .mockResolvedValueOnce({ exact: true, issues: [{ ...issue, url: issue.url.replace("/issues/", "/pull/") }] })
    .mockResolvedValueOnce({ exact: true, issues: [issue, renamed] })
    .mockResolvedValueOnce({ exact: true, issues: [issue] })
    .mockResolvedValueOnce({ exact: true, issues: [renamed] });
  const workspace = { id: "worktree", profileId: "p1", kind: "terminal", gitRoots: ["/tmp/worktree"] };
  const state = { workspaces: [workspace] };
  const mutate = vi.fn(async (apply: (draft: typeof state) => void) => apply(state));
  const assertWorkspaceInViewerProfile = vi.fn((id: string) => {
    if (id !== workspace.id) throw new Error("Workspace belongs to another profile");
  });
  const handlers = createGitHubHandlers({
    github: { searchIssues },
    getState: () => state,
    store: { mutate },
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    assertWorkspaceInViewerProfile,
    broadcastState: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { workspaceId: workspace.id, ref };
  await expect(handlers.linkGitHubIssue(request, "remote:one")).rejects.toThrow("from the desktop");
  await expect(handlers.linkGitHubIssue({ ...request, workspaceId: "foreign" }, "local")).rejects.toThrow(
    "another profile",
  );
  expect(searchIssues).not.toHaveBeenCalled();
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(handlers.linkGitHubIssue(request, "local")).rejects.toThrow("selected issue");
  }
  expect(mutate).not.toHaveBeenCalled();

  await expect(handlers.linkGitHubIssue(request, "local")).resolves.toEqual({ ok: true });
  const item = { ref: { ...ref, origin: account.hostUrl }, summary: issue.title, status: "open" };
  expect(workspace).toMatchObject({ githubWorkItems: [item] });
  const refreshed = { ...ref, repository: renamed.repository };
  await handlers.linkGitHubIssue({ ...request, ref: refreshed }, "local");
  expect(workspace).toMatchObject({
    githubWorkItems: [{ ...item, ref: { ...item.ref, repository: renamed.repository } }],
  });

  await handlers.unlinkGitHubIssue({ ...request, ref: refreshed, origin: "https://other.example" }, "local");
  expect(workspace).toMatchObject({ githubWorkItems: [{ ref: { origin: account.hostUrl } }] });
  await handlers.unlinkGitHubIssue({ ...request, ref: refreshed, origin: account.hostUrl }, "local");
  expect(workspace).toMatchObject({ githubWorkItems: [] });
  expect(searchIssues).toHaveBeenCalledTimes(5);
});

test("retries an issue checkout after persistence without creating or replacing the workspace", async ({
  onTestFinished,
}) => {
  const project = {
    projectId: "project-1",
    viewId: "view-1",
    title: "Work",
    accountId: "actor",
    url: "https://ghe.example/orgs/acme/projects/1/views/1",
  };
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", hostUrl: "https://ghe.example", projects: [project] };
  const verifyProjectDraftCard = vi.fn().mockResolvedValue(undefined);
  const gitHubIssueRef = {
    connectionId: "gh",
    issueId: "100",
    number: 44,
    repository: "acme/tracker",
    origin: account.hostUrl,
  };
  let token = "mock-token";
  const reference = "https://ghe.example/acme/tracker/pull/42";
  const findPullRequestByReference = vi.fn().mockResolvedValue({
    result: {
      repository: "acme/tracker",
      webUrl: reference,
      number: 42,
      pullRequestNodeId: "PR_42",
      pullRequestRestId: 700,
    },
  });
  const resolvedIssue = {
    exact: true,
    issues: [
      {
        connectionId: "gh",
        id: "100",
        number: 44,
        repository: "acme/tracker",
        state: "open",
        url: "https://ghe.example/acme/tracker/issues/44",
        title: "Handle expired sessions",
      },
    ],
  };
  const searchIssues = vi.fn().mockResolvedValue(resolvedIssue);
  const state = { workspaces: [], windowSlots: [] };
  let completeCheckout!: (value: unknown) => void;
  const openQuickFixWorkspace = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeCheckout = resolve;
        }),
    )
    .mockRejectedValue(new Error("A second checkout must not start."));
  const registerGitWorkspaces = vi.fn().mockRejectedValueOnce(new Error("Git registration was interrupted."));
  const dir = await mkdtemp(join(tmpdir(), "strideterm-github-issue-development-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const makeRegistry = () =>
    createOperationRegistry({
      dir,
      log: { error: vi.fn(), warn: vi.fn() } as never,
      emitFinished: vi.fn(),
      onChange: vi.fn(),
    });
  const firstRegistry = makeRegistry();
  const mutate = vi.fn(async (apply: (draft: typeof state) => void) => apply(state));
  const startGitHubIssueAgent = vi.fn().mockResolvedValue(undefined);
  const makeHandlers = (operations: ReturnType<typeof createOperationRegistry>) =>
    createGitHubHandlers({
      operations,
      startGitHubIssueAgent,
      github: { searchIssues, openQuickFixWorkspace, findPullRequestByReference, verifyProjectDraftCard },
      getState: () => state,
      store: { mutate },
      getViewerProfileId: () => "p1",
      getViewerActiveWorkspaceId: () => "",
      getGitHubConnections: () => [account, { ...account, id: "gh-second", tokenRef: "second-ref" }],
      credentialStore: { getSecret: () => token },
      mirrorRemoteViewerWorkspace: vi.fn(),
      registerGitWorkspaces,
      refreshGit: vi.fn(),
      sessions: { syncWithState: vi.fn() },
      ensureVisibleSession: vi.fn(),
      broadcastState: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  const handlers = makeHandlers(firstRegistry);
  const payload = {
    connectionId: "gh",
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://ghe.example/acme/widgets.git",
    baseBranch: "main",
    newBranchName: "fix/issue-44",
    githubIssueRef: gitHubIssueRef,
  };
  await expect(handlers.githubQuickFixCreateWorkspace(payload, "remote:one")).rejects.toThrow("from the desktop");
  await expect(
    handlers.githubQuickFixCreateWorkspace(
      {
        ...payload,
        githubIssueRef: { ...gitHubIssueRef, origin: "https://other.example" },
      },
      "local",
    ),
  ).rejects.toThrow("host changed");
  expect(searchIssues).not.toHaveBeenCalled();
  await expect(handlers.githubQuickFixCreateWorkspace(payload, "local")).rejects.toThrow("Confirm the destination");
  expect(openQuickFixWorkspace).not.toHaveBeenCalled();

  const confirmed = { ...payload, confirmDifferentRepository: true };
  searchIssues.mockResolvedValueOnce({
    ...resolvedIssue,
    issues: [{ ...resolvedIssue.issues[0], id: "101" }],
  });
  await expect(handlers.githubQuickFixCreateWorkspace(confirmed, "local")).rejects.toThrow(
    "GitHub did not return the selected issue",
  );
  expect(openQuickFixWorkspace).not.toHaveBeenCalled();
  expect(firstRegistry.list("p1")).toHaveLength(0);
  const first = handlers.githubQuickFixCreateWorkspace(confirmed, "local");
  await vi.waitFor(() => expect(openQuickFixWorkspace).toHaveBeenCalledOnce());
  await expect(handlers.githubQuickFixCreateWorkspace(confirmed, "local")).rejects.toThrow("already being created");
  completeCheckout({
    workspace: {
      id: "new",
      profileId: "p1",
      kind: "terminal",
      name: payload.newBranchName,
      cwd: "/tmp/checkout",
      quickfix: {
        connectionId: "gh",
        remoteUrl: payload.remoteUrl,
        branchName: payload.newBranchName,
        baseBranch: payload.baseBranch,
      },
    },
  });
  await expect(first).rejects.toThrow("Git registration was interrupted");
  expect(openQuickFixWorkspace).toHaveBeenCalledWith(
    expect.objectContaining({ refuseExistingWorktree: true, callerProfileId: "p1" }),
  );
  expect(state.workspaces).toMatchObject([
    { githubWorkItems: [{ ref: gitHubIssueRef, summary: "Handle expired sessions", status: "open" }] },
  ]);
  await expect(
    handlers.githubQuickFixCreateWorkspace({ ...confirmed, baseBranch: "release" }, "local"),
  ).rejects.toThrow("already has a workspace");
  await expect(
    handlers.githubQuickFixCreateWorkspace({ ...confirmed, connectionId: "gh-second" }, "local"),
  ).rejects.toThrow("already has a workspace");
  expect(openQuickFixWorkspace).toHaveBeenCalledOnce();
  const [saved] = state.workspaces;
  const restartedRegistry = makeRegistry();
  const reconcile = vi.fn().mockResolvedValue({
    status: "interrupted",
    error: { code: "interrupted", message: "Restarted before checkout was confirmed." },
  });
  await restartedRegistry.load(reconcile);
  expect(restartedRegistry.list("p1")).toMatchObject([
    { kind: "github-issue-development", status: "succeeded", step: "ready", workspaceId: "new" },
  ]);
  expect(reconcile).not.toHaveBeenCalled();
  const restarted = makeHandlers(restartedRegistry);
  const refuse = vi.fn(() => {
    throw new Error("Looser than the caller.");
  });
  await expect(restarted.githubQuickFixCreateWorkspace(confirmed, "local", undefined, refuse)).rejects.toThrow(
    "Looser than the caller.",
  );
  expect(refuse).toHaveBeenCalledWith(saved, true);
  await expect(restarted.githubQuickFixCreateWorkspace(confirmed, "local")).resolves.toEqual({
    workspaceId: "new",
    resumed: true,
  });
  expect(state.workspaces).toHaveLength(1);
  expect(state.workspaces[0]).toBe(saved);
  expect(registerGitWorkspaces).toHaveBeenCalledTimes(2);
  expect(openQuickFixWorkspace).toHaveBeenCalledOnce();

  const unstarted = { ...confirmed, newBranchName: "fix/another-attempt" };
  openQuickFixWorkspace.mockRejectedValueOnce(new Error("Could not fetch the base before reserving a checkout."));
  await expect(restarted.githubQuickFixCreateWorkspace(unstarted, "local")).rejects.toThrow("before reserving");
  const failed = restartedRegistry.list("p1").find(({ intent }) => intent.branch === unstarted.newBranchName);
  expect(failed).toMatchObject({ status: "failed", artifacts: {} });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(2);
  const reopenedRegistry = makeRegistry();
  await reopenedRegistry.load(reconcile);
  openQuickFixWorkspace.mockResolvedValueOnce({
    workspace: {
      id: "retried-before-checkout",
      profileId: "p1",
      kind: "terminal",
      name: unstarted.newBranchName,
      cwd: "/tmp/retried-before-checkout",
      quickfix: {
        connectionId: "gh",
        remoteUrl: unstarted.remoteUrl,
        branchName: unstarted.newBranchName,
        baseBranch: unstarted.baseBranch,
      },
    },
  });
  await expect(makeHandlers(reopenedRegistry).githubQuickFixCreateWorkspace(unstarted, "local")).resolves.toEqual({
    workspaceId: "retried-before-checkout",
    resumed: false,
  });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(3);
  expect(reopenedRegistry.find(failed!.operationId)).toMatchObject({
    status: "succeeded",
    workspaceId: "retried-before-checkout",
  });
  const recoverable = { ...confirmed, newBranchName: "fix/recoverable" };
  const checkout = { rootPath: "/tmp/recovery-worktree", cacheRepoPath: "/tmp/recovery-cache" };
  const recovered = {
    workspace: {
      id: "recovered",
      profileId: "p1",
      kind: "terminal",
      name: recoverable.newBranchName,
      cwd: checkout.rootPath,
      review: { provider: "github", checkout: { mode: "managed-worktree", ...checkout } },
      quickfix: {
        connectionId: "gh",
        remoteUrl: recoverable.remoteUrl,
        branchName: recoverable.newBranchName,
        baseBranch: recoverable.baseBranch,
      },
    },
  };
  openQuickFixWorkspace.mockResolvedValueOnce(recovered);
  mutate.mockRejectedValueOnce(new Error("Workspace save interrupted."));
  await expect(makeHandlers(reopenedRegistry).githubQuickFixCreateWorkspace(recoverable, "local")).rejects.toThrow(
    "Workspace save interrupted",
  );

  const recoveryRegistry = makeRegistry();
  await recoveryRegistry.load(reconcile);
  expect(recoveryRegistry.list("p1")).toContainEqual(
    expect.objectContaining({ status: "failed", artifacts: { checkout } }),
  );
  openQuickFixWorkspace.mockResolvedValueOnce(recovered);
  await expect(makeHandlers(recoveryRegistry).githubQuickFixCreateWorkspace(recoverable, "local")).resolves.toEqual({
    workspaceId: "recovered",
    resumed: false,
  });
  expect(openQuickFixWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ recoverCheckout: checkout }));
  expect(state.workspaces).toContainEqual(
    expect.objectContaining({ id: "recovered", githubWorkItems: [expect.objectContaining({ ref: gitHubIssueRef })] }),
  );
  const interrupted = { ...confirmed, newBranchName: "fix/reserved" };
  const reservedCheckout = { ...checkout, expectedHeadSha: "a".repeat(40) };
  openQuickFixWorkspace.mockImplementationOnce(async ({ reserveCheckout }) => {
    await reserveCheckout(reservedCheckout);
    throw new Error("Runtime stopped before recording the checkout result.");
  });
  await expect(makeHandlers(recoveryRegistry).githubQuickFixCreateWorkspace(interrupted, "local")).rejects.toThrow(
    "stopped before recording",
  );
  const reservedRegistry = makeRegistry();
  await reservedRegistry.load(reconcile);
  expect(reservedRegistry.list("p1")).toContainEqual(
    expect.objectContaining({ status: "failed", artifacts: { reservedCheckout } }),
  );
  const checkoutCalls = openQuickFixWorkspace.mock.calls.length;
  await expect(
    makeHandlers(reservedRegistry).githubQuickFixCreateWorkspace(
      { ...interrupted, connectionId: "gh-second" },
      "local",
    ),
  ).rejects.toThrow("unfinished GitHub checkout");
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(checkoutCalls);
  const reservedWorkspace = {
    ...recovered.workspace,
    id: "reserved-workspace",
    quickfix: { ...recovered.workspace.quickfix, branchName: interrupted.newBranchName },
  };
  const renamedIssue = { ...gitHubIssueRef, repository: "acme/renamed-tracker" };
  const renamedIssueResult = {
    exact: true,
    issues: [
      {
        ...renamedIssue,
        id: renamedIssue.issueId,
        state: "open",
        url: `${renamedIssue.origin}/${renamedIssue.repository}/issues/${renamedIssue.number}`,
        title: "Handle expired sessions",
      },
    ],
  };
  searchIssues.mockResolvedValueOnce(renamedIssueResult);
  openQuickFixWorkspace.mockResolvedValueOnce({ workspace: reservedWorkspace });
  await expect(
    makeHandlers(reservedRegistry).githubQuickFixCreateWorkspace(
      { ...interrupted, githubIssueRef: renamedIssue },
      "local",
    ),
  ).resolves.toEqual({ workspaceId: "reserved-workspace", resumed: false });
  expect(state.workspaces).toContainEqual(
    expect.objectContaining({
      id: "reserved-workspace",
      githubWorkItems: [expect.objectContaining({ ref: renamedIssue })],
    }),
  );
  expect(openQuickFixWorkspace).toHaveBeenLastCalledWith(
    expect.objectContaining({ recoverCheckout: reservedCheckout }),
  );

  const beforeExisting = openQuickFixWorkspace.mock.calls.length;
  searchIssues.mockResolvedValueOnce(renamedIssueResult);
  await expect(
    makeHandlers(reservedRegistry).githubQuickFixCreateWorkspace(
      { ...confirmed, githubIssueRef: renamedIssue },
      "local",
    ),
  ).resolves.toEqual({ workspaceId: "new", resumed: true });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(beforeExisting);
  expect(state.workspaces).toContainEqual(
    expect.objectContaining({ id: "new", githubWorkItems: [expect.objectContaining({ ref: renamedIssue })] }),
  );

  const prPayload = {
    ...payload,
    githubIssueRef: undefined,
    githubPullRequestSource: { connectionId: "gh", reference },
    newBranchName: "fix/from-pr",
  };
  await expect(restarted.githubQuickFixCreateWorkspace(prPayload, "remote:one")).rejects.toThrow("local desktop");
  expect(findPullRequestByReference).not.toHaveBeenCalled();
  await expect(restarted.githubQuickFixCreateWorkspace(prPayload, "local")).rejects.toThrow("Confirm the destination");
  expect(findPullRequestByReference).toHaveBeenCalledExactlyOnceWith(account, "mock-token", reference, "", []);
  const beforeWrongSource = openQuickFixWorkspace.mock.calls.length;
  findPullRequestByReference.mockResolvedValueOnce({
    result: { repository: "acme/tracker", webUrl: "https://github.com/acme/tracker/pull/42", number: 42 },
  });
  await expect(
    restarted.githubQuickFixCreateWorkspace({ ...prPayload, confirmDifferentRepository: true }, "local"),
  ).rejects.toThrow("GitHub did not return the selected pull request");
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(beforeWrongSource);
  openQuickFixWorkspace.mockRejectedValueOnce(new Error("Checkout path already exists."));
  await expect(
    restarted.githubQuickFixCreateWorkspace({ ...prPayload, confirmDifferentRepository: true }, "local"),
  ).rejects.toThrow("Checkout path already exists");
  expect(openQuickFixWorkspace).toHaveBeenLastCalledWith(
    expect.objectContaining({ refuseExistingWorktree: true, newBranchName: "fix/from-pr" }),
  );
  openQuickFixWorkspace.mockImplementationOnce(async ({ reserveCheckout }) => {
    token = "rotated-token";
    await reserveCheckout({ ...checkout, expectedHeadSha: "a".repeat(40) });
    throw new Error("Checkout should not proceed");
  });
  await expect(
    restarted.githubQuickFixCreateWorkspace(
      {
        ...prPayload,
        confirmDifferentRepository: true,
        newBranchName: "fix/pr-revoked",
      },
      "local",
    ),
  ).rejects.toThrow("GitHub connection changed while loading the pull request");
  token = "mock-token";

  const prRecovery = { ...prPayload, confirmDifferentRepository: true, newBranchName: "fix/pr-recoverable" };
  const prWorkspace = {
    workspace: {
      ...recovered.workspace,
      id: "pr-recovered",
      quickfix: { ...recovered.workspace.quickfix, branchName: prRecovery.newBranchName },
    },
  };
  openQuickFixWorkspace.mockResolvedValueOnce(prWorkspace);
  mutate.mockRejectedValueOnce(new Error("PR workspace save interrupted."));
  await expect(restarted.githubQuickFixCreateWorkspace(prRecovery, "local")).rejects.toThrow(
    "PR workspace save interrupted",
  );
  const prRegistry = makeRegistry();
  await prRegistry.load(reconcile);
  expect(prRegistry.list("p1")).toContainEqual(
    expect.objectContaining({ kind: "github-pr-development", artifacts: { checkout } }),
  );
  openQuickFixWorkspace.mockResolvedValueOnce(prWorkspace);
  const prHandlers = makeHandlers(prRegistry);
  await expect(prHandlers.githubQuickFixCreateWorkspace(prRecovery, "local")).resolves.toMatchObject({
    workspaceId: "pr-recovered",
  });
  expect(openQuickFixWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ recoverCheckout: checkout }));
  expect(state.workspaces).toContainEqual(
    expect.objectContaining({
      id: "pr-recovered",
      quickfix: expect.objectContaining({
        githubPullRequestSource: {
          connectionId: "gh",
          origin: account.hostUrl,
          repository: "acme/tracker",
          number: 42,
          nodeId: "PR_42",
          restId: 700,
        },
      }),
    }),
  );
  findPullRequestByReference.mockResolvedValueOnce({
    result: {
      repository: "acme/tracker",
      webUrl: reference,
      number: 42,
      pullRequestNodeId: "PR_42",
      pullRequestRestId: 701,
    },
  });
  await expect(prHandlers.githubQuickFixCreateWorkspace(prRecovery, "local")).rejects.toThrow(
    "already has a workspace",
  );
  findPullRequestByReference.mockResolvedValueOnce({
    result: { repository: "acme/tracker", webUrl: reference, number: 42, pullRequestNodeId: "PR_replaced" },
  });
  await expect(prHandlers.githubQuickFixCreateWorkspace(prRecovery, "local")).rejects.toThrow(
    "already has a workspace",
  );
  findPullRequestByReference.mockResolvedValueOnce({
    result: {
      repository: "acme/tracker-renamed",
      webUrl: "https://ghe.example/acme/tracker-renamed/pull/42",
      number: 42,
      pullRequestNodeId: "PR_42",
      pullRequestRestId: 700,
    },
  });
  await expect(prHandlers.githubQuickFixCreateWorkspace(prRecovery, "local")).resolves.toMatchObject({
    workspaceId: "pr-recovered",
  });
  const settledRegistry = makeRegistry();
  await settledRegistry.load(reconcile);
  expect(settledRegistry.list("p1")).toContainEqual(
    expect.objectContaining({
      kind: "github-pr-development",
      status: "succeeded",
      workspaceId: "pr-recovered",
      result: { workspaceId: "pr-recovered" },
    }),
  );
  const calls = openQuickFixWorkspace.mock.calls.length;
  await expect(prHandlers.githubQuickFixCreateWorkspace(prRecovery, "local")).resolves.toMatchObject({
    workspaceId: "pr-recovered",
  });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(calls);
  await settledRegistry.removeForWorkspace("pr-recovered");
  expect(settledRegistry.list("p1").some(({ workspaceId }) => workspaceId === "pr-recovered")).toBe(false);
  const draftRequest = {
    ...payload,
    githubIssueRef: undefined,
    newBranchName: "draft/work",
    githubProjectDraftSource: {
      connectionId: "gh",
      projectId: project.projectId,
      viewId: project.viewId,
      itemId: "card-1",
    },
  };
  await expect(prHandlers.githubQuickFixCreateWorkspace(draftRequest, "remote:one")).rejects.toThrow("local desktop");
  expect(verifyProjectDraftCard).not.toHaveBeenCalled();
  verifyProjectDraftCard.mockRejectedValueOnce(new Error("Draft was removed."));
  await expect(prHandlers.githubQuickFixCreateWorkspace(draftRequest, "local")).rejects.toThrow("Draft was removed.");
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(calls);
  openQuickFixWorkspace.mockResolvedValueOnce({
    workspace: {
      ...prWorkspace.workspace,
      id: "draft-workspace",
      quickfix: { ...prWorkspace.workspace.quickfix, branchName: draftRequest.newBranchName },
    },
  });
  await expect(prHandlers.githubQuickFixCreateWorkspace(draftRequest, "local")).resolves.toMatchObject({
    workspaceId: "draft-workspace",
  });
  expect(verifyProjectDraftCard).toHaveBeenLastCalledWith(account, "mock-token", project, "card-1");
  expect(state.workspaces).toContainEqual(
    expect.objectContaining({
      id: "draft-workspace",
      quickfix: expect.objectContaining({
        githubProjectDraftSource: {
          connectionId: "gh",
          origin: account.hostUrl,
          projectId: project.projectId,
          itemId: "card-1",
        },
      }),
    }),
  );
  await expect(prHandlers.githubQuickFixCreateWorkspace(draftRequest, "local")).resolves.toMatchObject({
    workspaceId: "draft-workspace",
  });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(calls + 1);
  const contextWriter = vi.spyOn(githubIssueContext, "writeGitHubIssueContext").mockResolvedValue(undefined);
  onTestFinished(() => contextWriter.mockRestore());
  const agentRequest = {
    ...confirmed,
    newBranchName: "fix/with-agent",
    storeGitHubIssueContext: true,
    githubIssueAgent: "codex",
  };
  openQuickFixWorkspace.mockResolvedValueOnce({
    workspace: {
      ...recovered.workspace,
      id: "agent-workspace",
      quickfix: { ...recovered.workspace.quickfix, branchName: agentRequest.newBranchName },
    },
  });
  await expect(prHandlers.githubQuickFixCreateWorkspace(agentRequest, "local")).resolves.toMatchObject({
    workspaceId: "agent-workspace",
  });
  expect(contextWriter).toHaveBeenCalledOnce();
  expect(startGitHubIssueAgent).toHaveBeenCalledExactlyOnceWith("agent-workspace", "p1", "codex");
  await expect(prHandlers.githubQuickFixCreateWorkspace(agentRequest, "local")).resolves.toMatchObject({
    workspaceId: "agent-workspace",
  });
  expect(startGitHubIssueAgent).toHaveBeenCalledTimes(1);

  const recoveringAgent = { ...agentRequest, newBranchName: "fix/recover-agent" };
  const recoverAgentWorkspace = {
    ...recovered.workspace,
    id: "restored-agent-workspace",
    quickfix: { ...recovered.workspace.quickfix, branchName: recoveringAgent.newBranchName },
  };
  openQuickFixWorkspace.mockResolvedValueOnce({ workspace: recoverAgentWorkspace });
  mutate.mockRejectedValueOnce(new Error("Workspace save interrupted before agent startup."));
  await expect(prHandlers.githubQuickFixCreateWorkspace(recoveringAgent, "local")).rejects.toThrow("save interrupted");
  expect(startGitHubIssueAgent).toHaveBeenCalledTimes(1);
  const resumedAgentRegistry = makeRegistry();
  await resumedAgentRegistry.load(reconcile);
  const resumedAgentHandlers = makeHandlers(resumedAgentRegistry);
  openQuickFixWorkspace.mockResolvedValueOnce({ workspace: recoverAgentWorkspace });
  startGitHubIssueAgent.mockImplementationOnce(async () => {
    expect(resumedAgentRegistry.list("p1")).toContainEqual(
      expect.objectContaining({ workspaceId: "restored-agent-workspace", step: "agent-starting" }),
    );
    throw new Error("Agent startup failed.");
  });
  await expect(resumedAgentHandlers.githubQuickFixCreateWorkspace(recoveringAgent, "local")).rejects.toThrow(
    "Agent startup failed",
  );
  expect(startGitHubIssueAgent).toHaveBeenLastCalledWith("restored-agent-workspace", "p1", "codex");
  await expect(resumedAgentHandlers.githubQuickFixCreateWorkspace(recoveringAgent, "local")).resolves.toMatchObject({
    workspaceId: "restored-agent-workspace",
  });
  expect(startGitHubIssueAgent).toHaveBeenCalledTimes(2);

  const persistedAgent = { ...agentRequest, newBranchName: "fix/persisted-before-agent" };
  openQuickFixWorkspace.mockResolvedValueOnce({
    workspace: {
      ...recoverAgentWorkspace,
      id: "persisted-agent-workspace",
      quickfix: { ...recoverAgentWorkspace.quickfix, branchName: persistedAgent.newBranchName },
    },
  });
  mutate.mockImplementationOnce(async (apply) => {
    apply(state);
    throw new Error("Workspace was saved before the operation recorded it.");
  });
  await expect(resumedAgentHandlers.githubQuickFixCreateWorkspace(persistedAgent, "local")).rejects.toThrow(
    "Workspace was saved",
  );
  expect(startGitHubIssueAgent).toHaveBeenCalledTimes(2);
  const beforeCrash = resumedAgentRegistry
    .list("p1")
    .find(({ intent }) => intent.branch === persistedAgent.newBranchName);
  expect(beforeCrash?.artifacts.agentStartupPending).toBe(true);
  await writeFile(
    join(dir, `${beforeCrash!.operationId}.json`),
    JSON.stringify({
      ...beforeCrash,
      status: "running",
      step: "workspace-saved",
      workspaceId: "persisted-agent-workspace",
    }),
  );
  const persistedRegistry = makeRegistry();
  await persistedRegistry.load(reconcile);
  const persistedHandlers = makeHandlers(persistedRegistry);
  const beforeRetry = openQuickFixWorkspace.mock.calls.length;
  await expect(persistedHandlers.githubQuickFixCreateWorkspace(persistedAgent, "local")).resolves.toMatchObject({
    workspaceId: "persisted-agent-workspace",
  });
  expect(openQuickFixWorkspace).toHaveBeenCalledTimes(beforeRetry);
  expect(startGitHubIssueAgent).toHaveBeenLastCalledWith("persisted-agent-workspace", "p1", "codex");
  await persistedHandlers.githubQuickFixCreateWorkspace(persistedAgent, "local");
  expect(startGitHubIssueAgent).toHaveBeenCalledTimes(3);
});

describe("GitHub Actions failed-jobs rerun", () => {
  test("requires a local confirmation, binds it to the target, and does not repeat an ambiguous write after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "actions-rerun-"));
    const makeRegistry = () =>
      createOperationRegistry({
        dir,
        log: { error: vi.fn(), warn: vi.fn() } as never,
        emitFinished: vi.fn(),
        onChange: vi.fn(),
      });
    const connection = { id: "gh", profileId: "p1", tokenRef: "secret", repositoryFilters: ["acme/widgets"] };
    const request = { connectionId: "gh", repository: "acme/widgets", runId: 50, attempt: 2, headSha: "a".repeat(40) };
    const submit = vi.fn(async (_assertCurrent?: () => void): Promise<{ kind: "stale" | "uncertain" }> => ({
      kind: "uncertain",
    }));
    let account = "operator";
    const prepareActionsCommand = vi.fn(async (_connection: unknown, _token: string, input: { action: string }) => ({
      apiBase: "https://api.github.com",
      repositoryId: 12,
      target: { ...request, action: input.action, account },
      submit,
    }));
    const makeHandlers = (operations: ReturnType<typeof makeRegistry>) =>
      createGitHubHandlers({
        operations,
        getState: () => ({}),
        getViewerProfileId: () => "p1",
        getGitHubConnections: () => [connection],
        credentialStore: { getSecret: () => "test-token" },
        github: {
          prepareActionsCommand,
          getActionsCatalog: vi.fn().mockResolvedValue({ kind: "workflows", items: [], partial: false }),
        },
      } as unknown as Parameters<typeof createGitHubHandlers>[0]);
    try {
      const operations = makeRegistry();
      const handlers = makeHandlers(operations);
      await expect(handlers.runGitHubActionsCommand(request, "remote:sess-a")).rejects.toThrow(/local desktop/);
      expect(prepareActionsCommand).not.toHaveBeenCalled();
      const preview = await handlers.runGitHubActionsCommand(request, "window");
      if (preview.kind !== "preview") throw new Error("Missing preview");
      expect(submit).not.toHaveBeenCalled();
      const confirmation = { ...request, confirmation: preview.confirmation };
      await expect(handlers.runGitHubActionsCommand(confirmation, "other")).rejects.toThrow(/confirmation expired/);
      account = "someone-else";
      await expect(handlers.runGitHubActionsCommand(confirmation, "window")).rejects.toThrow(/target changed/);
      expect(submit).not.toHaveBeenCalled();
      account = "operator";
      submit.mockImplementationOnce(async (assertCurrent) => {
        expect(assertCurrent).toBeTypeOf("function");
        const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
        try {
          expect(() => assertCurrent!()).toThrow("confirmation expired");
        } finally {
          now.mockRestore();
        }
        return { kind: "stale" };
      });
      await expect(handlers.runGitHubActionsCommand(confirmation, "window")).resolves.toEqual({ kind: "stale" });
      expect(operations.list("p1")[0]?.result).toEqual({ kind: "stale" });
      await expect(handlers.runGitHubActionsCommand(confirmation, "window")).resolves.toEqual({ kind: "stale" });
      expect(submit).toHaveBeenCalledOnce();
      const fresh = await handlers.runGitHubActionsCommand(request, "window");
      if (fresh.kind !== "preview") throw new Error("Missing fresh preview");
      let finishSubmission!: (result: { kind: "uncertain" }) => void;
      submit.mockReturnValueOnce(new Promise((resolve) => (finishSubmission = resolve)));
      const freshConfirmation = { ...request, confirmation: fresh.confirmation };
      const submission = handlers.runGitHubActionsCommand(freshConfirmation, "window");
      try {
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        await expect(handlers.runGitHubActionsCommand(freshConfirmation, "window")).resolves.toEqual({
          kind: "pending",
        });
        expect(submit).toHaveBeenCalledTimes(2);
      } finally {
        finishSubmission({ kind: "uncertain" });
      }
      await expect(submission).resolves.toEqual({ kind: "uncertain" });
      expect(operations.list("p1")[0]?.result).toEqual({ kind: "uncertain" });

      const restarted = makeRegistry();
      await restarted.load(async () => {
        throw new Error("Unexpected interrupted operation");
      });
      const later = makeHandlers(restarted);
      const laterPreview = await later.runGitHubActionsCommand(request, "window");
      if (laterPreview.kind !== "preview") throw new Error("Missing preview after restart");
      await expect(
        later.runGitHubActionsCommand({ ...request, confirmation: laterPreview.confirmation }, "window"),
      ).resolves.toEqual({ kind: "uncertain" });
      const allJobs = { ...request, action: "rerun-all-jobs" as const };
      const allJobsPreview = await later.runGitHubActionsCommand(allJobs, "window");
      if (allJobsPreview.kind !== "preview") throw new Error("Missing all-jobs preview");
      await expect(
        later.runGitHubActionsCommand({ ...allJobs, confirmation: allJobsPreview.confirmation }, "window"),
      ).resolves.toEqual({ kind: "already-requested" });
      expect(submit).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The internal MCP's GitHub tools call these with a synthetic agent viewer id. They must apply the same guards as a
// desktop window: the connection is looked up in the agent's own profile, the repository must be inside the
// connection's scope, and a remote viewer is never accepted.
describe("GitHub agent (internal MCP) entry points", () => {
  function makeHandlers(profiles: Record<string, string | null> = { "agent:s1": "p1" }) {
    const lookup = {
      result: {
        prKey: "gh:acme/widgets#3",
        webUrl: "https://github.com/acme/widgets/pull/3",
        repository: "acme/widgets",
        number: 3,
        repositoryId: "501",
      },
      summary: { connectionId: "gh-1" },
    };
    const findPullRequestByReference = vi.fn(async () => lookup);
    const seedPullRequestSummary = vi.fn();
    const addPullRequestComment = vi.fn(async () => ({ url: "https://github.com/acme/widgets/pull/3#c" }));
    const listQuickFixRepositories = vi.fn(async () => []);
    const findQuickFixRepository = vi.fn(async () => ({
      owner: "acme",
      name: "widgets",
      fullName: "acme/widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
      defaultBranch: "develop",
    }));
    const inspectPullRequestLabels = vi.fn(async () => ({ pinned: true }));
    const addPullRequestLabels = vi.fn(async () => undefined);
    const refreshGitHub = vi.fn(async () => {});
    const connections = [
      {
        id: "gh-1",
        profileId: "p1",
        enabled: true,
        tokenRef: "ref-1",
        hostUrl: "https://github.com",
        repositoryFilters: ["acme/widgets"],
      },
      { id: "gh-2", profileId: "p2", enabled: true, tokenRef: "ref-2", hostUrl: "https://github.com" },
    ];
    const handlers = createGitHubHandlers({
      github: {
        findPullRequestByReference,
        seedPullRequestSummary,
        addPullRequestComment,
        listQuickFixRepositories,
        findQuickFixRepository,
        inspectPullRequestLabels,
        addPullRequestLabels,
        getConnectionScopeRevision: () => 1,
      },
      credentialStore: { getSecret: (ref: string) => `secret-for-${ref}` },
      getGitHubConnections: () => connections,
      getState: () => ({ workspaces: [] }),
      getViewerProfileId: (viewer?: string) => (viewer && viewer in profiles ? profiles[viewer] : null),
      getViewerActiveWorkspaceId: () => "",
      refreshGitHub,
      broadcastState: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return {
      handlers,
      findPullRequestByReference,
      seedPullRequestSummary,
      addPullRequestComment,
      listQuickFixRepositories,
      findQuickFixRepository,
      inspectPullRequestLabels,
      addPullRequestLabels,
      refreshGitHub,
    };
  }
  const request = { connectionId: "gh-1", repository: "acme/widgets", number: 3, body: "Looks good" };

  test("comments on a pull request found through the agent's own profile and connection", async () => {
    const { handlers, findPullRequestByReference, seedPullRequestSummary, addPullRequestComment } = makeHandlers();
    const result = await handlers.agentCommentPullRequest(request, "agent:s1");
    // Identity only: no summary of reviews and comments is read or seeded, and the manager skips the detail load.
    expect(findPullRequestByReference).toHaveBeenCalledWith(
      expect.objectContaining({ id: "gh-1" }),
      "secret-for-ref-1",
      "acme/widgets#3",
      "acme/widgets",
      [],
      { identityOnly: true },
    );
    expect(seedPullRequestSummary).not.toHaveBeenCalled();
    expect(addPullRequestComment).toHaveBeenCalledWith({
      prKey: "gh:acme/widgets#3",
      body: "Looks good",
      viewerProfileId: "p1",
      validatedIdentity: {
        connectionId: "gh-1",
        owner: "acme",
        repo: "widgets",
        number: 3,
        repositoryId: "501",
        nodeId: undefined,
        restId: undefined,
      },
    });
    expect(result.webUrl).toBe("https://github.com/acme/widgets/pull/3");
  });

  test("refuses a remote viewer, an agent whose session is gone, and another profile's connection", async () => {
    const { handlers, findPullRequestByReference } = makeHandlers({ "agent:s1": "p1", "agent:gone": null });
    await expect(handlers.agentCommentPullRequest(request, "remote:phone")).rejects.toThrow(/this desktop only/);
    await expect(handlers.agentCommentPullRequest(request, undefined)).rejects.toThrow(/this desktop only/);
    await expect(handlers.agentCommentPullRequest(request, "agent:gone")).rejects.toThrow(
      /profile is no longer available/,
    );
    await expect(handlers.agentCommentPullRequest({ ...request, connectionId: "gh-2" }, "agent:s1")).rejects.toThrow(
      /belongs to another profile/,
    );
    expect(findPullRequestByReference).not.toHaveBeenCalled();
  });

  test("refuses a repository outside the connection's scope before any GitHub request", async () => {
    const { handlers, findPullRequestByReference, listQuickFixRepositories } = makeHandlers();
    await expect(
      handlers.agentCommentPullRequest({ ...request, repository: "evil/other" }, "agent:s1"),
    ).rejects.toThrow(/outside the configured GitHub scope/);
    await expect(
      handlers.agentResolveDevelopmentTarget(
        { connectionId: "gh-1", destinationRepository: "evil/other", issue: { repository: "acme/widgets", number: 1 } },
        "agent:s1",
      ),
    ).rejects.toThrow(/outside the configured GitHub scope/);
    await expect(
      handlers.agentResolveDevelopmentTarget(
        { connectionId: "gh-1", destinationRepository: "acme/widgets", issue: { repository: "evil/other", number: 1 } },
        "agent:s1",
      ),
    ).rejects.toThrow(/outside the configured GitHub scope/);
    expect(findPullRequestByReference).not.toHaveBeenCalled();
    expect(listQuickFixRepositories).not.toHaveBeenCalled();
  });

  test("resolves the development destination with one repository read, not the account listing", async () => {
    const { handlers, findQuickFixRepository, listQuickFixRepositories } = makeHandlers();
    await expect(
      handlers.agentResolveDevelopmentTarget(
        { connectionId: "gh-1", destinationRepository: "acme/widgets" },
        "agent:s1",
      ),
    ).resolves.toEqual({
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
      defaultBranch: "develop",
      issueRef: undefined,
    });
    expect(findQuickFixRepository).toHaveBeenCalledWith("gh-1", "acme/widgets");
    expect(listQuickFixRepositories).not.toHaveBeenCalled();
    findQuickFixRepository.mockResolvedValueOnce(undefined as never);
    await expect(
      handlers.agentResolveDevelopmentTarget(
        { connectionId: "gh-1", destinationRepository: "acme/widgets" },
        "agent:s1",
      ),
    ).rejects.toThrow(/not reachable/);
  });

  test("updating a pull request confirms its identity only, without building a review summary", async () => {
    const { handlers, findPullRequestByReference, seedPullRequestSummary, addPullRequestLabels } = makeHandlers();
    await handlers.agentUpdatePullRequest({ ...request, addLabels: ["bug"] }, "agent:s1");
    expect(findPullRequestByReference).toHaveBeenCalledWith(
      expect.objectContaining({ id: "gh-1" }),
      "secret-for-ref-1",
      "acme/widgets#3",
      "acme/widgets",
      [],
      { identityOnly: true },
    );
    expect(seedPullRequestSummary).not.toHaveBeenCalled();
    expect(addPullRequestLabels).toHaveBeenCalledTimes(1);
  });

  test("a burst of agent writes causes one refresh after they pause", async () => {
    vi.useFakeTimers();
    try {
      const { handlers, refreshGitHub } = makeHandlers();
      await handlers.agentCommentPullRequest(request, "agent:s1");
      await vi.advanceTimersByTimeAsync(3000);
      await handlers.agentCommentPullRequest(request, "agent:s1");
      await vi.advanceTimersByTimeAsync(3000);
      // The second write restarted the wait, so nothing has run yet.
      expect(refreshGitHub).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      expect(refreshGitHub).toHaveBeenCalledTimes(1);
      await handlers.agentCommentPullRequest(request, "agent:s1");
      await vi.advanceTimersByTimeAsync(4100);
      expect(refreshGitHub).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a steady stream of agent writes still refreshes within the maximum wait", async () => {
    vi.useFakeTimers();
    try {
      const { handlers, refreshGitHub } = makeHandlers();
      // A write every 3 s keeps restarting the 4 s debounce, so only the maximum wait can fire the refresh.
      for (let elapsed = 0; elapsed < 12_000; elapsed += 3000) {
        await handlers.agentCommentPullRequest(request, "agent:s1");
        await vi.advanceTimersByTimeAsync(3000);
      }
      expect(refreshGitHub).not.toHaveBeenCalled();
      await handlers.agentCommentPullRequest(request, "agent:s1");
      await vi.advanceTimersByTimeAsync(3000);
      expect(refreshGitHub).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses a pull request GitHub returned on a different connection", async () => {
    const { handlers, findPullRequestByReference, addPullRequestComment } = makeHandlers();
    findPullRequestByReference.mockResolvedValueOnce({
      result: { prKey: "k", webUrl: "u", repository: "acme/widgets", number: 3, repositoryId: "501" },
      summary: { connectionId: "someone-else" },
    });
    // The tools that build a summary check the connection it names; the identity-only writes read nothing else.
    await expect(handlers.agentGetPullRequest(request, "agent:s1")).rejects.toThrow(/selected connection/);
    expect(addPullRequestComment).not.toHaveBeenCalled();
  });
});

describe("GitHub handlers refuse a GitLab prKey (older client against a GitLab-aware host)", () => {
  const GITLAB_KEY = "gl-conn:42:7";
  const message = "Tento klient nezná GitLab, aktualizuj ho";

  function makeHandlers() {
    const github = {
      markPullRequestSeen: vi.fn(async () => {}),
      addPullRequestComment: vi.fn(async () => {}),
      submitPullRequestReview: vi.fn(async () => {}),
      rerunCheck: vi.fn(async () => {}),
      openReviewWorkspace: vi.fn(async () => ({})),
    };
    const handlers = createGitHubHandlers({
      github,
      getState: () => ({ settings: { integrations: { gitlab: { connections: [{ id: "gl-conn" }] } } } }),
      getPayload: () => ({}),
      getViewerProfileId: () => null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, github };
  }

  test.each([
    ["mark seen", (h: ReturnType<typeof makeHandlers>["handlers"]) => h.markGitHubPullRequestSeen(GITLAB_KEY)],
    ["comment", (h: ReturnType<typeof makeHandlers>["handlers"]) => h.commentGitHubPullRequest({ prKey: GITLAB_KEY })],
    [
      "review",
      (h: ReturnType<typeof makeHandlers>["handlers"]) => h.submitGitHubPullRequestReview({ prKey: GITLAB_KEY }),
    ],
    ["rerun", (h: ReturnType<typeof makeHandlers>["handlers"]) => h.rerunGitHubCheck(GITLAB_KEY, {})],
    ["open", (h: ReturnType<typeof makeHandlers>["handlers"]) => h.openGitHubPullRequest({ prKey: GITLAB_KEY })],
  ])("%s is refused before any provider call", async (_name, call) => {
    const { handlers, github } = makeHandlers();
    await expect(call(handlers)).rejects.toThrow(message);
    for (const fn of Object.values(github)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("githubListRemoteBranches — the connection comes from the remote", () => {
  test("a payload connectionId is ignored: with no connection matching the remote nothing is read", async () => {
    const listRemoteBranches = vi.fn(async () => ["main"]);
    const resolveGitWorkspace = vi.fn(() => ({ id: "ws-plain", profileId: "default" }));
    const handlers = createGitHubHandlers({
      getState: () => ({ workspaces: [] }),
      github: { listRemoteBranches },
      git: { getSnapshot: () => ({ available: true, remotes: { origin: "https://github.com/acme/repo.git" } }) },
      resolveGitWorkspace,
      resolveGitRootPath: () => "",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(
      handlers.githubListRemoteBranches({ workspaceId: "ws-plain", connectionId: "gh-1" }),
    ).rejects.toThrow();
    expect(listRemoteBranches).not.toHaveBeenCalled();
  });
});

test("changes an issue status from the desktop only and keeps linked work items in step", async () => {
  const account = {
    id: "gh",
    profileId: "p1",
    hostUrl: "https://github.com",
    tokenRef: "ref",
    repositoryFilters: ["acme/widgets"],
  };
  const setIssueStatus = vi.fn();
  const workItem = (profileWorkspace: string, issueId = "900") => ({
    ref: { origin: "https://github.com", connectionId: "gh", issueId, number: 4, repository: "acme/widgets" },
    summary: "T",
    status: "open",
    profileWorkspace,
  });
  const state = {
    workspaces: [
      { id: "w1", profileId: "p1", githubWorkItems: [workItem("w1"), workItem("w1", "901")] },
      { id: "w2", profileId: "p2", githubWorkItems: [workItem("w2")] },
    ],
  };
  const broadcastState = vi.fn();
  let profileId = "p1";
  const handlers = createGitHubHandlers({
    github: { setIssueStatus },
    getState: () => state,
    store: { mutate: async (apply: (draft: typeof state) => void) => apply(state) },
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    broadcastState,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", repository: "acme/widgets", number: 4, issueId: "900", statusId: "PS_2" };

  await expect(handlers.setGitHubIssueStatus(request, "remote:one")).rejects.toThrow("from the desktop");
  await expect(handlers.setGitHubIssueStatus({ ...request, repository: "acme/other" }, "local")).rejects.toThrow(
    "configured GitHub scope",
  );
  await expect(handlers.setGitHubIssueStatus({ ...request, statusId: "" }, "local")).rejects.toThrow();
  profileId = "p2";
  await expect(handlers.setGitHubIssueStatus(request, "local")).rejects.toThrow("belongs to another profile");
  expect(setIssueStatus).not.toHaveBeenCalled();

  profileId = "p1";
  setIssueStatus.mockResolvedValueOnce({ state: "rejected", message: "no", issue: { id: "900", state: "open" } });
  await expect(handlers.setGitHubIssueStatus(request, "local")).resolves.toMatchObject({ state: "rejected" });
  expect(state.workspaces[0]!.githubWorkItems.map((item) => item.status)).toEqual(["open", "open"]);

  const done = { state: "confirmed", issue: { id: "900", state: "closed" } };
  setIssueStatus.mockResolvedValueOnce(done);
  await expect(handlers.setGitHubIssueStatus(request, "local")).resolves.toEqual(done);
  expect(setIssueStatus).toHaveBeenLastCalledWith(account, "mock-token", request, expect.any(Function));
  // Only the same issue of the same profile follows the state.
  expect(state.workspaces[0]!.githubWorkItems.map((item) => item.status)).toEqual(["closed", "open"]);
  expect(state.workspaces[1]!.githubWorkItems[0]!.status).toBe("open");
  expect(broadcastState).toHaveBeenCalledOnce();
});

describe("GitHub audit log scoping", () => {
  const query = vi.fn((filters: unknown) => filters);
  const handlers = createGitHubHandlers({
    githubAuditLogStore: { query, getStats: query },
    getState: () => ({}),
    getGitHubConnections: () => [
      { id: "a", profileId: "p1" },
      { id: "b", profileId: "p2" },
    ],
    getViewerProfileId: () => "p1",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);

  test("a phone viewer reads only its profile's connections; other callers are not narrowed", () => {
    expect(handlers.queryGitHubAuditLog({}, "remote:phone")).toEqual({ connectionIds: ["a"] });
    expect(handlers.getGitHubAuditStats({}, "remote:phone")).toEqual({ connectionIds: ["a"] });
    expect(() => handlers.queryGitHubAuditLog({ connectionId: "b" }, "remote:phone")).toThrow(/Cross-profile/);
    expect(handlers.queryGitHubAuditLog({ connectionId: "b" })).toEqual({ connectionId: "b" });
  });
});

test("applies the runtime's limit to a new development workspace before it is saved", async () => {
  const state = { workspaces: [] as Array<Record<string, unknown>>, windowSlots: [] };
  const handlers = createGitHubHandlers({
    github: {
      openQuickFixWorkspace: vi.fn(async () => ({
        workspace: { id: "new", profileId: "p1", kind: "terminal", name: "feat/x", cwd: "/tmp/checkout" },
      })),
    },
    getState: () => state,
    store: { mutate: vi.fn(async (apply: (draft: typeof state) => void) => apply(state)) },
    getViewerProfileId: () => "p1",
    getViewerActiveWorkspaceId: () => "",
    mirrorRemoteViewerWorkspace: vi.fn(),
    registerGitWorkspaces: vi.fn(),
    refreshGit: vi.fn(),
    sessions: { syncWithState: vi.fn() },
    ensureVisibleSession: vi.fn(),
    broadcastState: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const limit = vi.fn((workspace: { sandboxEnabled?: boolean }) => {
    expect(state.workspaces).toHaveLength(0);
    workspace.sandboxEnabled = true;
  });

  await handlers.githubQuickFixCreateWorkspace(
    { connectionId: "gh", owner: "acme", repo: "widgets", newBranchName: "feat/x", deferActivation: true },
    "local",
    undefined,
    limit,
  );

  expect(limit).toHaveBeenCalledWith(expect.anything(), false);
  expect(state.workspaces).toMatchObject([{ id: "new", sandboxEnabled: true }]);
});
