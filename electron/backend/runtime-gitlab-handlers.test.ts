import { describe, expect, test, vi } from "vitest";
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
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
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
      listQuickFixRepositoryPage: vi.fn(async () => ({ repositories: [{ projectId: 1 }], partial: true })),
      listQuickFixBranches: vi.fn(async () => ["main"]),
      listRemoteBranches: vi.fn(async () => ["main"]),
      resolveProject: vi.fn(async () => ({ projectId: 1, projectPath: "g/p" })),
      createPullRequestForWorkspace: vi.fn(async () => ({})),
    };
    const gitlabAuditLogStore = {
      query: vi.fn(() => ({ entries: [], total: 0 })),
      getStats: vi.fn(() => ({ total: 0 })),
    };
    const connections = [connection("gl-a", "profile-a"), connection("gl-b", "profile-b")];
    const state = { settings: { integrations: { gitlab: { connections } } }, workspaces: [] };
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
  async function promote(result: Record<string, unknown>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws: Record<string, any> = {
      id: "qf",
      profileId: "p1",
      cwd: "/w",
      quickfix: { connectionId: "gl-1", parentWorkspaceId: "parent" },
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
