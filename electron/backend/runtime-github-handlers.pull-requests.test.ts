import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as githubIssueContext from "./github-issue-context.js";
import { GitHubHttpError } from "./github-api.js";
import { gitHubProjectPageRetryMessage } from "../shared/github-project.js";
import { createOperationRegistry } from "./operation-registry.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";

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

test("a paired phone creates issues only for its own profile and inside the configured scope", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", repositoryFilters: ["Acme/Widgets"] };
  const createIssue = vi.fn().mockResolvedValue({ state: "uncertain" });
  let profileId: string | null = null;
  const handlers = createGitHubHandlers({
    github: { createIssue },
    getState: () => ({}),
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const request = { connectionId: "gh", repository: "acme/widgets", title: "A new issue", body: "" };
  await expect(handlers.createGitHubIssue(request, "remote:one", "mobile")).rejects.toThrow("bound to a profile");
  profileId = "p2";
  await expect(handlers.createGitHubIssue(request, "remote:one", "mobile")).rejects.toThrow(
    "belongs to another profile",
  );
  profileId = "p1";
  await expect(
    handlers.createGitHubIssue({ ...request, repository: "acme/other" }, "remote:one", "mobile"),
  ).resolves.toMatchObject({ state: "rejected" });
  expect(createIssue).not.toHaveBeenCalled();
  await expect(handlers.createGitHubIssue(request, "remote:one", "mobile")).resolves.toEqual({ state: "uncertain" });
  expect(createIssue).toHaveBeenCalledExactlyOnceWith(account, "mock-token", request, expect.any(Function));
});

test("a paired phone closes and restates an issue in scope, and linked work follows", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", repositoryFilters: ["acme/widgets"] };
  const ref = { origin: "https://github.com", connectionId: "gh", issueId: "900" };
  const state = { workspaces: [{ profileId: "p1", githubWorkItems: [{ ref, status: "open" }] }] };
  const issue = { id: "900", state: "closed" };
  const updateIssue = vi.fn().mockResolvedValue({ state: "confirmed", issue });
  const setIssueStatus = vi.fn().mockResolvedValue({ state: "uncertain" });
  let profileId: string | null = "p1";
  const handlers = createGitHubHandlers({
    github: { updateIssue, setIssueStatus },
    getState: () => state,
    getViewerProfileId: () => profileId,
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    store: { mutate: async (mutator: (draft: typeof state) => void) => mutator(state) },
    broadcastState: vi.fn(),
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const target = {
    connectionId: "gh",
    repository: "acme/widgets",
    number: 42,
    issueId: "900",
    expectedUpdatedAt: "2026-03-01T04:20:00Z",
  };
  const close = { ...target, action: "close", reason: "completed" } as const;
  const status = { ...target, statusId: "done" };
  await expect(handlers.updateGitHubIssue(close, "remote:one")).rejects.toThrow("from the desktop");
  await expect(handlers.setGitHubIssueStatus(status, "remote:one")).rejects.toThrow("from the desktop");
  await expect(
    handlers.updateGitHubIssue({ ...close, repository: "acme/other" }, "remote:one", "mobile"),
  ).rejects.toThrow("configured GitHub scope");
  await expect(
    handlers.setGitHubIssueStatus({ ...status, repository: "acme/other" }, "remote:one", "mobile"),
  ).rejects.toThrow("configured GitHub scope");
  profileId = null;
  await expect(handlers.setGitHubIssueStatus(status, "remote:one", "mobile")).rejects.toThrow("bound to a profile");
  expect(updateIssue).not.toHaveBeenCalled();
  expect(setIssueStatus).not.toHaveBeenCalled();
  profileId = "p1";
  await handlers.updateGitHubIssue(close, "remote:one", "mobile");
  expect(state.workspaces[0].githubWorkItems[0].status).toBe("closed");
  await expect(handlers.setGitHubIssueStatus(status, "remote:one", "mobile")).resolves.toEqual({ state: "uncertain" });
});

test("a paired phone follows a pull request only inside the connection scope", async () => {
  const account = { id: "gh", profileId: "p1", tokenRef: "ref", repositoryFilters: ["acme/widgets"] };
  const result = { prKey: "gh:acme/widgets:42", repository: "acme/widgets", number: 42 };
  const setPullRequestFollow = vi.fn(async () => undefined);
  const findPullRequestByReference = vi.fn(async () => ({ result }));
  const handlers = createGitHubHandlers({
    github: { findPullRequestByReference, setPullRequestFollow, isPullRequestFollowed: () => true },
    getState: () => ({}),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
  } as unknown as Parameters<typeof createGitHubHandlers>[0]);
  const request = { connectionId: "gh", reference: "acme/widgets#42", follow: true };
  await expect(
    handlers.setGitHubPullRequestFollow({ ...request, reference: "acme/other#1" }, "remote:one", "mobile"),
  ).rejects.toThrow("configured GitHub scope");
  await expect(handlers.setGitHubPullRequestFollow(request, "desktop", "mobile")).rejects.toThrow("bound to a profile");
  expect(findPullRequestByReference).not.toHaveBeenCalled();
  await expect(handlers.setGitHubPullRequestFollow(request, "remote:one", "mobile")).resolves.toEqual({
    followed: true,
  });
});
