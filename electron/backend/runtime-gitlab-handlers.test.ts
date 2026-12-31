import { describe, expect, test, vi } from "vitest";
import type { WorkspaceState } from "../shared/types/state.js";
import { createGitLabHandlers } from "./runtime-gitlab-handlers.js";
import { connectionSecretRef } from "./shared/connection-secret.js";

// The GitLab per-MR mutations mirror GitHub's: the runtime receives the caller's viewer id and refuses an MR outside
// that viewer's profile, so a remote client bound to profile B cannot comment on / resolve / decide a profile-A MR
// it sees in the global snapshot.
describe("GitLab per-MR mutations — cross-profile viewer guard", () => {
  const KEY = "gl-1:42:7";

  function makeHandlers(callerProfileId: string | null) {
    const gitlab = {
      markPullRequestSeen: vi.fn(async () => {}),
      addPullRequestComment: vi.fn(async () => ({ discussionId: "d", noteId: "n" })),
      updateThreadStatus: vi.fn(async () => ({ discussionId: "d", resolved: true })),
      setReviewDecision: vi.fn(async () => ({ decision: "approve", ok: true })),
      rerunCheck: vi.fn(async () => ({})),
      cancelCheck: vi.fn(async () => ({})),
    };
    const refreshGitLab = vi.fn(async () => {});
    const recordWorkspaceWork = vi.fn(async () => {});
    const getState = () => ({ workspaces: [{ id: "ws-review", profileId: "p1", review: { prKey: KEY } }] });
    const handlers = createGitLabHandlers({
      gitlab,
      refreshGitLab,
      getState,
      recordWorkspaceWork,
      broadcastState: vi.fn(),
      getPayload: () => ({ gitlab: { pullRequests: { [KEY]: { prKey: KEY, profileId: "p1" } } } }),
      getViewerProfileId: () => callerProfileId,
      getViewerActiveWorkspaceId: () => "",
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    return { handlers, gitlab, recordWorkspaceWork };
  }

  test("every mutation is refused from a different-profile window", async () => {
    const { handlers, gitlab } = makeHandlers("p2");
    const viewer = "remote:sess-b";
    await expect(handlers.markGitLabPullRequestSeen(KEY, viewer)).rejects.toThrow(/Cross-profile/);
    await expect(handlers.commentGitLabPullRequest({ kind: "general", prKey: KEY, body: "x" }, viewer)).rejects.toThrow(
      /Cross-profile/,
    );
    await expect(
      handlers.updateGitLabThreadStatus({ prKey: KEY, discussionId: "d", resolved: true }, viewer),
    ).rejects.toThrow(/Cross-profile/);
    await expect(
      handlers.setGitLabReviewDecision({ prKey: KEY, decision: "approve", expectedSha: "a" }, viewer),
    ).rejects.toThrow(/Cross-profile/);
    await expect(handlers.rerunGitLabCheck(KEY, {}, viewer)).rejects.toThrow(/Cross-profile/);
    await expect(handlers.cancelGitLabCheck(KEY, {}, viewer)).rejects.toThrow(/Cross-profile/);
    for (const fn of Object.values(gitlab)) expect(fn).not.toHaveBeenCalled();
  });

  test("allowed for the caller's own profile, passes it to the manager and credits the review workspace", async () => {
    const { handlers, gitlab, recordWorkspaceWork } = makeHandlers("p1");
    const viewer = "remote:sess-a";
    await handlers.markGitLabPullRequestSeen(KEY, viewer);
    await handlers.commentGitLabPullRequest({ kind: "general", prKey: KEY, body: "x" }, viewer);
    await handlers.updateGitLabThreadStatus({ prKey: KEY, discussionId: "d", resolved: true }, viewer);
    await handlers.setGitLabReviewDecision({ prKey: KEY, decision: "approve", expectedSha: "a" }, viewer);
    expect(gitlab.markPullRequestSeen).toHaveBeenCalledWith(KEY);
    expect(gitlab.addPullRequestComment).toHaveBeenCalledWith(expect.objectContaining({ callerProfileId: "p1" }));
    expect(gitlab.updateThreadStatus).toHaveBeenCalledWith(
      expect.objectContaining({ discussionId: "d", resolved: true, callerProfileId: "p1" }),
    );
    expect(gitlab.setReviewDecision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "approve", expectedSha: "a", callerProfileId: "p1" }),
    );
    // Comment, thread status and decision are work; mark-seen is not.
    expect(recordWorkspaceWork.mock.calls).toEqual([
      ["ws-review", viewer],
      ["ws-review", viewer],
      ["ws-review", viewer],
    ]);
  });

  test("a refused cross-profile action credits nothing", async () => {
    const { handlers, recordWorkspaceWork } = makeHandlers("p2");
    await expect(
      handlers.commentGitLabPullRequest({ kind: "general", prKey: KEY, body: "x" }, "remote:sess-b"),
    ).rejects.toThrow();
    expect(recordWorkspaceWork).not.toHaveBeenCalled();
  });

  test("desktop IPC (no viewer id → null profile) is unaffected", async () => {
    const { handlers, gitlab } = makeHandlers(null);
    await handlers.markGitLabPullRequestSeen(KEY);
    expect(gitlab.markPullRequestSeen).toHaveBeenCalledWith(KEY);
  });
});

describe("GitLab issue handlers", () => {
  const connection = { id: "gl-issue", profileId: "p1", enabled: true, tokenRef: "gitlab:issue" };
  const issueRef = { connectionId: connection.id, projectId: 42, iid: 7 };

  test("discards a hosted issue response if the same token reference changes accounts while reading", async () => {
    let token = "first-test-pat";
    const getGitLabIssueDetail = vi.fn(async () => {
      token = "second-test-pat";
      return { title: "First account issue" };
    });
    const withAuditConnection = vi.fn((_id: string, _userInitiated: boolean, read: () => unknown) => read());
    const handlers = createGitLabHandlers({
      gitlab: { getGitLabIssueDetail, withAuditConnection },
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: () => "p1",
      credentialStore: { getSecret: () => token },
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    await expect(handlers.getGitLabIssueDetail(issueRef, "remote:p1")).rejects.toThrow(/connection changed/);
    expect(withAuditConnection).toHaveBeenCalledWith(connection.id, true, expect.any(Function));
  });

  test("blocks browser and peer issue writes before accessing the connection", async () => {
    const handlers = createGitLabHandlers({} as Parameters<typeof createGitLabHandlers>[0]);
    for (const windowId of ["remote:p1", "peer:p1"]) {
      await expect(handlers.createGitLabIssue({ ...issueRef, title: "Fix test" }, windowId)).rejects.toThrow(/desktop/);
      await expect(handlers.commentGitLabIssue({ ...issueRef, body: "Test" }, windowId)).rejects.toThrow(/desktop/);
    }
  });

  test("mobile issue notes keep the caller profile and the issue write guard", async () => {
    let profile: string | null = null;
    let token = "first-test-pat";
    const commentGitLabIssue = vi.fn(async (_input: unknown, options: { assertCurrent: () => void }) => {
      token = "second-test-pat";
      options.assertCurrent();
    });
    const withAuditConnection = vi.fn((_id: string, _userInitiated: boolean, write: () => unknown) => write());
    const handlers = createGitLabHandlers({
      gitlab: { commentGitLabIssue, withAuditConnection },
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: () => profile,
      credentialStore: { getSecret: () => token },
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    const note = { ...issueRef, body: "Test" };
    await expect(handlers.commentGitLabIssue(note, "remote:p1", "mobile")).rejects.toThrow(/bound to a profile/);
    profile = "p2";
    await expect(handlers.commentGitLabIssue(note, "remote:p1", "mobile")).rejects.toThrow(/Cross-profile/);
    expect(commentGitLabIssue).not.toHaveBeenCalled();

    profile = "p1";
    await expect(handlers.commentGitLabIssue(note, "remote:p1", "mobile")).rejects.toThrow(/connection changed/);
    expect(commentGitLabIssue).toHaveBeenCalledExactlyOnceWith(note, {
      callerProfileId: "p1",
      assertCurrent: expect.any(Function),
    });
    expect(withAuditConnection).toHaveBeenCalledExactlyOnceWith(connection.id, true, expect.any(Function));
  });

  test("a paired phone creates an issue for its profile but cannot edit or close one", async () => {
    let profile: string | null = null;
    const createGitLabIssue = vi.fn(async () => ({ issue: { iid: 8 } }));
    const withAuditConnection = vi.fn((_id: string, _userInitiated: boolean, write: () => unknown) => write());
    const handlers = createGitLabHandlers({
      gitlab: { createGitLabIssue, withAuditConnection },
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: () => profile,
      credentialStore: { getSecret: () => "test-pat" },
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    const input = { ...issueRef, title: "Fix test" };
    await expect(handlers.createGitLabIssue(input, "remote:p1", "mobile")).rejects.toThrow(/bound to a profile/);
    profile = "p2";
    await expect(handlers.createGitLabIssue(input, "remote:p1", "mobile")).rejects.toThrow(/Cross-profile/);
    expect(createGitLabIssue).not.toHaveBeenCalled();

    profile = "p1";
    await expect(handlers.createGitLabIssue(input, "remote:p1", "mobile")).resolves.toEqual({ issue: { iid: 8 } });
    expect(createGitLabIssue).toHaveBeenCalledExactlyOnceWith(input, {
      callerProfileId: "p1",
      assertCurrent: expect.any(Function),
    });
    const current = { ...issueRef, expectedUpdatedAt: "2026-03-17T10:00:00Z" };
    await expect(handlers.updateGitLabIssue(current, "remote:p1")).rejects.toThrow(/desktop/);
    await expect(handlers.setGitLabIssueStatus({ ...current, action: "close" }, "remote:p1")).rejects.toThrow(
      /desktop/,
    );
  });

  test("links and unlinks an issue only on an eligible workspace in the caller profile", async () => {
    const linkedSource = {
      connectionId: connection.id,
      projectId: 42,
      projectPath: "acme/payments",
      iid: 7,
      origin: "https://gitlab.example/prefix",
      accountIdentity: "id:12",
      accountFingerprint: "a".repeat(64),
      webUrl: "https://gitlab.example/prefix/acme/payments/-/issues/7",
      title: "Fix payments",
    };
    const state: {
      workspaces: Pick<
        WorkspaceState,
        "id" | "name" | "kind" | "profileId" | "gitRoots" | "quickfix" | "review" | "gitlabIssueSource"
      >[];
    } = {
      workspaces: [
        {
          id: "ws-git",
          name: "Payments",
          kind: "terminal",
          profileId: "p1",
          gitRoots: ["/repo"],
          quickfix: null,
          review: null,
        },
        {
          id: "ws-other",
          name: "Other profile",
          kind: "terminal",
          profileId: "p2",
          gitRoots: ["/other"],
          quickfix: null,
          review: null,
        },
      ],
    };
    const gitlab = {
      withAuditConnection: vi.fn(async (_id: string, _userInitiated: boolean, action: () => unknown) => action()),
      resolveGitLabIssueWorkspaceSource: vi.fn(async (_request: unknown, options: { assertCurrent: () => void }) => {
        options.assertCurrent();
        return linkedSource;
      }),
    };
    const handlers = createGitLabHandlers({
      gitlab,
      getState: () => state,
      store: { mutate: async (action: (draft: typeof state) => void) => action(state) },
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: (windowId: string) => (windowId === "win-p1" ? "p1" : "p2"),
      credentialStore: { getSecret: () => "test-token" },
      broadcastState: vi.fn(),
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    const request = {
      workspaceId: "ws-git",
      connectionId: connection.id,
      projectId: 42,
      iid: 7,
      expectedUpdatedAt: "2026-03-17T10:05:00Z",
    };
    await expect(handlers.linkGitLabIssueToWorkspace(request, "win-p1")).resolves.toEqual({ ok: true });
    expect(state.workspaces[0]!.gitlabIssueSource).toEqual(linkedSource);
    expect(gitlab.resolveGitLabIssueWorkspaceSource).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ callerProfileId: "p1", assertCurrent: expect.any(Function) }),
    );
    await expect(handlers.linkGitLabIssueToWorkspace(request, "win-p2")).rejects.toThrow(/existing Git workspace/i);
    await expect(
      handlers.unlinkGitLabIssueFromWorkspace(
        {
          workspaceId: request.workspaceId,
          connectionId: request.connectionId,
          projectId: request.projectId,
          iid: request.iid,
          expectedSource: {
            origin: "https://different.example",
            projectPath: linkedSource.projectPath,
            accountIdentity: linkedSource.accountIdentity,
            accountFingerprint: linkedSource.accountFingerprint,
          },
        },
        "win-p1",
      ),
    ).rejects.toThrow(/saved GitLab issue link changed/i);
    expect(state.workspaces[0]!.gitlabIssueSource).toEqual(linkedSource);
    await handlers.unlinkGitLabIssueFromWorkspace(
      {
        workspaceId: request.workspaceId,
        connectionId: request.connectionId,
        projectId: request.projectId,
        iid: request.iid,
        expectedSource: {
          origin: linkedSource.origin,
          projectPath: linkedSource.projectPath,
          accountIdentity: linkedSource.accountIdentity,
          accountFingerprint: linkedSource.accountFingerprint,
        },
      },
      "win-p1",
    );
    expect(state.workspaces[0]!.gitlabIssueSource).toBeUndefined();
  });

  test("refuses remote issue workspace linking before reading GitLab", async () => {
    const gitlab = { resolveGitLabIssueWorkspaceSource: vi.fn() };
    const handlers = createGitLabHandlers({ gitlab } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    await expect(
      handlers.linkGitLabIssueToWorkspace(
        {
          workspaceId: "ws",
          connectionId: connection.id,
          projectId: 42,
          iid: 7,
          expectedUpdatedAt: "2026-03-17T10:05:00Z",
        },
        "remote:p1",
      ),
    ).rejects.toThrow(/desktop/);
    expect(gitlab.resolveGitLabIssueWorkspaceSource).not.toHaveBeenCalled();
  });
});

describe("GitLab merge-request follow handler", () => {
  const connection: { id: string; profileId: string; hostUrl: string; enabled: boolean } = {
    id: "gl-1",
    profileId: "p1",
    hostUrl: "https://gitlab.example.com",
    enabled: true,
  };
  const resolved = {
    prKey: "gl-1:42:7",
    connectionId: "gl-1",
    projectId: 42,
    iid: 7,
    webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
    followed: false,
  };

  function makeHandlers(callerProfileId: string | null, onResolve?: () => void) {
    const gitlab = {
      resolveMergeRequestByReference: vi.fn(async () => {
        onResolve?.();
        return resolved;
      }),
      setMergeRequestFollow: vi.fn(async (_prKey: string, follow: boolean, opts: { assertCurrent?: () => void }) => {
        opts.assertCurrent?.();
        return { followed: follow };
      }),
    };
    const handlers = createGitLabHandlers({
      gitlab,
      getState: () => ({}),
      getGitLabConnections: () => [connection],
      getGitLabSettings: () => ({ connections: [connection] }),
      getViewerProfileId: () => callerProfileId,
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    return { handlers, gitlab };
  }

  test("resolves and pins a typed MR before saving the follow", async () => {
    const { handlers, gitlab } = makeHandlers("p1");
    await expect(
      handlers.setGitLabMergeRequestFollow(
        { connectionId: "gl-1", reference: "group/project!7", follow: true },
        "window:desktop",
      ),
    ).resolves.toMatchObject({ followed: true, prKey: resolved.prKey, projectId: 42, iid: 7 });
    expect(gitlab.resolveMergeRequestByReference).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "gl-1", profileId: "p1" }),
      "group/project!7",
    );
    expect(gitlab.setMergeRequestFollow).toHaveBeenCalledWith(
      resolved.prKey,
      true,
      expect.objectContaining({ callerProfileId: "p1", assertCurrent: expect.any(Function) }),
    );
  });

  test("a connection change during lookup refuses the write", async () => {
    const { handlers, gitlab } = makeHandlers("p1", () => {
      connection.hostUrl = "https://changed.example.com";
    });
    await expect(
      handlers.setGitLabMergeRequestFollow(
        { connectionId: "gl-1", reference: resolved.webUrl, follow: true },
        "window:desktop",
      ),
    ).rejects.toThrow(/connection changed/);
    expect(gitlab.setMergeRequestFollow).not.toHaveBeenCalled();
    connection.hostUrl = "https://gitlab.example.com";
  });

  test("unfollow with a pinned key does not resolve or fetch the merge request", async () => {
    const { handlers, gitlab } = makeHandlers("p1");
    await expect(
      handlers.setGitLabMergeRequestFollow(
        { connectionId: "gl-1", reference: resolved.webUrl, prKey: resolved.prKey, follow: false },
        "window:desktop",
      ),
    ).resolves.toEqual({ followed: false });
    expect(gitlab.resolveMergeRequestByReference).not.toHaveBeenCalled();
    expect(gitlab.setMergeRequestFollow).toHaveBeenCalledWith(
      resolved.prKey,
      false,
      expect.objectContaining({ callerProfileId: "p1", assertCurrent: expect.any(Function) }),
    );
  });
});

describe("GitLab merge-request discovery handler", () => {
  const connection = {
    id: "gl-1",
    profileId: "p1",
    hostUrl: "https://gitlab.example.com",
    apiBaseUrl: "https://gitlab.example.com/api/v4",
    tokenRef: "cred:gl-1",
    currentUserId: "42",
    enabled: true,
    projectFilters: [],
  };
  const resolved = {
    prKey: "gl-1:42:7",
    connectionId: "gl-1",
    projectId: 42,
    iid: 7,
    webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
    followed: true,
  };
  const detail = {
    prKey: resolved.prKey,
    connectionId: "gl-1",
    repository: { projectId: 42, fullName: "group/project" },
    pullRequest: {
      iid: 7,
      title: "A merge request",
      body: "Description",
      state: "open",
      draft: false,
      url: resolved.webUrl,
      sourceRefName: "feature",
      targetRefName: "main",
      headSha: "head-7",
      targetCommitId: "base-7",
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
    changedFiles: [
      { path: "src/file.ts", changeType: "modified", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 },
      { path: "assets/image.bin", changeType: "modified", patch: "", additions: 0, deletions: 0 },
    ],
    diffRefs: { baseSha: "base-7", headSha: "head-7" },
    diffFiles: [
      { newPath: "src/file.ts", oldPath: "src/file.ts", newFile: false, deletedFile: false, renamedFile: false },
      { newPath: "assets/image.bin", oldPath: "assets/image.bin", binary: true },
    ],
    diffPartial: false,
  };
  function makeHandlers(onResolve?: () => void) {
    const gitlab = {
      withAuditConnection: vi.fn(async (_connectionId: string, _userInitiated: boolean, operation: () => unknown) =>
        operation(),
      ),
      searchMergeRequests: vi.fn(async () => ({ items: [{ prKey: resolved.prKey }], partial: false })),
      resolveMergeRequestByReference: vi.fn(async () => {
        onResolve?.();
        return resolved;
      }),
      ensurePullRequestDetail: vi.fn(async () => detail),
    };
    const handlers = createGitLabHandlers({
      gitlab,
      getState: () => ({ workspaces: [{ id: "ws-a", profileId: "p1" }] }),
      getGitLabConnections: () => [connection],
      credentialStore: { getSecret: () => "test-token" },
      getViewerProfileId: () => "p1",
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    return { handlers, gitlab };
  }

  test("searches the selected connection and returns a hosted diff preview with identity pins", async () => {
    const { handlers, gitlab } = makeHandlers();
    await expect(
      handlers.searchGitLabMergeRequests(
        {
          connectionId: "gl-1",
          query: "feature",
          state: "opened",
          draft: false,
          author: "jdoe",
          label: "needs review",
          head: "feature/export",
          base: "main",
        },
        "remote:p1",
      ),
    ).resolves.toMatchObject({ items: [{ prKey: resolved.prKey }], partial: false });
    expect(gitlab.withAuditConnection).toHaveBeenNthCalledWith(1, "gl-1", true, expect.any(Function));
    expect(gitlab.searchMergeRequests).toHaveBeenCalledWith("gl-1", "feature", "opened", "p1", 1, {
      draft: false,
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    const pinnedPreview = await handlers.lookupGitLabMergeRequest(
      {
        connectionId: "gl-1",
        reference: resolved.webUrl,
        expectedProjectId: 42,
        expectedIid: 7,
        expectedHeadSha: "head-7",
      },
      "remote:p1",
    );
    expect(pinnedPreview).toMatchObject({
      prKey: resolved.prKey,
      projectPath: "group/project",
      headSha: "head-7",
    });
    expect(pinnedPreview.files).toContainEqual(
      expect.objectContaining({ path: "src/file.ts", patch: expect.stringContaining("+new") }),
    );
    expect(gitlab.ensurePullRequestDetail).toHaveBeenCalledWith(resolved.prKey, {
      workspaces: [{ id: "ws-a", profileId: "p1" }],
      force: true,
    });
    const preview = await handlers.lookupGitLabMergeRequest(
      { connectionId: "gl-1", reference: resolved.webUrl },
      "remote:p1",
    );
    expect(preview.files).toContainEqual(expect.objectContaining({ path: "assets/image.bin", binary: true }));
  });

  test("refuses a saved preview pin after the selected connection changes", async () => {
    const { handlers } = makeHandlers(() => {
      connection.hostUrl = "https://moved.example.com";
    });
    await expect(
      handlers.lookupGitLabMergeRequest({ connectionId: "gl-1", reference: resolved.webUrl }, "remote:p1"),
    ).rejects.toThrow(/connection or account changed/);
    connection.hostUrl = "https://gitlab.example.com";
  });

  test("refuses a preview if the stored PAT changes during lookup", async () => {
    let token = "initial-token";
    const gitlab = {
      withAuditConnection: vi.fn(async (_connectionId: string, _userInitiated: boolean, operation: () => unknown) =>
        operation(),
      ),
      resolveMergeRequestByReference: vi.fn(async () => {
        token = "rotated-token";
        return resolved;
      }),
      ensurePullRequestDetail: vi.fn(async () => detail),
    };
    const handlers = createGitLabHandlers({
      gitlab,
      getState: () => ({ workspaces: [] }),
      getGitLabConnections: () => [connection],
      credentialStore: { getSecret: () => token },
      getViewerProfileId: () => "p1",
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    await expect(
      handlers.lookupGitLabMergeRequest({ connectionId: "gl-1", reference: resolved.webUrl }, "remote:p1"),
    ).rejects.toThrow(/connection or account changed/);
    expect(gitlab.ensurePullRequestDetail).not.toHaveBeenCalled();
    token = "initial-token";
  });

  test("refuses a stale saved revision", async () => {
    const { handlers } = makeHandlers();
    await expect(
      handlers.lookupGitLabMergeRequest(
        { connectionId: "gl-1", reference: resolved.webUrl, expectedHeadSha: "old-head" },
        "remote:p1",
      ),
    ).rejects.toThrow(/revision changed/);
  });
});

describe("saveGitLabConnection / deleteGitLabConnection — profile and secret handling", () => {
  const OLD_TOKEN = "stored-pat-value";

  function makeHandlers(opts: { callerProfileId?: string | null; existing?: Record<string, unknown>[] } = {}) {
    const connections: Record<string, unknown>[] = opts.existing ?? [];
    const state = { settings: { integrations: { gitlab: { reviewRoot: "", defaultPollSeconds: 120, connections } } } };
    const secrets = new Map<string, string>(connections.length ? [["cred:gl-1", OLD_TOKEN]] : []);
    const credentialStore = {
      getSecret: vi.fn((ref: string) => secrets.get(ref) ?? ""),
      setSecret: vi.fn(async (ref: string, value: string) => void secrets.set(ref, value)),
      deleteSecret: vi.fn(async (ref: string) => void secrets.delete(ref)),
    };
    const verifyConnection = vi.fn(async () => ({
      ok: true,
      login: "alice",
      name: "Alice",
      userId: "5",
      isBot: false,
      hostUrl: "https://gitlab.example.com",
      server: { version: "17.0.0", checkedAt: "now" },
      token: null,
      capabilities: {
        requestChanges: "unknown",
        autoMergeParam: "auto_merge",
        cancelAutoMerge: "cancel_auto_merge",
        approvalState: "unknown",
      },
      warnings: [],
    }));
    const handlers = createGitLabHandlers({
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      gitlab: { verifyConnection },
      getState: () => state,
      store: { mutate: async (mutator: (draft: typeof state) => void) => mutator(state) },
      credentialStore,
      getGitLabSettings: () => state.settings.integrations.gitlab,
      getGitLabConnections: () => connections,
      ensureGitLabWorkspace: vi.fn(async (profileId: string) => ({ id: "inbox", profileId })),
      refreshGitLab: vi.fn(async () => {}),
      scheduleGitLabPolling: vi.fn(),
      broadcastState: vi.fn(),
      getPayload: () => ({}),
      getViewerProfileId: () => (opts.callerProfileId === undefined ? "p1" : opts.callerProfileId),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, state, connections, credentialStore, verifyConnection, secrets };
  }

  const stored = {
    id: "gl-1",
    label: "GL",
    hostUrl: "https://gitlab.example.com",
    apiBaseUrl: "https://gitlab.example.com/api/v4",
    tokenRef: "cred:gl-1",
    enabled: true,
    profileId: "p1",
  };

  test("tokenRef is always derived from the id, never taken from the request", async () => {
    const { handlers, state, credentialStore } = makeHandlers();
    await handlers.saveGitLabConnection(
      {
        id: "gl-1",
        hostUrl: "https://gitlab.example.com",
        pat: "new-pat",
        tokenRef: "mobile:desktop-device-private-key",
      },
      "win-1",
    );
    const saved = state.settings.integrations.gitlab.connections[0] as { tokenRef: string };
    expect(saved.tokenRef).toBe(connectionSecretRef("gl-1"));
    expect(credentialStore.setSecret).toHaveBeenCalledWith("cred:gl-1", "new-pat");
    expect(credentialStore.getSecret).not.toHaveBeenCalledWith("mobile:desktop-device-private-key");
  });

  test("Test connection uses the saved PAT without saving changes", async () => {
    const { handlers, credentialStore, verifyConnection } = makeHandlers({ existing: [{ ...stored }] });
    const draft = { id: "gl-1", hostUrl: "https://gitlab.example.com", pat: "" };
    await handlers.verifyGitLabConnection(draft, "win-1");
    expect(verifyConnection).toHaveBeenCalledWith(expect.objectContaining({ pat: OLD_TOKEN }));
    await expect(
      handlers.verifyGitLabConnection({ ...draft, hostUrl: "https://other.example" }, "win-1"),
    ).rejects.toThrow(/PAT/);
    expect(verifyConnection).toHaveBeenCalledTimes(1);
    expect(credentialStore.setSecret).not.toHaveBeenCalled();
  });

  test("the stored token is reused only while the host is unchanged", async () => {
    const same = makeHandlers({ existing: [{ ...stored }] });
    await same.handlers.saveGitLabConnection({ id: "gl-1", hostUrl: "https://gitlab.example.com/" }, "win-1");
    expect(same.verifyConnection).toHaveBeenCalledWith(expect.objectContaining({ pat: OLD_TOKEN }));

    const moved = makeHandlers({ existing: [{ ...stored }] });
    await expect(
      moved.handlers.saveGitLabConnection({ id: "gl-1", hostUrl: "https://elsewhere.example.org" }, "win-1"),
    ).rejects.toThrow(/PAT is required/);
    // Nothing was verified or sent to the new host with the old token.
    expect(moved.verifyConnection).not.toHaveBeenCalled();
  });

  test("a connection of another profile is refused on save and on delete", async () => {
    const foreign = { ...stored, profileId: "p2" };
    const save = makeHandlers({ existing: [foreign] });
    await expect(
      save.handlers.saveGitLabConnection({ id: "gl-1", hostUrl: "https://gitlab.example.com", pat: "x" }, "remote:b"),
    ).rejects.toThrow(/belongs to another profile/);
    expect(save.credentialStore.setSecret).not.toHaveBeenCalled();
    expect(save.connections).toEqual([foreign]);

    const del = makeHandlers({ existing: [foreign] });
    await expect(del.handlers.deleteGitLabConnection("gl-1", "remote:b")).rejects.toThrow(/Cross-profile/);
    expect(del.credentialStore.deleteSecret).not.toHaveBeenCalled();
    expect(del.connections).toEqual([foreign]);
  });

  test("a payload that names another profile than the caller's is refused", async () => {
    const { handlers, credentialStore } = makeHandlers();
    await expect(
      handlers.saveGitLabConnection(
        { id: "gl-9", hostUrl: "https://gitlab.example.com", pat: "x", profileId: "p2" },
        "win-1",
      ),
    ).rejects.toThrow(/Cross-profile/);
    expect(credentialStore.setSecret).not.toHaveBeenCalled();
  });

  test("delete of an own connection removes its secret and the connection", async () => {
    const { handlers, state, credentialStore } = makeHandlers({ existing: [{ ...stored }] });
    await handlers.deleteGitLabConnection("gl-1", "win-1");
    expect(credentialStore.deleteSecret).toHaveBeenCalledWith("cred:gl-1");
    expect(state.settings.integrations.gitlab.connections).toEqual([]);
  });
});

describe("GitLab handlers refuse another provider's prKey (older client / wrong route)", () => {
  const FOREIGN_KEY = "az-conn:repo:7";

  test("a GitHub-or-Azure prKey is refused before any provider call, a GitLab one is not", async () => {
    const gitlab = { markPullRequestSeen: vi.fn(async () => {}), openReviewWorkspace: vi.fn(async () => ({})) };
    const handlers = createGitLabHandlers({
      gitlab,
      getState: () => ({
        settings: { integrations: { azureDevops: { connections: [{ id: "az-conn" }] }, github: { connections: [] } } },
      }),
      getPayload: () => ({ gitlab: { pullRequests: {} } }),
      getViewerProfileId: () => null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await expect(handlers.markGitLabPullRequestSeen(FOREIGN_KEY)).rejects.toThrow(/belongs to Azure DevOps/);
    await expect(handlers.openGitLabPullRequest({ prKey: FOREIGN_KEY })).rejects.toThrow(/belongs to Azure DevOps/);
    expect(gitlab.markPullRequestSeen).not.toHaveBeenCalled();
    expect(gitlab.openReviewWorkspace).not.toHaveBeenCalled();
  });
});

describe("readGitLabJobLog", () => {
  test("validates synchronously and never routes through audit, broadcast or payload", async () => {
    const readJobLog = vi.fn(async () => ({ text: "log" }));
    const broadcastState = vi.fn();
    const handlers = createGitLabHandlers({
      gitlab: { readJobLog },
      getState: () => ({ settings: { integrations: {} } }),
      getPayload: () => ({}),
      getViewerProfileId: () => null,
      broadcastState,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect(() => handlers.readGitLabJobLog({ prKey: "gl-1:42:7", jobId: 0 })).toThrow(/jobId/);
    expect(readJobLog).not.toHaveBeenCalled();
    await expect(handlers.readGitLabJobLog({ prKey: "gl-1:42:7", jobId: 9, maxBytes: 1000 })).resolves.toEqual({
      text: "log",
    });
    expect(readJobLog).toHaveBeenCalledWith("gl-1:42:7", { jobId: 9 }, { maxBytes: 1000, callerProfileId: "" });
    expect(broadcastState).not.toHaveBeenCalled();
  });
});

// Audit defects 1-5: every GitLab route that reads a token or a per-MR resource resolves it under the CALLER's profile.
describe("GitLab handlers — profile guards on reads, listings and audit", () => {
  const KEY = "gl-a:42:7";
  const connection = (id: string, profileId: string) => ({ id, profileId, hostUrl: "https://gitlab.example.com" });

  function makeHandlers(callerProfileId: string | null) {
    const gitlab = {
      readJobLog: vi.fn(async () => ({ text: "log" })),
      rerunCheck: vi.fn(async () => ({})),
      cancelCheck: vi.fn(async () => ({})),
      markPullRequestSeen: vi.fn(async () => {}),
      withDevelopmentConnection: vi.fn(<T>(_id: string, current: () => unknown, action: () => T) => {
        current();
        return action();
      }),
      resolveProjectIssueScope: vi.fn(),
      listQuickFixRepositoryPage: vi.fn(async () => ({ repositories: [{ projectId: 1 }], partial: true })),
      listQuickFixBranches: vi.fn(async () => ["main"]),
      listProjectPipelines: vi.fn(async () => ({ items: [], partial: false })),
      listProjectPipelineProjects: vi.fn(async () => ({ projects: [], partial: false })),
      getProjectPipeline: vi.fn(async () => ({ pipeline: {}, jobs: { items: [], partial: false } })),
      listProjectPipelineRefs: vi.fn(async () => ({ refs: [], partial: false })),
      readProjectJobLog: vi.fn(async () => ({ text: "log" })),
      runProjectPipeline: vi.fn(async () => ({ pipeline: {} })),
      retryProjectPipeline: vi.fn(async () => ({ pipeline: {} })),
      cancelProjectPipeline: vi.fn(async () => ({ pipeline: {} })),
      listRemoteBranches: vi.fn(async () => ["main"]),
      resolveProject: vi.fn(async () => ({ projectId: 1, projectPath: "g/p" })),
      createPullRequestForWorkspace: vi.fn(async () => ({})),
    };
    const gitlabAuditLogStore = {
      query: vi.fn(() => ({ entries: [], total: 0 })),
      getStats: vi.fn(() => ({ total: 0 })),
    };
    const connections = [connection("gl-a", "profile-a"), connection("gl-b", "profile-b")];
    const state = {
      profiles: [{ id: "profile-a" }, { id: "profile-b" }],
      settings: { integrations: { gitlab: { enabled: true, connections } } },
      workspaces: [],
    };
    const handlers = createGitLabHandlers({
      gitlab,
      gitlabAuditLogStore,
      git: { getSnapshot: () => ({ available: true, remotes: { origin: "https://gitlab.example.com/g/p.git" } }) },
      getState: () => state,
      getGitLabSettings: () => state.settings.integrations.gitlab,
      getGitLabConnections: () => connections,
      getPayload: () => ({ gitlab: { pullRequests: { [KEY]: { prKey: KEY, profileId: "profile-b" } } } }),
      getViewerProfileId: () => callerProfileId,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      resolveGitWorkspace: (id: any) =>
        id === "ws-plain"
          ? { id: "ws-plain", profileId: "profile-a" }
          : { id: "ws-b", profileId: "profile-b", connectionId: "gl-b" },
      resolveGitRootPath: () => "",
      refreshGit: vi.fn(async () => {}),
      refreshGitLab: vi.fn(async () => {}),
      broadcastState: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, gitlab, gitlabAuditLogStore };
  }

  test("job log, rerun, cancel and seen refuse a prKey of another profile before any manager call", async () => {
    const { handlers, gitlab } = makeHandlers("profile-a");
    expect(() => handlers.readGitLabJobLog({ prKey: KEY, jobId: 3 }, "remote:a")).toThrow(/Cross-profile/);
    await expect(handlers.rerunGitLabCheck(KEY, { kind: "job" }, "remote:a")).rejects.toThrow(/Cross-profile/);
    await expect(handlers.cancelGitLabCheck(KEY, { kind: "job" }, "remote:a")).rejects.toThrow(/Cross-profile/);
    await expect(handlers.markGitLabPullRequestSeen(KEY, "remote:a")).rejects.toThrow(/Cross-profile/);
    for (const fn of Object.values(gitlab)) expect(fn).not.toHaveBeenCalled();
  });

  test("a prKey the snapshot does not know is refused for a viewer with a profile (fail closed), allowed for desktop IPC", async () => {
    const { handlers, gitlab } = makeHandlers("profile-b");
    await expect(handlers.markGitLabPullRequestSeen("gl-a:99:1", "remote:b")).rejects.toThrow(/not known/);
    expect(gitlab.markPullRequestSeen).not.toHaveBeenCalled();
    const desktop = makeHandlers(null);
    await desktop.handlers.markGitLabPullRequestSeen("gl-a:99:1");
    expect(desktop.gitlab.markPullRequestSeen).toHaveBeenCalled();
  });

  test("quickfix listings refuse another profile's connection, so its token is never used", async () => {
    const { handlers, gitlab } = makeHandlers("profile-a");
    await expect(handlers.gitlabQuickFixListRepos({ connectionId: "gl-b" }, "remote:a")).rejects.toThrow(
      /Cross-profile/,
    );
    await expect(
      handlers.gitlabQuickFixListBranches({ connectionId: "gl-b", projectId: "1" }, "remote:a"),
    ).rejects.toThrow(/Cross-profile/);
    await expect(handlers.gitlabQuickFixListRepos({ connectionId: "gl-unknown" }, "remote:a")).rejects.toThrow(
      /Cross-profile/,
    );
    expect(gitlab.listQuickFixRepositoryPage).not.toHaveBeenCalled();
    expect(gitlab.listQuickFixBranches).not.toHaveBeenCalled();
    await expect(handlers.gitlabQuickFixListRepos({ connectionId: "gl-a" }, "remote:a")).resolves.toEqual({
      repositories: [{ projectId: 1 }],
      // A cut project list is reported, never silently shortened.
      partial: true,
    });
  });

  test("project pipeline reads are profile scoped and direct remote writes fail closed", async () => {
    const { handlers, gitlab } = makeHandlers("profile-a");
    await expect(
      handlers.listGitLabProjectPipelines({ connectionId: "gl-b", projectId: 7 }, "remote:a"),
    ).rejects.toThrow(/Cross-profile/);
    expect(gitlab.listProjectPipelines).not.toHaveBeenCalled();
    const run = {
      connectionId: "gl-a",
      projectId: 7,
      ref: "main",
      refKind: "branch" as const,
      expectedSha: "a".repeat(40),
    };
    const target = {
      connectionId: "gl-a",
      projectId: 7,
      pipelineId: 50,
      expectedRef: "main",
      expectedSha: "a".repeat(40),
    };
    await expect(handlers.runGitLabProjectPipeline(run, "remote:a")).rejects.toThrow(/desktop/);
    await expect(handlers.retryGitLabProjectPipeline(target, "remote:a")).rejects.toThrow(/desktop/);
    await expect(handlers.cancelGitLabProjectPipeline(target, "remote:a")).rejects.toThrow(/desktop/);
    expect(gitlab.runProjectPipeline).not.toHaveBeenCalled();
    expect(gitlab.retryProjectPipeline).not.toHaveBeenCalled();
    expect(gitlab.cancelProjectPipeline).not.toHaveBeenCalled();
  });

  test("list-remote-branches and create-pull-request refuse a workspace on another profile's connection", async () => {
    const { handlers, gitlab } = makeHandlers("profile-a");
    await expect(handlers.gitlabListRemoteBranches({ workspaceId: "ws-b" }, "remote:a")).rejects.toThrow(
      /Cross-profile/,
    );
    await expect(
      handlers.gitlabCreatePullRequest({ workspaceId: "ws-b", targetBranch: "main", title: "t" }, "remote:a"),
    ).rejects.toThrow(/Cross-profile/);
    expect(gitlab.listRemoteBranches).not.toHaveBeenCalled();
    expect(gitlab.createPullRequestForWorkspace).not.toHaveBeenCalled();
    const owner = makeHandlers("profile-b");
    await expect(owner.handlers.gitlabListRemoteBranches({ workspaceId: "ws-b" }, "remote:b")).resolves.toEqual({
      branches: ["main"],
    });
  });

  test("a plain workspace (no connection of its own) uses the connection the renderer matched from the remote", async () => {
    const { handlers, gitlab } = makeHandlers("profile-a");
    await expect(handlers.gitlabListRemoteBranches({ workspaceId: "ws-plain" }, "remote:a")).rejects.toThrow(
      /No GitLab connection/,
    );
    await expect(
      handlers.gitlabListRemoteBranches({ workspaceId: "ws-plain", connectionId: "gl-a" }, "remote:a"),
    ).resolves.toEqual({ branches: ["main"] });
    expect(gitlab.listRemoteBranches).toHaveBeenCalledWith("gl-a", expect.anything());
    // The payload connection is still held to the caller's profile.
    await expect(
      handlers.gitlabListRemoteBranches({ workspaceId: "ws-plain", connectionId: "gl-b" }, "remote:a"),
    ).rejects.toThrow(/Cross-profile/);
    await handlers.gitlabCreatePullRequest(
      { workspaceId: "ws-plain", connectionId: "gl-a", targetBranch: "main", title: "t" },
      "remote:a",
    );
    expect(gitlab.createPullRequestForWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "gl-a" }),
    );
  });

  test("audit log and stats are narrowed to the viewer profile's connections; another profile's id is refused", () => {
    const { handlers, gitlabAuditLogStore } = makeHandlers("profile-a");
    handlers.queryGitLabAuditLog({ limit: 5, connectionIds: ["gl-b"] }, "remote:a");
    expect(gitlabAuditLogStore.query).toHaveBeenLastCalledWith({ limit: 5, connectionIds: ["gl-a"] });
    handlers.getGitLabAuditStats({}, "remote:a");
    expect(gitlabAuditLogStore.getStats).toHaveBeenLastCalledWith({ connectionIds: ["gl-a"] });
    expect(() => handlers.queryGitLabAuditLog({ connectionId: "gl-b" }, "remote:a")).toThrow(/Cross-profile/);
    expect(() => handlers.getGitLabAuditStats({ connectionId: "gl-b" }, "remote:a")).toThrow(/Cross-profile/);

    const other = makeHandlers("profile-b");
    other.handlers.queryGitLabAuditLog({}, "remote:b");
    expect(other.gitlabAuditLogStore.query).toHaveBeenLastCalledWith({ connectionIds: ["gl-b"] });
    // Desktop IPC without a viewer is not narrowed.
    const desktop = makeHandlers(null);
    desktop.handlers.queryGitLabAuditLog({ connectionId: "gl-b" });
    expect(desktop.gitlabAuditLogStore.query).toHaveBeenLastCalledWith({ connectionId: "gl-b" });
  });
});

describe("saveGitLabConnection — a caller-chosen id may not land on another provider's connection", () => {
  function makeHandlers() {
    const state = {
      settings: {
        integrations: {
          github: { connections: [{ id: "gh-1", profileId: "p1" }] },
          azureDevops: { connections: [{ id: "az-1", profileId: "p1" }] },
          gitlab: { reviewRoot: "", defaultPollSeconds: 120, connections: [] as unknown[] },
        },
      },
    };
    const credentialStore = { getSecret: vi.fn(() => ""), setSecret: vi.fn(async () => {}) };
    const verifyConnection = vi.fn(async () => ({ ok: true }));
    const handlers = createGitLabHandlers({
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      gitlab: { verifyConnection },
      getState: () => state,
      store: { mutate: async (m: (d: typeof state) => void) => m(state) },
      credentialStore,
      getGitLabSettings: () => state.settings.integrations.gitlab,
      getGitLabConnections: () => state.settings.integrations.gitlab.connections,
      getViewerProfileId: () => "p1",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, credentialStore, verifyConnection };
  }

  test.each(["gh-1", "az-1"])(
    "id %s of GitHub / Azure DevOps is refused before verify and before any secret write",
    async (id) => {
      const { handlers, credentialStore, verifyConnection } = makeHandlers();
      await expect(
        handlers.saveGitLabConnection({ id, hostUrl: "https://gitlab.example.com", pat: "x" }, "win-1"),
      ).rejects.toThrow(/already used by another integration/);
      expect(verifyConnection).not.toHaveBeenCalled();
      expect(credentialStore.setSecret).not.toHaveBeenCalled();
    },
  );
});

describe("gitlabCreatePullRequest — quick-fix promotion of a fork MR", () => {
  const issueSource = {
    connectionId: "gl-1",
    projectId: 101,
    projectPath: "acme/payments",
    iid: 5,
    origin: "https://gitlab.example.com/group",
    accountFingerprint: "a".repeat(64),
    accountIdentity: "id:27",
    webUrl: "https://gitlab.example.com/group/acme/payments/-/issues/5",
    title: "Retry payments",
  };
  async function promote(result: Record<string, unknown>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws: Record<string, any> = {
      id: "qf",
      profileId: "p1",
      cwd: "/w",
      quickfix: { connectionId: "gl-1", parentWorkspaceId: "parent", gitlabIssueSource: issueSource },
      review: null,
    };
    const state = {
      workspaces: [ws],
      settings: { integrations: { gitlab: { connections: [{ id: "gl-1", profileId: "p1" }] } } },
    };
    const seed = vi.fn();
    const handlers = createGitLabHandlers({
      gitlab: {
        resolveProject: vi.fn(async () => ({ projectId: 9, projectPath: "me/fork" })),
        createPullRequestForWorkspace: vi.fn(async () => result),
        seedPullRequestSummary: seed,
      },
      git: {
        getSnapshot: () => ({
          available: true,
          branch: "fix",
          remotes: { origin: "https://gitlab.example.com/me/fork.git" },
        }),
      },
      getState: () => state,
      store: { mutate: async (m: (d: typeof state) => void) => m(state) },
      azureReviewStore: { upsertTrackedPullRequest: vi.fn(async () => {}) },
      getGitLabSettings: () => state.settings.integrations.gitlab,
      getGitLabConnections: () => state.settings.integrations.gitlab.connections,
      getViewerProfileId: () => "p1",
      getViewerActiveWorkspaceId: () => "",
      resolveGitWorkspace: () => ws,
      resolveGitRootPath: () => "/w",
      refreshGit: vi.fn(async () => {}),
      refreshGitLab: vi.fn(async () => {}),
      broadcastState: vi.fn(),
      getPayload: () => ({}),
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    await handlers.gitlabCreatePullRequest(
      { workspaceId: "qf", targetBranch: "main", title: "T", targetProjectId: 3 },
      "win-1",
    );
    return ws;
  }

  test("the review repository is the TARGET project (id and path together); the fork becomes the source repository", async () => {
    const ws = await promote({
      pullRequestNumber: 5,
      iid: 5,
      projectId: 3,
      projectPath: "group/upstream",
      prKey: "gl-1:3:5",
      url: "https://gitlab.example.com/group/upstream/-/merge_requests/5",
      title: "T",
    });
    expect(ws.review.repository).toMatchObject({
      id: "3",
      projectId: 3,
      fullName: "group/upstream",
      owner: "group",
      name: "upstream",
    });
    expect(ws.review.sourceRepository).toMatchObject({ id: "9", fullName: "me/fork", sameAsTarget: false });
    expect(ws.name).toBe("group/upstream MR !5");
    expect(ws.quickfix).toBeNull();
    expect(ws.gitlabIssueSource).toEqual(issueSource);
  });

  test("a same-project MR keeps its own repository and has no source repository", async () => {
    const ws = await promote({
      pullRequestNumber: 5,
      iid: 5,
      projectId: 9,
      projectPath: "me/fork",
      prKey: "gl-1:9:5",
      url: "",
      title: "T",
    });
    expect(ws.review.repository).toMatchObject({ id: "9", fullName: "me/fork" });
    expect(ws.review.sourceRepository).toBeUndefined();
  });
});

describe("refreshGitLabState — concurrent refresh coalescing", () => {
  function makeHandlers(refreshGitLab: () => Promise<unknown>) {
    const refreshGit = vi.fn(async () => {});
    const payload = { ok: true };
    const handlers = createGitLabHandlers({
      getState: () => ({ activeWorkspaceId: "ws-1" }),
      refreshGitLab,
      refreshGit,
      getPayload: () => payload,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, refreshGit, payload };
  }

  test("overlapping calls (the remote route calls this directly) share one poll and one payload", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshGitLab = vi.fn(() => gate);
    const { handlers, refreshGit, payload } = makeHandlers(refreshGitLab);
    const calls = [handlers.refreshGitLabState(), handlers.refreshGitLabState(), handlers.refreshGitLabState()];
    release();
    const results = await Promise.all(calls);
    expect(refreshGitLab).toHaveBeenCalledTimes(1);
    expect(refreshGit).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result).toBe(payload);
    // Settled: the next call polls again.
    await handlers.refreshGitLabState();
    expect(refreshGitLab).toHaveBeenCalledTimes(2);
  });

  test("a failed refresh clears the slot so the next call retries", async () => {
    const refreshGitLab = vi.fn().mockRejectedValueOnce(new Error("gitlab boom")).mockResolvedValueOnce(undefined);
    const { handlers } = makeHandlers(refreshGitLab);
    await expect(handlers.refreshGitLabState()).rejects.toThrow("gitlab boom");
    await expect(handlers.refreshGitLabState()).resolves.toBeDefined();
  });
});

describe("GitLab repository actions from a paired phone", () => {
  const connection = { id: "gl-1", profileId: "p1", tokenRef: "ref" };
  const pipeline = { connectionId: "gl-1", projectId: 42, pipelineId: 9, expectedRef: "main", expectedSha: "a" };
  const issue = { connectionId: "gl-1", projectId: 42, iid: 7, expectedUpdatedAt: "2026-03-01T04:20:00Z" };

  function makeHandlers(profile: string | null) {
    const gitlab = {
      updateGitLabIssue: vi.fn(async () => ({})),
      setGitLabIssueStatus: vi.fn(async () => ({})),
      runProjectPipeline: vi.fn(async () => ({ pipeline: { id: 10 } })),
      retryProjectPipeline: vi.fn(async () => ({ pipeline: { id: 9 } })),
      cancelProjectPipeline: vi.fn(async () => ({ pipeline: { id: 9 } })),
      withAuditConnection: (_id: string, _user: boolean, run: () => unknown) => run(),
    };
    const handlers = createGitLabHandlers({
      gitlab,
      // Never settles: a phone's answer must not wait for the inbox.
      refreshGitLab: () => new Promise(() => {}),
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: () => profile,
      getState: () => ({ settings: { gitlab: { connections: [connection] } }, workspaces: [] }),
      credentialStore: { getSecret: () => "test-token" },
      log: { warn: vi.fn(), info: vi.fn() },
      broadcastState: vi.fn(),
      store: { mutate: vi.fn() },
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    const calls = {
      update: (windowId: string, source?: "mobile") =>
        handlers.updateGitLabIssue({ ...issue, title: "New" }, windowId, source),
      status: (windowId: string, source?: "mobile") =>
        handlers.setGitLabIssueStatus({ ...issue, action: "close" }, windowId, source),
      run: (windowId: string, source?: "mobile") =>
        handlers.runGitLabProjectPipeline(
          { connectionId: "gl-1", projectId: 42, ref: "main", refKind: "branch", expectedSha: "a".repeat(40) },
          windowId,
          source,
        ),
      retry: (windowId: string, source?: "mobile") => handlers.retryGitLabProjectPipeline(pipeline, windowId, source),
      cancel: (windowId: string, source?: "mobile") => handlers.cancelGitLabProjectPipeline(pipeline, windowId, source),
    };
    return { handlers, gitlab, calls };
  }

  test.each(["update", "status", "run", "retry", "cancel"] as const)(
    "%s is refused without the phone route or a profile and runs with both",
    async (name) => {
      await expect(makeHandlers("p1").calls[name]("remote:p1")).rejects.toThrow(/desktop/);
      await expect(makeHandlers(null).calls[name]("remote:p1", "mobile")).rejects.toThrow("bound to a profile");
      await expect(makeHandlers("p2").calls[name]("remote:p2", "mobile")).rejects.toThrow();
      await expect(makeHandlers("p1").calls[name]("remote:p1", "mobile")).resolves.toBeDefined();
    },
  );
});
