import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createOperationRegistry } from "./operation-registry.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";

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
      // A phone is answered before GitHub is, and finds the outcome on the operation.
      const phoneRegistry = makeRegistry();
      const phone = makeHandlers(phoneRegistry);
      await expect(
        phone.runGitHubActionsCommand({ ...request, repository: "acme/other" }, "remote:phone", "mobile"),
      ).rejects.toThrow("outside");
      expect(prepareActionsCommand).not.toHaveBeenCalled();
      const phonePreview = await phone.runGitHubActionsCommand(request, "remote:phone", "mobile");
      if (phonePreview.kind !== "preview") throw new Error("Missing phone preview");
      let answer!: (result: { kind: "uncertain" }) => void;
      submit.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const accepted = await phone.runGitHubActionsCommand(
        { ...request, confirmation: phonePreview.confirmation },
        "remote:phone",
        "mobile",
      );
      const operationId = phoneRegistry.list("p1")[0]!.operationId;
      expect(accepted).toEqual({ kind: "pending", operationId });
      expect(phoneRegistry.list("p2")).toEqual([]);
      answer({ kind: "uncertain" });
      await phoneRegistry.waitForCompletion(operationId);
      expect(phoneRegistry.snapshot().lastResults).toEqual([
        expect.objectContaining({ operationId, profileId: "p1", result: { kind: "uncertain" } }),
      ]);
      const dispatch = { connectionId: request.connectionId, repository: request.repository, action: "dispatch" };
      await expect(
        phone.runGitHubActionsCommand(
          { ...dispatch, workflowId: 5, ref: "main", inputs: {} } as never,
          "remote:phone",
          "mobile",
        ),
      ).resolves.toMatchObject({ kind: "preview", target: { action: "dispatch" } });
      submit.mockClear();
      prepareActionsCommand.mockClear();
      await rm(dir, { recursive: true, force: true });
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
