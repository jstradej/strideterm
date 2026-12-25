import type { GitHubManager } from "./github-manager.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { GitHubHttpError } from "./github-api.js";
import type { GitHubWorkspacePullRequest } from "../shared/github-workspace-pr.js";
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
    const labelPr = (payload: Record<string, unknown>, windowId = "desktop", source?: "mobile") =>
      handlers.githubUpdatePullRequestLabels({ workspaceId: "ws-qf", ...payload }, windowId, source);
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

  test("a paired phone previews and confirms labels inside the configured remotes", async () => {
    const { labelPr, addPullRequestLabels } = promotionFixture();
    const request = { connectionId: "conn-1", pullRequestUrl: "https://github.com/acme/repo/pull/9", labels: ["bug"] };
    await expect(labelPr(request, "desktop", "mobile")).rejects.toThrow("bound to a profile");
    await expect(
      labelPr({ ...request, pullRequestUrl: "https://github.com/acme/other/pull/9" }, "remote:phone", "mobile"),
    ).rejects.toThrow("outside the configured GitHub remotes");
    const preview = await labelPr(request, "remote:phone", "mobile");
    if (preview.kind !== "preview") throw new Error("Expected a label preview.");
    await expect(
      labelPr({ ...request, confirmation: preview.confirmation }, "remote:phone", "mobile"),
    ).resolves.toMatchObject({ kind: "applied" });
    expect(addPullRequestLabels).toHaveBeenCalledOnce();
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
