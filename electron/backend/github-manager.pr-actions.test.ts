import type { createGitHubApi } from "./github-api.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAzureReviewStore } from "./azure-review-store.js";
import { describe, expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-api.js";
import { GitHubManager, createPullRequestKey } from "./github-manager.js";

const connection = {
  id: "gh-actions",
  hostUrl: "https://github.com",
  apiBaseUrl: "https://api.github.com",
  tokenRef: "github-actions-token",
  enabled: true,
};

type MockPullRequest = {
  [key: string]: unknown;
  head: { sha: string; ref: string; repo: { full_name: string } };
  base: { sha: string; ref: string; repo: { full_name: string } };
};

function createManager({ tracked = false, legacySummary = false } = {}) {
  const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
  const trackedRecord = tracked
    ? { connectionId: connection.id, owner: "acme", repo: "web", pullRequestNumber: 42 }
    : null;
  const manager = new GitHubManager({
    credentialStore: { getSecret: () => "token" } as unknown as never,
    reviewStore: {
      getTrackedPullRequest: () => trackedRecord,
      getState: () => ({ trackedPullRequests: {} }),
    } as unknown as never,
    fetchImpl: vi.fn() as unknown as never,
    execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
  });
  manager.setSnapshot({
    connections: [connection],
    inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    trackedPullRequests: {},
    pullRequests: tracked
      ? {}
      : {
          [prKey]: {
            prKey,
            connectionId: connection.id,
            repository: { owner: "acme", name: "web", fullName: "acme/web" },
            pullRequest: { number: 42, ...(legacySummary ? {} : { nodeId: "node-42" }) },
          },
        },
    sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
  } as unknown as never);
  let currentPr: MockPullRequest = {
    number: 42,
    node_id: "node-42",
    title: "Example",
    html_url: "https://github.com/acme/web/pull/42",
    state: "open",
    draft: false,
    head: { sha: "head-1", ref: "feature", repo: { full_name: "fork/web" } },
    base: { sha: "base-1", ref: "main", repo: { full_name: "acme/web" } },
  };
  const defaultDetails = {
    id: "node-42",
    headRefOid: "head-1",
    baseRefOid: "base-1",
    repository: {
      nameWithOwner: "acme/web",
      viewerPermission: "WRITE",
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
    },
    viewerCanClose: true,
    viewerCanReopen: true,
    viewerCanUpdate: true,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: true,
    autoMergeRequest: null,
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
  };
  let details: Record<string, unknown> = defaultDetails;
  let checkRuns: unknown[] = [];
  let statuses: unknown[] = [];
  let reviews: unknown[] = [
    { user: { login: "reviewer" }, state: "APPROVED" },
    { user: { login: "reviewer" }, state: "COMMENTED" },
  ];
  manager.api.getStackMembership = vi.fn().mockResolvedValue("none");
  manager.api.getPullRequestMergeQueueState = vi.fn().mockResolvedValue({ enabled: false, enqueued: false });
  const getPullRequest = vi.fn(async () => currentPr);
  manager.api.getPullRequest = getPullRequest;
  manager.api.listCheckRuns = vi.fn().mockImplementation(async () => checkRuns);
  manager.api.getCombinedStatus = vi.fn().mockImplementation(async () => ({ statuses }));
  manager.api.listReviews = vi.fn().mockImplementation(async () => reviews);
  manager.api.getPullRequestActionDetails = vi.fn().mockImplementation(async () => details);
  return {
    manager,
    prKey,
    getPullRequest,
    setPr: (patch: Record<string, unknown>) => (currentPr = { ...currentPr, ...patch } as MockPullRequest),
    setDetails: (value: Record<string, unknown>) => (details = { ...defaultDetails, ...value }),
    setCheckRuns: (value: unknown[]) => (checkRuns = value),
    setStatuses: (value: unknown[]) => (statuses = value),
    setReviews: (value: unknown[]) => (reviews = value),
  };
}

describe("GitHub PR action adapter", () => {
  test.each(["https://github.com", "https://ghe.example:8443"])("uses %s as the PR action origin", async (hostUrl) => {
    const { manager, prKey, setPr } = createManager();
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [{ ...connection, hostUrl }] });
    setPr({ html_url: "https://other.example/acme/web/pull/42" });

    await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).resolves.toMatchObject({
      githubNodeId: "node-42",
      url: `${hostUrl}/acme/web/pull/42`,
    });
  });

  test("counts one current review decision per case-insensitive GitHub login", async () => {
    const { manager, prKey, setReviews } = createManager();
    setReviews([
      { user: { login: "Reviewer" }, state: "APPROVED" },
      { user: { login: "reviewer" }, state: "CHANGES_REQUESTED" },
      { user: { login: "REVIEWER" }, state: "COMMENTED" },
      { user: { login: "other-reviewer" }, state: "APPROVED" },
    ]);

    await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).resolves.toMatchObject({
      review: { approvals: 1, changesRequested: 1 },
    });
  });

  test("reports zero checks as unknown and keeps approval through a comment", async () => {
    const { manager, prKey } = createManager();

    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });

    expect(snapshot.checks).toMatchObject({ state: "unknown", total: 0 });
    expect(snapshot.review).toEqual({ approvals: 1, changesRequested: 0, requiredApprovals: null });
    expect(snapshot.source).toEqual({ repository: "fork/web", branch: "feature", sha: "head-1" });
  });

  test("offers only PR actions allowed by the verified viewer permissions", async () => {
    const { manager, prKey, setDetails, setPr } = createManager();
    const snapshot = () => manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const expectedSnapshot = await snapshot();
    const merge = vi.fn();
    manager.api.mergePullRequest = merge;
    setDetails({
      repository: { nameWithOwner: "acme/web", viewerPermission: "READ" },
      viewerCanClose: false,
      viewerCanReopen: false,
      viewerCanUpdate: false,
      viewerCanEnableAutoMerge: false,
      viewerCanDisableAutoMerge: false,
    });
    expect((await snapshot()).supportedActions).toEqual(["approve"]);
    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow();
    expect(merge).not.toHaveBeenCalled();

    setDetails({
      repository: { nameWithOwner: "acme/web", viewerPermission: "READ" },
      viewerDidAuthor: true,
      viewerCanClose: true,
      viewerCanReopen: true,
      viewerCanUpdate: true,
      viewerCanEnableAutoMerge: false,
    });
    expect((await snapshot()).supportedActions).toEqual(["set_draft", "close"]);
    setPr({ state: "closed" });
    expect((await snapshot()).supportedActions).toEqual(["reopen"]);
    setDetails({ baseRefOid: "obsolete-base" });
    expect((await snapshot()).supportedActions).toEqual([]);
  });

  test("hides approval for the REST-identified author when GraphQL permissions are unavailable", async () => {
    const { manager, prKey, setPr, getPullRequest } = createManager();
    manager.setSnapshot({
      ...manager.getSnapshot(),
      connections: [{ ...connection, currentUserLogin: "Alice" }],
    });
    manager.api.getPullRequestActionDetails = vi.fn().mockResolvedValue(null);
    setPr({ user: { login: "bob" } });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, user: { login: "alice" } });
    const submit = vi.spyOn(manager, "submitPullRequestReview");
    await expect(manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot })).rejects.toThrow(
      "You cannot approve your own pull request.",
    );
    expect(submit).not.toHaveBeenCalled();

    setPr({ user: { login: "alice" } });
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(snapshot.supportedActions).not.toContain("approve");
  });

  test("uses only the verified repo methods and rejects an obsolete method before a write", async () => {
    const { manager, prKey, setDetails } = createManager();
    const settings = {
      id: "node-42",
      headRefOid: "head-1",
      baseRefOid: "base-1",
      autoMergeRequest: null,
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      repository: {
        nameWithOwner: "acme/web",
        viewerPermission: "WRITE",
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
      },
    };
    setDetails(settings);
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.mergeMethods).toEqual({ allowed: ["squash", "rebase"], viewerDefault: "squash" });
    const merge = vi.fn().mockResolvedValue({ merged: true });
    manager.api.mergePullRequest = merge;
    await expect(
      manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot, options: { mergeMethod: "merge" } }),
    ).rejects.toThrow("requested merge method is unavailable");
    expect(merge).not.toHaveBeenCalled();

    await manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot });
    expect(merge).toHaveBeenLastCalledWith(
      expect.anything(),
      "token",
      "acme",
      "web",
      42,
      "head-1",
      "squash",
      expect.any(AbortSignal),
    );

    setDetails({ ...settings, repository: { ...settings.repository, squashMergeAllowed: false } });
    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(merge).toHaveBeenCalledTimes(1);

    setDetails({ ...settings, headRefOid: "other-head" });
    const unrelated = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(unrelated.mergeMethods).toBeUndefined();
  });

  test.each([
    ["request_review", "confirmed"],
    ["rerequest_review", "confirmed"],
    ["request_review", "lost"],
    ["rerequest_review", "lost"],
    ["request_review", "wrong REST ID"],
    ["request_review", "wrong repository ID"],
    ["request_review", "wrong newly verified repository ID"],
    ["request_review", "changed head"],
    ["rerequest_review", "changed base"],
    ["request_review", "closed PR"],
    ["request_review", "partial readback"],
    ["request_review", "ambiguous readback"],
    ["request_review", "partial receipt"],
  ] as const)(
    "verifies reviewer identity and sends one %s for the pinned PR (response scenario=%s)",
    async (action, scenario) => {
      const { manager, prKey, setDetails, getPullRequest } = createManager();
      setDetails({
        id: "node-42",
        headRefOid: "head-1",
        baseRefOid: "base-1",
        mergeStateStatus: "CLEAN",
        repository: { nameWithOwner: "acme/web", viewerPermission: "WRITE" },
      });
      const original = await getPullRequest();
      const pr = {
        ...original,
        id: 700,
        user: { login: "author" },
        base: { ...original.base, repo: { ...original.base.repo, id: 900 } },
      };
      const initialPr = scenario === "wrong newly verified repository ID" ? { ...pr, base: original.base } : pr;
      getPullRequest.mockResolvedValue(initialPr);
      const candidate = { login: "Reviewer", id: 123 };
      const permission = vi.fn().mockResolvedValue(candidate);
      manager.api.getPullRequestReviewerPermission = permission;
      const pending = vi
        .fn<(...args: Parameters<ReturnType<typeof createGitHubApi>["listRequestedReviewers"]>) => Promise<unknown>>()
        .mockResolvedValue({ users: [] });
      manager.api.listRequestedReviewers = pending;
      manager.api.listReviews = vi
        .fn()
        .mockResolvedValue([{ user: candidate, state: "COMMENTED", submitted_at: "2026-03-17T10:00:00Z" }]);
      const request = vi.fn(async () => {
        if (scenario === "partial receipt") {
          pending.mockResolvedValueOnce({ users: [candidate] });
          return { number: 42 };
        }
        if (scenario === "lost" || scenario === "partial readback" || scenario === "ambiguous readback") {
          pending.mockImplementationOnce(async (_connection, _token, _owner, _repo, _number, onIncomplete) => {
            if (scenario === "partial readback") onIncomplete?.();
            const users = scenario === "ambiguous readback" ? [candidate, { ...candidate, id: 124 }] : [candidate];
            return { users };
          });
          throw new Error("Connection reset after sending review request");
        }
        return {
          ...pr,
          id: scenario === "wrong REST ID" ? 701 : pr.id,
          ...(["wrong repository ID", "wrong newly verified repository ID"].includes(scenario) && {
            base: { ...pr.base, repo: { ...pr.base.repo, id: 901 } },
          }),
          ...(scenario === "changed head" && { head: { ...pr.head, sha: "different-head" } }),
          ...(scenario === "changed base" && { base: { ...pr.base, sha: "different-base" } }),
          ...(scenario === "closed PR" && { state: "closed" }),
          requested_reviewers: [candidate],
        };
      });
      manager.api.requestPullRequestReviewer = request;
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      expect(expectedSnapshot.supportedActions).toContain(action);

      await expect(
        manager.executePullRequestAction({
          prKey,
          action,
          expectedSnapshot,
          options: { reviewerLogin: "reviewer", reviewerId: 456 },
        }),
      ).rejects.toThrow("reviewer account changed");
      expect(request).not.toHaveBeenCalled();

      const options = { reviewerLogin: "reviewer", reviewerId: 123 };
      if (scenario === "wrong newly verified repository ID") {
        permission.mockImplementationOnce(async () => {
          getPullRequest.mockResolvedValueOnce(initialPr).mockResolvedValueOnce(pr);
          return candidate;
        });
      }
      await expect(
        manager.executePullRequestAction({ prKey, action, expectedSnapshot, options }),
      ).resolves.toMatchObject(
        !["confirmed", "lost", "partial receipt"].includes(scenario)
          ? { status: "accepted", message: expect.stringContaining("did not confirm the reviewer request") }
          : { status: "completed", message: "GitHub requested a review from @Reviewer." },
      );
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        "token",
        "acme",
        "web",
        42,
        "Reviewer",
        action === "rerequest_review",
        expect.any(AbortSignal),
      );

      pending.mockResolvedValue({ users: [candidate] });
      await expect(manager.executePullRequestAction({ prKey, action, expectedSnapshot, options })).rejects.toThrow(
        "already has a pending review request",
      );
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  test("requests an organization team by its verified ID and avoids duplicate requests", async () => {
    const { manager, prKey, setDetails, getPullRequest } = createManager();
    setDetails({
      id: "node-42",
      headRefOid: "head-1",
      baseRefOid: "base-1",
      repository: { nameWithOwner: "acme/web", viewerPermission: "WRITE", isInOrganization: true },
    });
    const team = { id: 45, slug: "platform" };
    const lookup = vi.fn().mockResolvedValue({ id: 45, login: "Acme/platform" });
    manager.api.getPullRequestTeamReviewerPermission = lookup;
    const pending = vi.fn().mockResolvedValue({ teams: [] });
    manager.api.listRequestedReviewers = pending;
    const pr = await getPullRequest();
    const request = vi.fn().mockResolvedValue({ ...pr, requested_teams: [team] });
    manager.api.requestPullRequestReviewer = request;
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.teamReviewers).toBe(true);
    await expect(manager.validatePullRequestReviewer(expectedSnapshot, "other/platform", false)).rejects.toThrow(
      "organization",
    );
    expect(lookup).not.toHaveBeenCalled();

    const proposal = {
      prKey,
      action: "request_review" as const,
      expectedSnapshot,
      options: { reviewerLogin: "acme/platform", reviewerId: 45 },
    };
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, base: { ...pr.base, ref: "release" } });
    await expect(manager.executePullRequestAction(proposal)).rejects.toThrow("Pull request changed");
    expect(request).not.toHaveBeenCalled();
    const receipt = { ...pr, requested_teams: [team] };
    let finishRequest!: (result: typeof receipt) => void;
    request.mockReturnValueOnce(
      new Promise<typeof receipt>((resolve) => {
        finishRequest = resolve;
      }),
    );
    const inboxRequest = manager.executePullRequestAction(proposal);
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      await expect(
        manager.requestWorkspacePullRequestReview(
          { ...connection, id: "another-connection" },
          "token",
          "acme",
          "web",
          42,
          { id: 700, reviewer: { login: "Acme/platform", id: 45 }, revision: [] },
          () => {},
        ),
      ).rejects.toThrow("A request for this reviewer is already in progress");
      await expect(
        manager.requestWorkspacePullRequestReview(
          { ...connection, id: "another-connection" },
          "token",
          "acme",
          "renamed",
          42,
          { id: 700, nodeId: "node-42", reviewer: { login: "Acme/platform", id: 45 }, revision: [] },
          () => {},
        ),
      ).rejects.toThrow("A request for this reviewer is already in progress");
    } finally {
      finishRequest(receipt);
      await expect(inboxRequest).resolves.toMatchObject({ status: "completed" });
    }
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "token",
      "acme",
      "web",
      42,
      "Acme/platform",
      false,
      expect.any(AbortSignal),
    );
    pending.mockResolvedValue({ teams: [team] });
    await expect(manager.executePullRequestAction(proposal)).rejects.toThrow("already has a pending review request");
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("propagates revoked credentials from a GitHub reviewer request", async () => {
    const { manager, prKey, setPr } = createManager();
    setPr({ user: { login: "author" } });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [] });
    manager.api.getPullRequestReviewerPermission = vi.fn().mockResolvedValue({ id: 45, login: "reviewer" });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const request = vi.fn().mockRejectedValue(denied);
    manager.api.requestPullRequestReviewer = request;
    const record = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);

    await expect(
      manager.executePullRequestAction({
        prKey,
        action: "request_review",
        expectedSnapshot,
        options: { reviewerLogin: "reviewer", reviewerId: 45 },
      }),
    ).rejects.toBe(denied);
    expect(request).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  });

  test("records revoked GitHub credentials when preparing a reviewer request", async () => {
    const { manager, prKey } = createManager();
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const record = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);
    manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [] });
    manager.api.getPullRequestReviewerPermission = vi.fn().mockRejectedValue(denied);

    await expect(manager.validatePullRequestReviewer(snapshot, "reviewer", false)).rejects.toBe(denied);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  });

  test("rejects a reviewer request if the confirmed REST ID changes during verification", async () => {
    const { manager, prKey, getPullRequest } = createManager({ legacySummary: true });
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce({ ...pr, id: 700 });
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    getPullRequest.mockResolvedValueOnce({ ...pr, id: 701 });
    manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [] });
    manager.api.getPullRequestReviewerPermission = vi.fn().mockResolvedValue({ id: 45, login: "reviewer" });

    await expect(manager.validatePullRequestReviewer(snapshot, "reviewer", false)).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
  });

  test("discards a reviewer lookup after the GitHub connection changes", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const actionSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const original = manager.getSnapshot();
    getPullRequest.mockClear();
    manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [] });
    manager.api.getPullRequestReviewerPermission = vi.fn(async () => {
      manager.setSnapshot({ ...original, connections: [{ ...connection, hostUrl: "https://ghe.example" }] });
      return { id: 45, login: "reviewer" };
    });

    await expect(manager.validatePullRequestReviewer(actionSnapshot, "reviewer", false)).rejects.toThrow(
      "The GitHub connection changed while verifying the reviewer.",
    );
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  test("requires verified team request history before sending a rerequest", async () => {
    const { manager, prKey, setDetails, getPullRequest } = createManager();
    setDetails({
      id: "node-42",
      headRefOid: "head-1",
      baseRefOid: "base-1",
      repository: { nameWithOwner: "acme/web", viewerPermission: "WRITE", isInOrganization: true },
    });
    const team = { id: 45, slug: "platform" };
    manager.api.getPullRequestTeamReviewerPermission = vi.fn().mockResolvedValue({ id: 45, login: "Acme/platform" });
    const pending = vi.fn().mockResolvedValue({ teams: [] });
    manager.api.listRequestedReviewers = pending;
    const history = vi.fn().mockResolvedValue(false);
    manager.api.hasPreviousTeamReviewRequest = history;
    const request = vi.fn().mockResolvedValue({ ...(await getPullRequest()), requested_teams: [team] });
    manager.api.requestPullRequestReviewer = request;
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const proposal = {
      prKey,
      action: "rerequest_review" as const,
      expectedSnapshot,
      options: { reviewerLogin: "acme/platform", reviewerId: 45 },
    };

    await expect(manager.executePullRequestAction(proposal)).rejects.toThrow("previous review request for that team");
    expect(pending).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    history.mockResolvedValue(true);
    pending.mockResolvedValueOnce({ teams: [team] });
    await expect(manager.executePullRequestAction(proposal)).rejects.toThrow("already has a pending review request");
    expect(request).not.toHaveBeenCalled();

    await expect(manager.executePullRequestAction(proposal)).resolves.toMatchObject({ status: "completed" });
    expect(history).toHaveBeenLastCalledWith(
      expect.anything(),
      "token",
      {
        nodeId: "node-42",
        headSha: "head-1",
        baseSha: "base-1",
        teamId: 45,
        organization: "acme",
        slug: "platform",
      },
      expect.any(AbortSignal),
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "token",
      "acme",
      "web",
      42,
      "Acme/platform",
      true,
      expect.any(AbortSignal),
    );
  });

  test("does not call the merge endpoint after the fresh proposal pin changes", async () => {
    const { manager, prKey, setPr } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    setPr({ head: { sha: "head-2", ref: "feature", repo: { full_name: "fork/web" } } });
    const merge = vi.fn();
    manager.api.mergePullRequest = merge;

    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(merge).not.toHaveBeenCalled();
  });

  test("invalidates a merge proposal when the same revision enters the queue", async () => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.supportedActions).toContain("merge");
    const queue = vi.fn().mockResolvedValue({ enabled: true, enqueued: true });
    manager.api.getPullRequestMergeQueueState = queue;
    const merge = vi.fn();
    manager.api.mergePullRequest = merge;

    const queuedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(queue).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      {
        nodeId: "node-42",
        headSha: "head-1",
        baseSha: "base-1",
        baseBranch: "main",
      },
      expect.any(AbortSignal),
    );
    expect(queuedSnapshot.mergeReadiness).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("merge queue"),
    });
    expect(queuedSnapshot.supportedActions).not.toContain("merge");
    expect(queuedSnapshot.supportedActions).not.toContain("enable_auto_merge");
    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(merge).not.toHaveBeenCalled();
  });

  test.each([undefined, { enabled: null, enqueued: false }])(
    "blocks merge and enabling auto-merge when the target branch queue is unverifiable (%o)",
    async (queueState) => {
      const { manager, prKey } = createManager();
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      expect(expectedSnapshot.supportedActions).toEqual(expect.arrayContaining(["merge", "enable_auto_merge"]));
      manager.api.getPullRequestMergeQueueState = vi.fn().mockResolvedValue(queueState);
      const merge = vi.fn();
      manager.api.mergePullRequest = merge;
      const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      expect(snapshot.mergeReadiness).toMatchObject({
        state: "unknown",
        reason: expect.stringContaining("merge queue settings"),
      });
      expect(snapshot.supportedActions).not.toContain("merge");
      expect(snapshot.supportedActions).not.toContain("enable_auto_merge");
      expect(snapshot.supportedActions).toContain("set_draft");
      await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow(
        "Pull request changed since the action was proposed",
      );
      expect(merge).not.toHaveBeenCalled();
    },
  );

  test("does not offer merge when GitHub only verifies the viewer, not the merge methods", async () => {
    const { manager, prKey, setDetails } = createManager();
    setDetails({ repository: { nameWithOwner: "acme/web", viewerPermission: "WRITE" } });
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(snapshot.mergeReadiness).toMatchObject({
      state: "unknown",
      reason: expect.stringContaining("merge methods"),
    });
    expect(snapshot.supportedActions).not.toContain("merge");
    expect(snapshot.supportedActions).not.toContain("enable_auto_merge");
    expect(snapshot.supportedActions).toContain("request_review");
  });

  test("directs a pull request targeting a queue-enabled branch to GitHub", async () => {
    const { manager, prKey } = createManager();
    manager.api.getPullRequestMergeQueueState = vi.fn().mockResolvedValue({ enabled: true, enqueued: false });
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(snapshot.mergeReadiness).toEqual({
      state: "blocked",
      reason: "Open the pull request on GitHub to add it to the merge queue.",
    });
    expect(snapshot.supportedActions).not.toContain("merge");
    expect(snapshot.supportedActions).not.toContain("enable_auto_merge");
    expect(snapshot.supportedActions).not.toContain("enqueue_merge");
  });

  test("propagates revoked credentials from a GitHub enqueue attempt", async () => {
    const { manager, prKey } = createManager();
    manager.api.getPullRequestMergeQueueState = vi
      .fn()
      .mockResolvedValue({ enabled: true, enqueued: false, canEnqueue: true });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const enqueue = vi.fn().mockRejectedValue(denied);
    manager.api.enqueuePullRequest = enqueue;
    const record = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);

    await expect(manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot })).rejects.toBe(
      denied,
    );
    expect(enqueue).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  });

  test("queues a pinned revision without reporting it merged", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    manager.api.getPullRequestMergeQueueState = vi.fn().mockResolvedValue({
      enabled: true,
      enqueued: false,
      canEnqueue: true,
    });
    const enqueue = vi.fn().mockResolvedValue(true);
    manager.api.enqueuePullRequest = enqueue;
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.supportedActions).toContain("enqueue_merge");
    expect(expectedSnapshot.supportedActions).not.toContain("merge");

    const result = await manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot });
    expect(result).toMatchObject({ status: "queued", action: "enqueue_merge", snapshot: { state: "open" } });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "token",
      {
        nodeId: "node-42",
        headSha: "head-1",
        baseSha: "base-1",
        baseBranch: expectedSnapshot.target.branch,
      },
      expect.any(AbortSignal),
    );

    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, base: { ...pr.base, sha: "moved" } });
    await expect(
      manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot }),
    ).rejects.toThrow("Pull request changed since the action was proposed");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])(
    "verifies a lost enqueue response by reading queue membership (queued=%s)",
    async (queued) => {
      const { manager, prKey } = createManager();
      const queue = vi.fn().mockResolvedValue({ enabled: true, enqueued: false, canEnqueue: true });
      manager.api.getPullRequestMergeQueueState = queue;
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const enqueue = vi.fn(async () => {
        queue.mockResolvedValue({ enabled: true, enqueued: queued });
        throw new Error("Connection reset after sending enqueue");
      });
      manager.api.enqueuePullRequest = enqueue;
      await expect(
        manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot }),
      ).resolves.toMatchObject({ status: queued ? "queued" : "accepted", snapshot: { state: "open" } });
      expect(enqueue).toHaveBeenCalledOnce();
      expect(queue).toHaveBeenCalledWith(
        expect.anything(),
        "token",
        { nodeId: "node-42", headSha: "head-1", baseSha: "base-1", baseBranch: "main" },
        expect.any(AbortSignal),
      );
    },
  );

  test("reports a GraphQL rate limit on enqueue instead of reading back a lost response", async () => {
    const { manager, prKey } = createManager();
    const queue = vi.fn().mockResolvedValue({ enabled: true, enqueued: false, canEnqueue: true });
    manager.api.getPullRequestMergeQueueState = queue;
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const limited = new GitHubHttpError(
      new Response("{}", { status: 200, headers: { "x-ratelimit-remaining": "0" } }),
      "rate limited",
      Date.now(),
      true,
    );
    manager.api.enqueuePullRequest = vi.fn().mockRejectedValue(limited);
    await expect(
      manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot }),
    ).rejects.toThrow("Rate limited");
  });

  test.each(["REST identity changed", "read timed out"])(
    "leaves a lost enqueue unconfirmed when %s",
    async (reason) => {
      const { manager, prKey, setPr } = createManager();
      setPr({ id: 700 });
      const queue = vi.fn().mockResolvedValue({ enabled: true, enqueued: false, canEnqueue: true });
      manager.api.getPullRequestMergeQueueState = queue;
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const enqueue = vi.fn(async () => {
        queue.mockImplementationOnce(async () => {
          if (reason === "REST identity changed") setPr({ id: 701 });
          else deadline.abort(new Error("Queue read timed out"));
          return { enabled: true, enqueued: true };
        });
        timeout.mockReturnValueOnce(deadline.signal);
        throw new Error("Connection reset after sending enqueue");
      });
      manager.api.enqueuePullRequest = enqueue;
      try {
        await expect(
          manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot }),
        ).resolves.toMatchObject({
          status: "accepted",
          message: expect.stringContaining("GitHub did not confirm queue membership."),
        });
        expect(enqueue).toHaveBeenCalledOnce();
      } finally {
        timeout.mockRestore();
      }
    },
  );

  test.each(["merge", "enqueue_merge", "enable_auto_merge"] as const)(
    "stops %s when the PR joins a stack after the action snapshot",
    async (action) => {
      const { manager, prKey } = createManager();
      const stack = vi.fn().mockResolvedValue("none");
      manager.api.getStackMembership = stack;
      if (action === "enqueue_merge") {
        manager.api.getPullRequestMergeQueueState = vi.fn().mockResolvedValue({
          enabled: true,
          enqueued: false,
          canEnqueue: true,
        });
      }
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      stack.mockResolvedValueOnce("none").mockResolvedValueOnce("member");
      const write = vi.fn();
      manager.api.mergePullRequest = write;
      manager.api.enqueuePullRequest = write;
      manager.api.setPullRequestAutoMerge = write;
      await expect(manager.executePullRequestAction({ prKey, action, expectedSnapshot })).rejects.toThrow(
        "GitHub stack membership changed",
      );
      expect(write).not.toHaveBeenCalled();
    },
  );

  test.each(["member", "unknown"])("blocks merge and enabling auto-merge for stack scope %s", async (scope) => {
    const { manager, prKey } = createManager();
    manager.api.getStackMembership = vi.fn().mockResolvedValue(scope);
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(snapshot.supportedActions).not.toContain("merge");
    expect(snapshot.supportedActions).not.toContain("enable_auto_merge");
    expect(snapshot.mergeReadiness.reason).toMatch(/[Ss]tack/);
    const merge = vi.fn();
    manager.api.mergePullRequest = merge;
    await expect(
      manager.executePullRequestAction({
        prKey,
        action: "merge",
        expectedSnapshot: snapshot,
      }),
    ).rejects.toThrow("does not support");
    expect(merge).not.toHaveBeenCalled();
  });

  test("does not offer or send an enqueue for a stack member or a PR already in the queue", async () => {
    const { manager, prKey } = createManager();
    const queueState = vi.fn().mockResolvedValue({ enabled: true, enqueued: false, canEnqueue: true });
    manager.api.getPullRequestMergeQueueState = queueState;
    const stack = vi.fn().mockResolvedValue("member");
    manager.api.getStackMembership = stack;
    const enqueue = vi.fn();
    manager.api.enqueuePullRequest = enqueue;
    const member = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(member.supportedActions).not.toContain("enqueue_merge");
    stack.mockResolvedValue("none");
    queueState.mockResolvedValue({ enabled: true, enqueued: true });
    const queued = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(queued.supportedActions).not.toContain("enqueue_merge");
    await expect(
      manager.executePullRequestAction({ prKey, action: "enqueue_merge", expectedSnapshot: queued }),
    ).rejects.toThrow("does not support");
    expect(enqueue).not.toHaveBeenCalled();
  });

  test.each([
    ["open", "2026-03-17T10:00:00Z"],
    ["closed", "invalid"],
  ])("hides PR actions for conflicting merge information (%s, %s)", async (state, merged_at) => {
    const { manager, prKey, setPr } = createManager();
    setPr({ state, merged_at });

    await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).resolves.toMatchObject({
      state,
      supportedActions: [],
      mergeReadiness: { state: "unknown", reason: "GitHub returned conflicting pull request merge information." },
    });
  });

  test("does not claim this approval succeeded based on another reviewer's existing approval", async () => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    manager.submitPullRequestReview = vi.fn().mockResolvedValue({}) as unknown as never;

    const result = await manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot });

    expect(result.status).toBe("accepted");
    expect(result.message).toContain("did not confirm");
  });

  test.each([
    ["approve", "APPROVED"],
    ["merge", "MERGED"],
    ["enable_auto_merge", "AUTO_ON"],
    ["disable_auto_merge", "AUTO_OFF"],
    ["set_draft", "DRAFT"],
    ["set_ready", "READY"],
    ["close", "CLOSED"],
    ["reopen", "OPEN"],
  ])("dispatches GitHub %s and returns its provider-confirmed result", async (actionName, expected) => {
    const { manager, prKey, setPr, setDetails } = createManager();
    const action = actionName as unknown as never;
    if (action === "disable_auto_merge") setDetails({ autoMergeRequest: { enabledAt: "2026-03-17T09:00:00Z" } });
    if (action === "set_ready") setPr({ draft: true });
    if (action === "reopen") setPr({ state: "closed" });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const approve = vi.fn().mockResolvedValue({
      state: "APPROVED",
      commit_id: "head-1",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    });
    manager.submitPullRequestReview = approve as unknown as never;
    const merge = vi.fn().mockImplementation(async (_c, _t, _o, _r, _n, _sha, method) => {
      setPr({ merged_at: "2026-03-17T09:00:00Z", state: "closed" });
      expect(method).toBe("squash");
      return { merged: true, message: "merged" };
    });
    const setState = vi.fn().mockImplementation(async (_c, _t, _o, _r, _n, state) => {
      setPr({ state });
      return { number: 42, base: { repo: { full_name: "acme/web" } }, state };
    });
    const setDraft = vi.fn().mockImplementation(async (_c, _t, _id, draft) => {
      setPr({ draft });
      return {
        [draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview"]: {
          pullRequest: { id: "node-42", isDraft: draft },
        },
      };
    });
    const setAutoMerge = vi.fn().mockImplementation(async (_c, _t, _id, enabled, _method, _expectedHead) => {
      setDetails({ autoMergeRequest: enabled ? { enabledAt: "2026-03-17T10:00:00Z", mergeMethod: "SQUASH" } : null });
      return {
        [enabled ? "enablePullRequestAutoMerge" : "disablePullRequestAutoMerge"]: {
          pullRequest: {
            id: "node-42",
            autoMergeRequest: enabled ? { enabledAt: "2026-03-17T10:00:00Z", mergeMethod: "SQUASH" } : null,
          },
        },
      };
    });
    manager.api.mergePullRequest = merge;
    manager.api.updatePullRequestState = setState;
    manager.api.setPullRequestDraft = setDraft;
    manager.api.setPullRequestAutoMerge = setAutoMerge;

    const outcome = await manager.executePullRequestAction({
      prKey,
      action,
      options: { mergeMethod: "squash" },
      expectedSnapshot,
    });

    expect(outcome.status).toBe("completed");
    if (expected === "APPROVED")
      expect(approve).toHaveBeenCalledWith({
        prKey,
        event: "APPROVE",
        commitId: "head-1",
        expectedBaseSha: "base-1",
        expectedIdentity: {
          nodeId: "node-42",
          restId: expectedSnapshot.githubRestId,
          revision: { source: expectedSnapshot.source, target: expectedSnapshot.target },
        },
        assertActionCurrent: expect.any(Function),
      });
    if (expected === "MERGED")
      expect(merge).toHaveBeenCalledWith(
        expect.anything(),
        "token",
        "acme",
        "web",
        42,
        "head-1",
        "squash",
        expect.any(AbortSignal),
      );
    if (expected === "AUTO_ON" || expected === "AUTO_OFF") {
      expect(setAutoMerge).toHaveBeenCalledWith(
        expect.anything(),
        "token",
        "node-42",
        expected === "AUTO_ON",
        "squash",
        "head-1",
        expect.any(AbortSignal),
      );
    }
    if (expected === "DRAFT" || expected === "READY")
      expect(setDraft).toHaveBeenCalledWith(
        expect.anything(),
        "token",
        "node-42",
        expected === "DRAFT",
        expect.any(AbortSignal),
      );
    if (expected === "CLOSED" || expected === "OPEN")
      expect(setState).toHaveBeenCalledWith(
        expect.anything(),
        "token",
        "acme",
        "web",
        42,
        expected === "CLOSED" ? "closed" : "open",
        expect.any(AbortSignal),
      );
  });

  test.each([
    ["head", (pr: MockPullRequest) => ({ ...pr, head: { ...pr.head, sha: "head-2" } })],
    ["target ref", (pr: MockPullRequest) => ({ ...pr, base: { ...pr.base, ref: "release" } })],
    ["draft state", (pr: MockPullRequest) => ({ ...pr, draft: true })],
    ["title", (pr: MockPullRequest) => ({ ...pr, title: "Changed title" })],
  ])("blocks an action when the fresh %s pin changed", async (_name, mutate) => {
    const { manager, prKey, setPr } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const current = await (
      manager.api as unknown as { getPullRequest: (...args: unknown[]) => Promise<MockPullRequest> }
    ).getPullRequest(connection, "token", "acme", "web", 42);
    setPr(mutate(current));
    const mutation = vi.fn();
    manager.api.updatePullRequestState = mutation;

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(mutation).not.toHaveBeenCalled();
  });

  test.each(["auto-merge state", "auto-merge method", "checks", "reviews"])(
    "blocks an action when the fresh %s pin changed",
    async (changed) => {
      const { manager, prKey, setDetails, setCheckRuns, setReviews } = createManager();
      const enabledAt = "2026-03-17T10:00:00Z";
      if (changed === "auto-merge method") setDetails({ autoMergeRequest: { enabledAt, mergeMethod: "MERGE" } });
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      if (changed === "auto-merge method") setDetails({ autoMergeRequest: { enabledAt, mergeMethod: "SQUASH" } });
      if (changed === "auto-merge state") setDetails({ autoMergeRequest: { enabledAt: "2026-03-17T10:00:00Z" } });
      if (changed === "checks") setCheckRuns([{ name: "New check", status: "queued", conclusion: null }]);
      if (changed === "reviews") setReviews([{ user: { login: "new-reviewer" }, state: "CHANGES_REQUESTED" }]);
      const mutation = vi.fn();
      manager.api.updatePullRequestState = mutation;

      await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
        "Pull request changed since the action was proposed",
      );
      expect(mutation).not.toHaveBeenCalled();
    },
  );

  test("normalizes mixed check conclusions without hiding failures or unknown results", async () => {
    const { manager, prKey, setCheckRuns, setStatuses } = createManager();
    setCheckRuns([
      { name: "Required", status: "completed", conclusion: "action_required" },
      { name: "Optional", status: "completed", conclusion: "neutral" },
      { name: "Running", status: "in_progress", conclusion: null },
      { name: "Unrecognized", status: "completed", conclusion: "none" },
    ]);
    setStatuses([
      { context: "Legacy", state: "error" },
      { context: "Mystery", state: "unknown" },
    ]);

    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });

    expect(snapshot.checks).toMatchObject({ state: "failure", total: 6, successful: 1, failed: 2, pending: 1 });
    expect(snapshot.checks.items.map((item) => item.state)).toContain("unknown");
  });

  test("keeps the PR snapshot available but withholds merge when a check list is incomplete", async () => {
    const { manager, prKey, setDetails, setCheckRuns } = createManager();
    setDetails({ mergeStateStatus: "CLEAN", viewerCanClose: true });
    setCheckRuns([{ name: "Build", status: "completed", conclusion: "success" }]);
    manager.api.getCombinedStatus = vi.fn().mockRejectedValue(new Error("Incomplete commit status list"));
    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(snapshot.checks.state).toBe("unknown");
    expect(snapshot.checks.items).toMatchObject([{ name: "Build", state: "success" }]);
    expect(snapshot.mergeReadiness.state).toBe("unknown");
    expect(snapshot.supportedActions).toContain("close");
    expect(snapshot.supportedActions).not.toContain("merge");
    expect(snapshot.supportedActions).not.toContain("enqueue_merge");
  });

  test.each([
    ["DIRTY", "APPROVED", "blocked"],
    ["BLOCKED", "APPROVED", "blocked"],
    ["BEHIND", "APPROVED", "pending"],
    ["CLEAN", "REVIEW_REQUIRED", "pending"],
    ["UNKNOWN", "APPROVED", "unknown"],
  ])("derives merge readiness from GitHub merge state %s / %s", async (mergeStateStatus, reviewDecision, readiness) => {
    const { manager, prKey, setDetails } = createManager();
    setDetails({ autoMergeRequest: null, mergeStateStatus, reviewDecision });

    const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });

    expect(snapshot.mergeReadiness.state).toBe(readiness);
    expect(snapshot.supportedActions.includes("merge")).toBe(readiness === "ready");
    expect(snapshot.supportedActions).toContain("enable_auto_merge");
  });

  test("can reopen a closed PR from its tracked identity after inbox removal", async () => {
    const { manager, prKey, setPr } = createManager({ tracked: true });
    setPr({ state: "closed" });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const update = vi.fn().mockImplementation(async (_c, _t, _o, _r, _n, state) => {
      setPr({ state });
      return { state };
    });
    manager.api.updatePullRequestState = update;

    const outcome = await manager.executePullRequestAction({ prKey, action: "reopen", expectedSnapshot });

    expect(update).toHaveBeenCalled();
    expect(outcome.snapshot?.state).toBe("open");
  });

  test.each(["merge", "squash", "rebase"] as const)("passes %s through the GitHub merge API", async (mergeMethod) => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const merge = vi.fn().mockResolvedValue({ merged: true });
    manager.api.mergePullRequest = merge;

    await manager.executePullRequestAction({ prKey, action: "merge", options: { mergeMethod }, expectedSnapshot });

    expect(merge).toHaveBeenCalledWith(
      expect.anything(),
      "token",
      "acme",
      "web",
      42,
      "head-1",
      mergeMethod,
      expect.any(AbortSignal),
    );
  });

  test("does not report a false merge when GitHub returns merged=false", async () => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    manager.api.mergePullRequest = vi.fn().mockResolvedValue({ merged: false, message: "Head branch was modified" });

    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).rejects.toThrow(
      "Head branch was modified",
    );
  });

  test.each(["another pull request", "a changed head", "a changed base"] as const)(
    "blocks a draft mutation when final verification returns %s",
    async (change) => {
      const { manager, prKey, getPullRequest } = createManager();
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const pr = await getPullRequest();
      const updated =
        change === "another pull request"
          ? { ...pr, number: 43, node_id: "node-43" }
          : change === "a changed head"
            ? { ...pr, head: { ...pr.head, sha: "new-head" } }
            : { ...pr, base: { ...pr.base, sha: "new-base" } };
      getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce(updated);
      const write = vi.fn();
      manager.api.setPullRequestDraft = write;

      await expect(manager.executePullRequestAction({ prKey, action: "set_draft", expectedSnapshot })).rejects.toThrow(
        "Pull request changed since the action was proposed",
      );
      expect(write).not.toHaveBeenCalled();
    },
  );

  test("blocks a draft mutation when the scope changes during final pull request verification", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const original = manager.getSnapshot();
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockImplementationOnce(async () => {
      manager.setSnapshot({
        ...original,
        connections: [{ ...connection, repositoryFilters: ["acme/other"] }],
      });
      return pr;
    });
    const write = vi.fn();
    manager.api.setPullRequestDraft = write;

    await expect(manager.executePullRequestAction({ prKey, action: "set_draft", expectedSnapshot })).rejects.toThrow(
      "The GitHub connection changed",
    );
    expect(write).not.toHaveBeenCalled();
  });

  test.each(["getPullRequestActionDetails", "getPullRequestMergeQueueState", "getStackMembership"] as const)(
    "reports revoked credentials from %s before returning pull request actions",
    async (operation) => {
      const { manager, prKey } = createManager();
      const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
      manager.api[operation] = vi.fn().mockRejectedValue(denied);
      const record = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);
      await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toBe(denied);
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
    },
  );

  test("discards pull request actions when the connection scope changes during capability lookup", async () => {
    const { manager, prKey } = createManager();
    const original = manager.getSnapshot();
    manager.api.getPullRequestActionDetails = vi.fn(async () => {
      manager.setSnapshot({ ...original, connections: [{ ...connection, repositoryFilters: ["acme/other"] }] });
      return null;
    });
    await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
      "The GitHub connection changed while loading pull request actions",
    );
  });

  test("records HTTP 401 from a pull request lifecycle write for the active connection", async () => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    manager.api.updatePullRequestState = vi.fn().mockRejectedValue(denied);
    const record = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toBe(denied);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  });

  test.each([
    ["set_draft", "setPullRequestDraft"],
    ["close", "updatePullRequestState"],
    ["merge", "mergePullRequest"],
    ["approve", "submitReview"],
  ] as const)("does not send %s to a replacement pull request", async (action, operation) => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, node_id: "replacement" });
    const mutation = vi.fn();
    manager.api[operation] = mutation;

    await expect(manager.executePullRequestAction({ prKey, action, expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(mutation).not.toHaveBeenCalled();
  });

  test("keeps auto-merge unconfirmed when GitHub returns an invalid enable timestamp", async () => {
    const { manager, prKey, setDetails } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const autoMergeRequest = { enabledAt: "invalid" };
    manager.api.setPullRequestAutoMerge = vi.fn(async () => {
      setDetails({ autoMergeRequest });
      return { enablePullRequestAutoMerge: { pullRequest: { id: "node-42", autoMergeRequest } } };
    });

    await expect(
      manager.executePullRequestAction({ prKey, action: "enable_auto_merge", expectedSnapshot }),
    ).resolves.toMatchObject({ status: "accepted", snapshot: { autoMerge: null } });
  });

  test.each(["set_draft", "enable_auto_merge"] as const)(
    "verifies %s after the mutation response is lost",
    async (action) => {
      const { manager, prKey, setPr, setDetails } = createManager();
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const mutation = vi.fn(async () => {
        if (action === "set_draft") setPr({ draft: true });
        else setDetails({ autoMergeRequest: { enabledAt: "2026-03-17T09:00:00Z", mergeMethod: "SQUASH" } });
        throw new Error("Connection reset after sending mutation");
      });
      if (action === "set_draft") manager.api.setPullRequestDraft = mutation;
      else manager.api.setPullRequestAutoMerge = mutation;
      await expect(
        manager.executePullRequestAction({ prKey, action, expectedSnapshot, options: { mergeMethod: "squash" } }),
      ).resolves.toMatchObject({
        status: "completed",
      });
      expect(mutation).toHaveBeenCalledOnce();
    },
  );

  test("keeps a lost auto-merge request unconfirmed when the observed merge method differs", async () => {
    const { manager, prKey, setDetails } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const mutation = vi.fn(async () => {
      setDetails({ autoMergeRequest: { enabledAt: "2026-03-17T09:00:00Z", mergeMethod: "MERGE" } });
      throw new Error("Response lost");
    });
    manager.api.setPullRequestAutoMerge = mutation;

    await expect(
      manager.executePullRequestAction({
        prKey,
        action: "enable_auto_merge",
        expectedSnapshot,
        options: { mergeMethod: "squash" },
      }),
    ).resolves.toMatchObject({ status: "accepted", snapshot: { autoMerge: true } });
    expect(mutation).toHaveBeenCalledOnce();
  });

  test("accepts a source repository case change in the final PR action read", async () => {
    const { manager, prKey, getPullRequest, setPr } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({
      ...pr,
      head: { ...pr.head, repo: { full_name: "Fork/Web" } },
    });
    const mutation = vi.fn(async () => {
      setPr({ draft: true });
      return { convertPullRequestToDraft: { pullRequest: { id: "node-42", isDraft: true } } };
    });
    manager.api.setPullRequestDraft = mutation;

    await expect(
      manager.executePullRequestAction({ prKey, action: "set_draft", expectedSnapshot }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(mutation).toHaveBeenCalledOnce();
  });

  test("does not confirm a GraphQL draft mutation from another pull request's receipt", async () => {
    const { manager, prKey } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const mutation = vi.fn().mockResolvedValue({
      convertPullRequestToDraft: { pullRequest: { id: "node-43", isDraft: true } },
    });
    manager.api.setPullRequestDraft = mutation;

    await expect(
      manager.executePullRequestAction({ prKey, action: "set_draft", expectedSnapshot }),
    ).resolves.toMatchObject({
      status: "accepted",
      snapshot: { isDraft: false },
    });
    expect(mutation).toHaveBeenCalledOnce();
  });

  test("does not confirm draft conversion after the base changes during the mutation", async () => {
    const { manager, prKey, getPullRequest, setPr } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    const mutation = vi.fn(async () => {
      setPr({ draft: true, base: { ...pr.base, sha: "moved" } });
      return { convertPullRequestToDraft: { pullRequest: { id: "node-42", isDraft: true } } };
    });
    manager.api.setPullRequestDraft = mutation;

    await expect(
      manager.executePullRequestAction({ prKey, action: "set_draft", expectedSnapshot }),
    ).resolves.toMatchObject({
      status: "accepted",
    });
    expect(mutation).toHaveBeenCalledOnce();
  });

  test("rejects a node replacement since a proposal even when the local summary lacks the ID", async () => {
    const { manager, prKey, setPr, setDetails } = createManager({ legacySummary: true });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.githubNodeId).toBe("node-42");
    setPr({ node_id: "replacement" });
    setDetails({ id: "replacement" });
    const update = vi.fn();
    manager.api.updatePullRequestState = update;

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(update).not.toHaveBeenCalled();
  });

  test("does not mutate the PR when the final identity check finishes after its deadline", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    const deadline = new AbortController();
    getPullRequest.mockResolvedValueOnce(pr).mockImplementationOnce(async () => {
      deadline.abort(new Error("Final identity check expired"));
      return pr;
    });
    const update = vi.fn();
    manager.api.updatePullRequestState = update;
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 6000 ? deadline.signal : originalTimeout(ms)));
    try {
      await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
        "Final identity check expired",
      );
      expect(update).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  test("rejects a repository identity replacement with unchanged branches and revisions", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const pr = await getPullRequest();
    const identified = { ...pr, base: { ...pr.base, repo: { ...pr.base.repo, id: 700 } } };
    getPullRequest.mockResolvedValueOnce(identified);
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.target.repositoryId).toBe(700);
    const replacement = { ...identified, base: { ...identified.base, repo: { ...identified.base.repo, id: 701 } } };
    getPullRequest.mockResolvedValueOnce(identified).mockResolvedValueOnce(replacement);
    const update = vi.fn();
    manager.api.updatePullRequestState = update;
    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(update).not.toHaveBeenCalled();
  });

  test("rejects a REST identity replacement between action inspection and write", async () => {
    const { manager, prKey, getPullRequest, setPr } = createManager({ legacySummary: true });
    setPr({ id: 700 });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    expect(expectedSnapshot.githubRestId).toBe(700);
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, id: 701 });
    const update = vi.fn();
    manager.api.updatePullRequestState = update;
    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(update).not.toHaveBeenCalled();
  });

  test("rejects a node replacement between action inspection and write on a legacy summary", async () => {
    const { manager, prKey, getPullRequest } = createManager({ legacySummary: true });
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce({ ...pr, node_id: "replacement" });
    const update = vi.fn();
    manager.api.updatePullRequestState = update;

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).rejects.toThrow(
      "Pull request changed since the action was proposed",
    );
    expect(update).not.toHaveBeenCalled();
  });

  test.each([{ number: 43 }, { node_id: "replacement" }, { node_id: undefined }])(
    "does not confirm closure without a verified pull request identity (%o)",
    async (identity) => {
      const { manager, prKey, getPullRequest } = createManager({ legacySummary: true });
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const pr = await getPullRequest();
      const otherPr = { ...pr, ...identity, state: "closed" };
      getPullRequest.mockResolvedValueOnce(pr).mockResolvedValueOnce(pr).mockResolvedValueOnce(otherPr);
      const mutation = vi.fn().mockResolvedValue(otherPr);
      manager.api.updatePullRequestState = mutation;

      const result = await manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot });
      expect(result.status).toBe("accepted");
      expect(result.snapshot).toBeUndefined();
      expect(mutation).toHaveBeenCalledOnce();
    },
  );

  test("does not confirm a lost close response from conflicting merge state", async () => {
    const { manager, prKey, setPr } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const mutation = vi.fn(async () => {
      setPr({ state: "closed", merged: true, merged_at: "invalid" });
      throw new Error("Response lost");
    });
    manager.api.updatePullRequestState = mutation;

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).resolves.toMatchObject(
      {
        status: "accepted",
        warning: "The follow-up refresh failed.",
      },
    );
    expect(mutation).toHaveBeenCalledOnce();
  });

  test.each(["head", "base"] as const)(
    "does not confirm closure from a receipt with another %s repository",
    async (side) => {
      const { manager, prKey, getPullRequest } = createManager();
      const pr = await getPullRequest();
      const identified = { ...pr, [side]: { ...pr[side], repo: { ...pr[side].repo, id: 700 } } };
      getPullRequest.mockResolvedValue(identified);
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const mutation = vi.fn().mockResolvedValue({
        ...identified,
        [side]: { ...identified[side], repo: { ...identified[side].repo, id: 701 } },
        state: "closed",
      });
      manager.api.updatePullRequestState = mutation;
      await expect(
        manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot }),
      ).resolves.toMatchObject({
        status: "accepted",
        snapshot: { state: "open" },
      });
      expect(mutation).toHaveBeenCalledOnce();
    },
  );

  test.each([
    { lost: true, sameHead: true },
    { lost: true, sameHead: false },
    { lost: false, sameHead: true },
    { lost: false, sameHead: false },
  ])("verifies merge against the original head (lost=$lost, unchanged=$sameHead)", async ({ lost, sameHead }) => {
    const { manager, prKey, setPr, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    const merge = vi.fn(async () => {
      setPr({
        state: "closed",
        merged_at: "2026-03-17T09:00:00Z",
        head: { ...pr.head, sha: sameHead ? pr.head.sha : "other-head" },
        base: { ...pr.base, sha: "advanced-base" },
      });
      if (lost) throw new Error("Connection reset after sending merge");
      return { merged: true };
    });
    manager.api.mergePullRequest = merge;
    await expect(manager.executePullRequestAction({ prKey, action: "merge", expectedSnapshot })).resolves.toMatchObject(
      {
        status: sameHead ? "completed" : "accepted",
        snapshot: { state: "merged" },
      },
    );
    expect(merge).toHaveBeenCalledOnce();
  });

  test.each(["head", "base"] as const)("does not confirm closure from a receipt with changed %s SHA", async (side) => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    const mutation = vi.fn().mockResolvedValue({ ...pr, [side]: { ...pr[side], sha: "moved" }, state: "closed" });
    manager.api.updatePullRequestState = mutation;

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).resolves.toMatchObject(
      {
        status: "accepted",
        snapshot: { state: "open" },
      },
    );
    expect(mutation).toHaveBeenCalledOnce();
  });

  test.each([true, false])(
    "verifies a lost closure response against the original base (unchanged=%s)",
    async (sameBase) => {
      const { manager, prKey, setPr, getPullRequest } = createManager();
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const pr = await getPullRequest();
      const mutation = vi.fn(async () => {
        setPr({ state: "closed", base: { ...pr.base, sha: sameBase ? pr.base.sha : "other-base" } });
        throw new Error("Connection reset after sending PATCH");
      });
      manager.api.updatePullRequestState = mutation;
      await expect(
        manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot }),
      ).resolves.toMatchObject({
        status: sameBase ? "completed" : "accepted",
        snapshot: { state: "closed" },
      });
      expect(mutation).toHaveBeenCalledOnce();
    },
  );

  test("does not confirm closure from an unverified receipt after the pull request is retargeted", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    getPullRequest
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce({
        ...pr,
        state: "closed",
        base: { ...pr.base, ref: "release" },
      });
    manager.api.updatePullRequestState = vi.fn().mockResolvedValue({});

    await expect(manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot })).resolves.toMatchObject(
      {
        status: "accepted",
        message: "GitHub did not confirm the resulting state. Check the pull request before retrying.",
        snapshot: { state: "closed", target: { branch: "release" } },
      },
    );
  });

  test("discards action details when the current snapshot changes PR identity during review loading", async () => {
    const { manager, prKey } = createManager();
    const original = manager.getSnapshot();
    manager.api.listReviews = vi.fn(async () => {
      const current = original.pullRequests[prKey];
      manager.setSnapshot({
        ...original,
        pullRequests: {
          ...original.pullRequests,
          [prKey]: {
            ...current,
            pullRequest: { ...(current.pullRequest as Record<string, unknown>), nodeId: "replacement-node" },
          },
        },
      });
      return [];
    });

    await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
      "The GitHub pull request identity changed",
    );
  });

  test.each(["close", "set_draft"] as const)(
    "rejects %s confirmation after a repository identity change",
    async (action) => {
      const { manager, prKey, getPullRequest } = createManager();
      const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
      const original = await getPullRequest();
      const verifiedRepository = { ...original.base.repo, id: 501 };
      const replacementRepository = { ...verifiedRepository, id: 502 };
      const before = { ...original, base: { ...original.base, repo: verifiedRepository } };
      const wrongReceipt = {
        ...original,
        ...(action === "close" ? { state: "closed" } : { draft: true }),
        base: { ...original.base, repo: replacementRepository },
      };
      getPullRequest.mockResolvedValueOnce(original).mockResolvedValueOnce(before).mockResolvedValueOnce(wrongReceipt);
      const write = vi.fn().mockResolvedValue(wrongReceipt);
      if (action === "close") manager.api.updatePullRequestState = write;
      else manager.api.setPullRequestDraft = write;

      const outcome = await manager.executePullRequestAction({ prKey, action, expectedSnapshot });
      expect(outcome).toMatchObject({ status: "accepted", warning: "The follow-up refresh failed." });
      expect(outcome.snapshot).toBeUndefined();
      expect(write).toHaveBeenCalledOnce();
    },
  );

  test("keeps a confirmed receipt and skips the refresh after the connection changes", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const original = manager.getSnapshot();
    const pr = await getPullRequest();
    getPullRequest.mockClear();
    manager.api.updatePullRequestState = vi.fn(async () => {
      manager.setSnapshot({ ...original, connections: [{ ...connection, hostUrl: "https://ghe.example" }] });
      return { ...pr, state: "closed" };
    });

    const outcome = await manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot });
    expect(outcome).toMatchObject({ status: "completed", warning: "The follow-up refresh failed." });
    expect(outcome.snapshot).toBeUndefined();
    expect(getPullRequest).toHaveBeenCalledTimes(2);
  });

  test("does not retry a mutation when the follow-up snapshot fails", async () => {
    const { manager, prKey, getPullRequest } = createManager();
    const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
    const pr = await getPullRequest();
    const update = vi.fn().mockResolvedValue({ ...pr, state: "closed" });
    manager.api.updatePullRequestState = update;
    getPullRequest
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce(pr)
      .mockRejectedValueOnce(new Error("refresh failed"));

    const outcome = await manager.executePullRequestAction({ prKey, action: "close", expectedSnapshot });

    expect(update).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe("completed");
    expect(outcome.warning).toContain("follow-up refresh failed");
  });
});

describe("GitHub manager entry points refuse a GitLab prKey", () => {
  const GITLAB_KEY = "gl-conn:42:7";
  test.each([
    ["comment", (m: GitHubManager) => m.addPullRequestComment({ prKey: GITLAB_KEY, body: "x" })],
    ["review", (m: GitHubManager) => m.submitPullRequestReview({ prKey: GITLAB_KEY, event: "APPROVE" } as never)],
    ["rerun", (m: GitHubManager) => m.rerunCheck(GITLAB_KEY, {} as never)],
    ["detail", (m: GitHubManager) => m.ensurePullRequestDetail(GITLAB_KEY)],
    ["action snapshot", (m: GitHubManager) => m.getPullRequestActionSnapshot(GITLAB_KEY, { fresh: true })],
    [
      "action",
      (m: GitHubManager) =>
        m.executePullRequestAction({ prKey: GITLAB_KEY, action: "approve", expectedSnapshot: {} } as never),
    ],
    ["open", (m: GitHubManager) => m.openReviewWorkspace({ prKey: GITLAB_KEY } as never)],
  ])("%s", async (_name, call) => {
    const { manager } = createManager();
    await expect(call(manager)).rejects.toThrow("Tento klient nezná GitLab, aktualizuj ho");
  });
});

test("uses a GitHub check suite only when GitHub links it to the current PR head", async ({ onTestFinished }) => {
  const temp = await mkdtemp(join(tmpdir(), "strideterm-check-rerun-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "review.json");
  const { manager, prKey, setCheckRuns, setPr, getPullRequest } = createManager();
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  manager.setSnapshot({
    ...manager.getSnapshot(),
    pullRequests: {
      [prKey]: {
        prKey,
        connectionId: connection.id,
        repository: { owner: "acme", name: "web" },
        pullRequest: {
          number: 42,
          headSha: "head-1",
          targetCommitId: "base-1",
          nodeId: "node-42",
          sourceRefName: "feature",
          targetRefName: "refs/heads/main",
        },
      },
    },
  } as unknown as never);
  const rerun = vi.fn().mockResolvedValue(null);
  manager.api.rerunCheckSuite = rerun;
  manager.ensurePullRequestDetail = vi.fn().mockResolvedValue({});
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);

  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedHeadSha: "previous-head",
    }),
  ).rejects.toThrow("The confirmed revision changed");
  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedHeadSha: "head-1",
      expectedBaseSha: "previous-base",
    }),
  ).rejects.toThrow("The confirmed base revision changed");

  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedPullRequestNodeId: "another-node",
    }),
  ).rejects.toThrow("The confirmed pull request identity changed");
  expect(rerun).not.toHaveBeenCalled();

  const originalRepositorySnapshot = manager.getSnapshot();
  const originalPrSummary = originalRepositorySnapshot.pullRequests[prKey];
  manager.setSnapshot({
    ...originalRepositorySnapshot,
    pullRequests: {
      ...originalRepositorySnapshot.pullRequests,
      [prKey]: { ...originalPrSummary, repository: { owner: "acme", name: "web", id: "501" } },
    },
  });
  const originalPr = await getPullRequest();
  const replacedBaseRepository = { ...originalPr.base.repo, id: 502 };
  getPullRequest.mockResolvedValueOnce({ ...originalPr, base: { ...originalPr.base, repo: replacedBaseRepository } });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The confirmed GitHub repository changed",
  );
  await expect(manager.getCheckDetail(prKey, 8, "head-1", false)).rejects.toThrow(
    "The pull request or GitHub connection changed",
  );
  await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
    "The GitHub repository identity changed",
  );
  expect(rerun).not.toHaveBeenCalled();
  manager.setSnapshot(originalRepositorySnapshot);

  manager.setSnapshot({
    ...originalRepositorySnapshot,
    pullRequests: {
      ...originalRepositorySnapshot.pullRequests,
      [prKey]: { ...originalPrSummary, sourceRepository: { id: "501", fullName: "fork/web" } },
    },
  });
  const replacedFork = { id: 502, full_name: "fork/web" };
  getPullRequest.mockResolvedValueOnce({ ...originalPr, head: { ...originalPr.head, repo: replacedFork } });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The pull request source changed",
  );
  await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
    "The GitHub source repository identity changed",
  );
  await expect(manager.getCheckDetail(prKey, 8, "head-1", false)).rejects.toThrow(
    "The pull request or GitHub connection changed",
  );
  expect(rerun).not.toHaveBeenCalled();
  manager.setSnapshot(originalRepositorySnapshot);

  const verifiedRun = { id: 8, head_sha: "head-1", check_suite: { id: 98 } };
  for (const conflict of [
    { ...verifiedRun, head_sha: "other-head" },
    { ...verifiedRun, check_suite: { id: 99 } },
    { ...verifiedRun, check_suite: { id: 98, head_sha: "other-head" } },
  ]) {
    setCheckRuns([verifiedRun, conflict]);
    await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
      "could not be verified",
    );
    expect(rerun).not.toHaveBeenCalled();
  }
  for (const invalidSuite of ["098", 0, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: invalidSuite }),
    ).rejects.toThrow("Refresh the GitHub pull request");
  }
  const inexactRunId = Number.MAX_SAFE_INTEGER + 1;
  setCheckRuns([{ ...verifiedRun, id: inexactRunId }]);
  await expect(
    manager.rerunCheck(prKey, {
      id: `check:${inexactRunId}`,
      kind: "check",
      checkSuiteId: 98,
    }),
  ).rejects.toThrow("could not be verified");
  expect(rerun).not.toHaveBeenCalled();
  setCheckRuns([verifiedRun, verifiedRun]);
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "could not be verified",
  );
  expect(rerun).not.toHaveBeenCalled();
  setPr({ node_id: "replacement" });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "GitHub did not return this pull request.",
  );
  expect(rerun).not.toHaveBeenCalled();
  setPr({ node_id: "node-42" });
  setCheckRuns([verifiedRun]);

  await manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 });
  expect(rerun).toHaveBeenCalledWith(
    expect.objectContaining({ id: connection.id }),
    "token",
    "acme",
    "web",
    "98",
    expect.any(AbortSignal),
  );

  let release!: () => void;
  rerun.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const pending = manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 });
  await vi.waitFor(() => expect(rerun).toHaveBeenCalledTimes(2));
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "already in progress",
  );
  const renamedPrKey = createPullRequestKey(connection.id, "acme", "renamed", 42);
  manager.seedPullRequestSummary(renamedPrKey, {
    connectionId: connection.id,
    repository: { owner: "acme", name: "renamed" },
    pullRequest: { number: 42, nodeId: "node-42", headSha: "head-1" },
  });
  await expect(manager.rerunCheck(renamedPrKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "already in progress",
  );
  expect(rerun).toHaveBeenCalledTimes(2);
  release();
  await pending;

  const warn = vi.spyOn(manager.log, "warn").mockImplementation(() => {});
  manager.ensurePullRequestDetail = vi.fn().mockRejectedValue(new Error("refresh failed"));
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).resolves.toMatchObject({
    prKey,
  });
  expect(rerun).toHaveBeenCalledTimes(3);
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith("GitHub accepted the check rerun but the follow-up refresh failed", {
      prKey,
      err: "refresh failed",
    }),
  );
  warn.mockRestore();

  // The follow-up refresh is background work: the rerun answers without waiting for it.
  const neverSettles = vi.fn(() => new Promise<Record<string, unknown>>(() => {}));
  manager.ensurePullRequestDetail = neverSettles;
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).resolves.toMatchObject({
    prKey,
  });
  expect(neverSettles).toHaveBeenCalledWith(prKey, { force: true });
  expect(rerun).toHaveBeenCalledTimes(4);

  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    setPr({ head: { sha: "new-head", ref: "feature", repo: { full_name: "fork/web" } } });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The pull request head changed",
  );
  expect(rerun).toHaveBeenCalledTimes(4);

  setPr({ head: { sha: "head-1", ref: "feature", repo: { id: 21, full_name: "fork/web" } } });
  const check = { id: "check:8", kind: "check", checkSuiteId: 98 };
  await expect(manager.rerunCheck(prKey, check, "another-profile")).rejects.toThrow("Cross-profile refused");
  await expect(manager.rerunCheck(prKey, { ...check, expectedConnectionId: "another-account" })).rejects.toThrow(
    "The GitHub connection changed",
  );
  await expect(
    manager.rerunCheck(prKey, { ...check, expectedConnectionRevision: Number.MAX_SAFE_INTEGER }),
  ).rejects.toThrow("The GitHub connection changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  const { base } = await getPullRequest();
  setPr({ base: { ...base, ref: "retargeted" } });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  setPr({ base: { ...base, sha: "stale-base" } });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  setPr({ base });
  for (const change of [{ sha: "other-base" }, { ref: "release" }]) {
    (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      setPr({ base: { ...base, ...change } });
      return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
    });
    await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
    expect(rerun).toHaveBeenCalledTimes(4);
    setPr({ base });
  }
  const { head } = await getPullRequest();
  for (const change of [
    { ref: "other-feature" },
    { repo: { id: 21, full_name: "other/web" } },
    { repo: { id: 22, full_name: "fork/web" } },
  ]) {
    (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      setPr({ head: { ...head, ...change } });
      return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
    });
    await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request source changed");
    expect(rerun).toHaveBeenCalledTimes(4);
    setPr({ head });
  }
  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    setPr({ number: 43 });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("GitHub did not return this pull request.");
  setPr({ number: 42 });
  const original = manager.getSnapshot();
  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    manager.setSnapshot({
      ...original,
      connections: [{ ...connection, repositoryFilters: ["acme/other"] }],
    });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The GitHub connection changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  manager.setSnapshot(original);

  const reboundCheck = { ...check, requestId: "c180c707-1744-481e-9383-1d946a348919" };
  const writeReboundReceipt = manager.reviewStore.recordGitHubCheckRerun;
  const reboundReceiptSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await writeReboundReceipt(id, value);
      setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 99 } }]);
    });
  await expect(manager.rerunCheck(prKey, reboundCheck)).rejects.toThrow("could not be verified");
  expect(manager.reviewStore.getGitHubCheckRerun(reboundCheck.requestId)).toMatchObject({ status: "rejected" });
  expect(rerun).toHaveBeenCalledTimes(4);
  reboundReceiptSpy.mockRestore();
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);

  const staleCheck = { ...check, requestId: "5287e9bc-f212-4126-b449-f9fb38adc12c" };
  const writeReceipt = manager.reviewStore.recordGitHubCheckRerun;
  const receiptSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await writeReceipt(id, value);
      setPr({ head: { sha: "new-head", ref: "feature", repo: { full_name: "fork/web" } } });
    });
  await expect(manager.rerunCheck(prKey, staleCheck)).rejects.toThrow("The pull request head changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  receiptSpy.mockRestore();
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  expect(manager.reviewStore.getGitHubCheckRerun(staleCheck.requestId)).toMatchObject({ status: "rejected" });
  setPr({ head: { sha: "head-1", ref: "feature", repo: { full_name: "fork/web" } } });

  const replacedPr = { ...check, requestId: "8a886995-5630-4c12-97e8-a3ff3ce2bc24" };
  setPr({ id: 700 });
  const persistReplacement = manager.reviewStore.recordGitHubCheckRerun;
  const replacementSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await persistReplacement(id, value);
      setPr({ id: 701 });
    });
  await expect(manager.rerunCheck(prKey, replacedPr)).rejects.toThrow("The GitHub pull request identity changed");
  expect(manager.reviewStore.getGitHubCheckRerun(replacedPr.requestId)).toMatchObject({ status: "rejected" });
  expect(rerun).toHaveBeenCalledTimes(4);
  replacementSpy.mockRestore();

  const snapshotBeforeWrite = manager.getSnapshot();
  for (const { requestId, revision, message } of [
    {
      requestId: "2f78bb24-b17b-4cea-bdb4-11c68db52a41",
      revision: { restId: 702 },
      message: "The GitHub pull request identity changed",
    },
    {
      requestId: "4f78bb24-b17b-4cea-bdb4-11c68db52a41",
      revision: { targetCommitId: "updated-base" },
      message: "The pull request base changed",
    },
  ]) {
    const snapshotSpy = vi
      .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
      .mockImplementationOnce(async (id, value) => {
        await persistReplacement(id, value);
        const summary = snapshotBeforeWrite.pullRequests[prKey];
        manager.setSnapshot({
          ...snapshotBeforeWrite,
          pullRequests: {
            ...snapshotBeforeWrite.pullRequests,
            [prKey]: { ...summary, pullRequest: { ...(summary.pullRequest as Record<string, unknown>), ...revision } },
          },
        });
      });
    try {
      await expect(manager.rerunCheck(prKey, { ...check, requestId })).rejects.toThrow(message);
      expect(manager.reviewStore.getGitHubCheckRerun(requestId)).toMatchObject({ status: "rejected" });
      expect(rerun).toHaveBeenCalledTimes(4);
    } finally {
      snapshotSpy.mockRestore();
      manager.setSnapshot(snapshotBeforeWrite);
    }
  }

  const acceptedCheck = { ...check, requestId: "8c930d75-9b76-4044-9ac9-11465a3ef442" };
  await manager.rerunCheck(prKey, acceptedCheck);
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  await manager.rerunCheck(prKey, acceptedCheck);
  expect(rerun).toHaveBeenCalledTimes(5);
  await expect(manager.rerunCheck(prKey, { ...acceptedCheck, checkSuiteId: 99 })).rejects.toThrow("different target");
  const originalSummary = manager.getSnapshot();
  const acceptedSummary = originalSummary.pullRequests[prKey];
  manager.setSnapshot({
    ...originalSummary,
    pullRequests: {
      ...originalSummary.pullRequests,
      [prKey]: {
        ...acceptedSummary,
        pullRequest: { ...(acceptedSummary.pullRequest as Record<string, unknown>), nodeId: "replacement-node" },
      },
    },
  });
  await expect(manager.rerunCheck(prKey, acceptedCheck)).rejects.toThrow("different target");
  expect(rerun).toHaveBeenCalledTimes(5);
  manager.setSnapshot(originalSummary);

  const current = manager.getSnapshot();
  const summary = current.pullRequests[prKey];
  manager.setSnapshot({
    ...current,
    pullRequests: {
      ...current.pullRequests,
      [prKey]: { ...summary, pullRequest: { ...(summary.pullRequest as Record<string, unknown>), restId: 701 } },
    },
  });
  const pendingCheck = { ...check, requestId: "bf5130b1-a951-4738-bee0-57c4cf74f03c" };
  const transportError = new Error("Connection reset after sending POST");
  rerun.mockRejectedValueOnce(transportError);
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toMatchObject({
    message: expect.stringContaining("GitHub did not confirm the rerun"),
    cause: transportError,
  });
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  await expect(manager.rerunCheck(renamedPrKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  const restOnlyPrKey = createPullRequestKey(connection.id, "acme", "rest-only", 42);
  manager.seedPullRequestSummary(restOnlyPrKey, {
    connectionId: connection.id,
    repository: { owner: "acme", name: "rest-only" },
    pullRequest: { number: 42, restId: 701, headSha: "head-1" },
  });
  await expect(manager.rerunCheck(restOnlyPrKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  setCheckRuns([{ id: 9, head_sha: "head-1", check_suite: { id: 98 } }]);
  await expect(manager.rerunCheck(prKey, { ...check, id: "check:9" })).rejects.toThrow(
    "GitHub did not confirm the rerun",
  );
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);
  expect(rerun).toHaveBeenCalledTimes(6);

  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const recordFailure = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);
  rerun.mockRejectedValueOnce(denied);
  await expect(manager.rerunCheck(prKey, { ...check, verifiedPriorRerun: true })).rejects.toBe(denied);
  expect(recordFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  expect(rerun).toHaveBeenCalledTimes(7);

  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  const changedConnectionCheck = { ...check, requestId: "7b7ef094-0198-4ea6-9aa4-cfd99a44a402" };
  await expect(manager.rerunCheck(prKey, changedConnectionCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  expect(rerun).toHaveBeenCalledTimes(7);
  const refresh = vi.fn().mockResolvedValue({});
  manager.ensurePullRequestDetail = refresh;
  rerun.mockImplementationOnce(async () => {
    manager.setSnapshot({ ...original, connections: [{ ...connection, hostUrl: "https://ghe.example" }] });
  });
  await expect(manager.rerunCheck(prKey, { ...changedConnectionCheck, verifiedPriorRerun: true })).resolves.toEqual({
    prKey,
  });
  expect(manager.reviewStore.getGitHubCheckRerun(changedConnectionCheck.requestId)).toMatchObject({
    status: "accepted",
  });
  expect(refresh).not.toHaveBeenCalled();

  manager.setSnapshot(original);
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  const nextCheck = { ...check, requestId: "a0b7a89d-7fb7-447e-9af7-4e928f3a5f57" };
  await manager.rerunCheck(prKey, nextCheck);
  expect(rerun).toHaveBeenCalledTimes(9);
  expect(manager.reviewStore.getGitHubCheckRerun(nextCheck.requestId)).toMatchObject({ status: "accepted" });
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  expect(rerun).toHaveBeenCalledTimes(9);
});

test("refuses a stale token before starting authenticated write preparation", async () => {
  const { manager } = createManager();
  const prepare = vi.fn().mockResolvedValue("prepared");
  await expect(manager["withAuthenticatedWrite"](connection, "stale-token", prepare)).rejects.toThrow(
    "The GitHub connection changed while preparing the write.",
  );
  expect(prepare).not.toHaveBeenCalled();
  await expect(manager["withAuthenticatedWrite"](connection, "token", prepare)).resolves.toBe("prepared");
  expect(prepare).toHaveBeenCalledOnce();
});

test("loads bounded check results for the verified workspace pull request head", async () => {
  const { manager, setPr } = createManager();
  const sha = "a".repeat(40);
  setPr({ head: { sha, ref: "feature", repo: { full_name: "fork/web" } } });
  const readChecks = vi
    .fn()
    .mockResolvedValueOnce({
      checkRuns: [
        { id: 1, conclusion: "success" },
        { id: 2, status: "in_progress" },
      ],
      combinedStatus: { statuses: [{ id: 3, state: "failure" }] },
    })
    .mockResolvedValueOnce(null);
  manager.api.getFollowedCheckInputs = readChecks;
  const reference = "https://github.com/acme/web/pull/42";
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).resolves.toMatchObject({
    sourceRepository: "fork/web",
    sourceBranch: "feature",
    targetBranch: "main",
    checks: { passed: 1, failed: 1, pending: 1, incomplete: false },
  });
  expect(readChecks).toHaveBeenLastCalledWith(connection, "token", "acme", "web", sha, expect.any(AbortSignal));
  expect(manager.api.listReviews).not.toHaveBeenCalled();
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).resolves.toMatchObject({
    checks: { passed: 0, failed: 0, pending: 0, incomplete: true },
  });
  readChecks.mockImplementationOnce(async () => {
    setPr({ head: { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/web" } } });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  readChecks.mockImplementationOnce(async () => {
    setPr({ head: { sha: "b".repeat(40), ref: "replacement", repo: { full_name: "fork/web" } } });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  readChecks.mockImplementationOnce(async () => {
    setPr({ id: 701 });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  setPr({ number: 43 });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow("did not return");
  expect(readChecks).toHaveBeenCalledTimes(5);
});

test("reads a PR outside the inbox by explicit repository or matching GitHub URL", async () => {
  const { manager, prKey, setPr, getPullRequest } = createManager({ tracked: true });
  setPr({
    base: { sha: "base-1", ref: "main", repo: { full_name: "acme/web", name: "web", owner: { login: "acme" } } },
  });
  manager.api.listIssueComments = vi.fn().mockResolvedValue([]);
  manager.api.listReviewComments = vi.fn().mockResolvedValue([]);
  manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [], teams: [] });
  await expect(
    manager.findPullRequestByReference(connection, "token", "https://github.com/acme/web/pull/42", "", []),
  ).resolves.toMatchObject({ result: { prKey, number: 42, repository: "acme/web", sourceBranch: "feature" } });
  await expect(manager.findPullRequestByReference(connection, "token", "#42", "acme/web", [])).resolves.toMatchObject({
    result: { prKey, number: 42 },
  });
  await expect(
    manager.findPullRequestByReference(
      { ...connection, repositoryFilters: ["Acme/Web", "acme/web"] },
      "token",
      "#42",
      "",
      [],
    ),
  ).resolves.toMatchObject({ result: { prKey, number: 42, repository: "acme/web" } });

  getPullRequest.mockClear();
  for (const reference of [
    "https://other.example/acme/web/pull/42",
    "https://",
    "https://github.com/acme/web/issues/42",
  ]) {
    await expect(manager.findPullRequestByReference(connection, "token", reference, "", [])).rejects.toThrow(
      "selected GitHub host",
    );
  }
  expect(getPullRequest).not.toHaveBeenCalled();
});

test("binds a GitHub lookup diff to the verified head and base revisions", async () => {
  const { manager, setPr } = createManager({ tracked: true });
  manager.api.listIssueComments = vi.fn().mockResolvedValue([]);
  manager.api.listReviewComments = vi.fn().mockResolvedValue([]);
  manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [], teams: [] });
  const listFiles = vi.fn(async () => [{ filename: "src/app.ts", patch: "+new", additions: 1, deletions: 0 }]);
  manager.api.listPullRequestFiles = listFiles;
  const lookup = (diff?: Parameters<typeof manager.findPullRequestByReference>[5]) =>
    manager.findPullRequestByReference(connection, "token", "#42", "acme/web", [], diff);

  await expect(lookup()).resolves.toMatchObject({ result: { headSha: "head-1", baseSha: "base-1" } });
  await expect(lookup({ filePath: "src/app.ts", expectedHeadSha: "old-head" })).rejects.toThrow("revision changed");
  expect(listFiles).not.toHaveBeenCalled();

  const diff = { filePath: "src/app.ts", expectedHeadSha: "head-1", expectedBaseSha: "base-1" };
  await expect(lookup(diff)).resolves.toMatchObject({
    result: { patch: "+new", patchAdditions: 1, patchDeletions: 0 },
  });

  listFiles.mockImplementationOnce(async () => {
    setPr({ base: { sha: "base-2", ref: "main", repo: { full_name: "acme/web" } } });
    return [{ filename: "src/app.ts", patch: "+moved", additions: 1, deletions: 0 }];
  });
  await expect(lookup(diff)).rejects.toThrow("revision changed");
});
