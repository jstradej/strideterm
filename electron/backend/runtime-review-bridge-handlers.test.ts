import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AzureDevOpsManager } from "./azure-devops-manager.js";
import { createAzureApi } from "./azure-devops-api.js";
import { GitHubReviewPublishUncertainError } from "./github-comment-publish-error.js";
import { createReviewBridgeHandlers } from "./runtime-review-bridge-handlers.js";
import { createReviewGitService } from "./review-git/service.js";
import { createReviewBridgeStore } from "./review-bridge-store.js";

const tempPaths: string[] = [];
const openStores: Array<{ close: () => Promise<void> }> = [];

test("publishes only the reserved inline drafts with the confirmed GitHub decision", async () => {
  const drafts = [{ body: "Please update this line", anchor: { version: 1 } }];
  const selection = [{ draftId: "draft-1", draftUpdatedAt: "draft-version", queueUpdatedAt: "queue-version" }];
  const submitInlinePullRequestReview = vi.fn(async () => ({ reviewId: 1 }));
  const syncGitHubInlineReview = vi.fn(
    async (
      _prKey: string,
      _selection: typeof selection,
      publish: (entries: typeof drafts, operationId: string) => Promise<unknown>,
    ) => publish(drafts, "reserved-operation"),
  );
  const syncPendingDrafts = vi.fn();
  const assertPrInViewerProfile = vi.fn();
  const broadcastState = vi.fn();
  const handlers = createReviewBridgeHandlers({
    github: { submitInlinePullRequestReview },
    getViewerProfileId: () => "profile-a",
    reviewBridgeStore: { syncGitHubInlineReview, syncPendingDrafts },
    assertPrInViewerProfile,
    refreshGitHub: vi.fn(async () => {}),
    broadcastState,
    getPayload: () => ({ updated: true }),
  } as unknown as Parameters<typeof createReviewBridgeHandlers>[0]);
  const request = { prKey: "github:pr", event: "REQUEST_CHANGES", body: "Review summary", selection } as const;
  assertPrInViewerProfile.mockImplementationOnce(() => {
    throw new Error("Cross-profile refused");
  });
  await expect(handlers.syncGitHubInlineReview(request, "remote:viewer")).rejects.toThrow("Cross-profile refused");
  expect(syncGitHubInlineReview).not.toHaveBeenCalled();

  await expect(handlers.syncGitHubInlineReview(request, "remote:viewer")).resolves.toEqual({ updated: true });
  expect(assertPrInViewerProfile).toHaveBeenLastCalledWith("github:pr", "remote:viewer");
  expect(syncGitHubInlineReview).toHaveBeenCalledWith("github:pr", selection, expect.any(Function), "REQUEST_CHANGES");
  expect(submitInlinePullRequestReview).toHaveBeenCalledExactlyOnceWith({
    prKey: "github:pr",
    event: "REQUEST_CHANGES",
    body: "Review summary",
    drafts,
    reservedOperationId: "reserved-operation",
    viewerProfileId: "profile-a",
  });
  expect(syncPendingDrafts).not.toHaveBeenCalled();
  expect(broadcastState).toHaveBeenCalledTimes(1);
});

test("routes a post-as-general request, validated and profile-checked, to the store", async () => {
  const postDraftAsGeneralComment = vi.fn(async () => ({}));
  const createDraftComment = vi.fn();
  const assertPrInViewerProfile = vi.fn();
  const handlers = createReviewBridgeHandlers({
    reviewBridgeStore: { postDraftAsGeneralComment, createDraftComment },
    assertPrInViewerProfile,
    broadcastState: vi.fn(),
    getPayload: () => ({ updated: true }),
  } as unknown as Parameters<typeof createReviewBridgeHandlers>[0]);
  const request = {
    prKey: "github:pr",
    postAsGeneral: { commentKey: "comment", draftId: "draft", draftUpdatedAt: "version" },
  };
  await expect(
    handlers.createReviewBridgeDraftComment({ ...request, body: "smuggled" }, "remote:viewer"),
  ).rejects.toThrow();
  await expect(handlers.createReviewBridgeDraftComment(request, "remote:viewer")).resolves.toEqual({ updated: true });
  expect(assertPrInViewerProfile).toHaveBeenCalledWith("github:pr", "remote:viewer");
  expect(postDraftAsGeneralComment).toHaveBeenCalledExactlyOnceWith(request);
  expect(createDraftComment).not.toHaveBeenCalled();
});

test("re-reads the GitHub PR after an uncertain batch without repeating the write", async () => {
  const uncertain = new GitHubReviewPublishUncertainError(new Error("Response lost"));
  const submitInlinePullRequestReview = vi.fn().mockRejectedValue(uncertain);
  const assertPrInViewerProfile = vi.fn();
  const refreshGitHub = vi.fn().mockRejectedValue(new Error("Readback unavailable"));
  const broadcastState = vi.fn();
  const syncGitHubInlineReview = vi.fn(
    async (_key: string, _selection: unknown, publish: (drafts: unknown[], id: string) => Promise<unknown>) =>
      publish([], "reserved-operation"),
  );
  const handlers = createReviewBridgeHandlers({
    github: { submitInlinePullRequestReview },
    reviewBridgeStore: { syncGitHubInlineReview },
    assertPrInViewerProfile,
    refreshGitHub,
    broadcastState,
  } as unknown as Parameters<typeof createReviewBridgeHandlers>[0]);
  const request = {
    prKey: "github:pr",
    event: "COMMENT" as const,
    selection: [{ draftId: "draft", draftUpdatedAt: "draft-version", queueUpdatedAt: "queue-version" }],
  };
  await expect(handlers.syncGitHubInlineReview(request, "viewer")).rejects.toBe(uncertain);
  expect(refreshGitHub).toHaveBeenCalledOnce();
  expect(submitInlinePullRequestReview).toHaveBeenCalledTimes(1);
  expect(broadcastState).toHaveBeenCalledTimes(1);

  assertPrInViewerProfile
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw new Error("Viewer profile changed");
    });
  await expect(handlers.syncGitHubInlineReview(request, "viewer")).rejects.toBe(uncertain);
  expect(refreshGitHub).toHaveBeenCalledTimes(1);

  assertPrInViewerProfile
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw new Error("Viewer profile changed");
    });
  await expect(handlers.syncGitHubInlineReview(request, "viewer")).rejects.toThrow("Viewer profile changed");
  expect(submitInlinePullRequestReview).toHaveBeenCalledTimes(2);
});

afterEach(async () => {
  await Promise.all(openStores.splice(0).map((store) => store.close()));
  await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, { recursive: true, force: true })));
});

test("local review mutations check the viewer's PR before making a store write", async () => {
  const calls: string[] = [];
  const save = async (payload: { prKey: string }) => {
    calls.push(payload.prKey);
  };
  const handlers = createReviewBridgeHandlers({
    getState: () => {
      throw new Error("Local draft handlers do not read app state");
    },
    azure: {},
    github: {},
    git: {},
    reviewBridgeStore: {
      saveDraftResponse: save,
      queueDraftResponse: save,
      deleteDraft: save,
      deleteComment: save,
      replyWithCodeChanges: save,
    },
    getPayload: () => ({}),
    broadcastState: () => {},
    refreshAzure: async () => {},
    refreshGitHub: async () => {},
    refreshGit: async () => {},
    assertWorkspaceInViewerProfile: () => {},
    assertPrInViewerProfile: (prKey, viewer) => {
      if (viewer === "review-window" && prKey !== "github:own") throw new Error("Cross-profile refused");
    },
  });
  const actions = [
    handlers.saveReviewBridgeDraft,
    handlers.queueReviewBridgeDraft,
    handlers.deleteReviewBridgeDraft,
    handlers.deleteReviewBridgeComment,
    handlers.replyWithCodeChanges,
  ];
  for (const run of actions) {
    await expect(run({ prKey: "github:other" }, "review-window")).rejects.toThrow("Cross-profile refused");
  }
  expect(calls).toEqual([]);
  for (const run of actions) await run({ prKey: "github:own" }, "review-window");
  expect(calls).toEqual(Array(5).fill("github:own"));
});

// review-bridge/pull-request/sync moved into slotAwareRoute this round: it
// publishes queued draft comments to the PR provider (an externally visible side
// effect), so it must refuse a prKey outside the caller viewer's profile
// (#32/#58/#63). The guard is delegated to the runtime's assertPrInViewerProfile.
describe("syncReviewBridgePullRequest — cross-profile viewer guard", () => {
  function makeHandlers() {
    const syncPendingDrafts = vi.fn(async () => {});
    const refreshAzure = vi.fn(async () => {});
    const refreshGitHub = vi.fn(async () => {});
    // Stand-in for runtime.assertPrInViewerProfile: PR "azure:pr1" is in p1.
    const assertPrInViewerProfile = vi.fn((prKey: string, windowId: string | undefined) => {
      const callerProfile = windowId === "remote:sess-b" ? "p2" : windowId === "remote:sess-a" ? "p1" : null;
      if (!callerProfile) return;
      if (prKey === "azure:pr1" && callerProfile !== "p1") {
        throw new Error(`Cross-profile refused: pull request ${prKey} is not in profile ${callerProfile}.`);
      }
    });
    const handlers = createReviewBridgeHandlers({
      azure: { addPullRequestComment: vi.fn(async () => {}), findSummary: () => null },
      github: { addPullRequestComment: vi.fn(async () => {}), findSummary: () => null },
      reviewBridgeStore: { getPullRequestContext: () => ({ provider: "azure-devops" }), syncPendingDrafts },
      getPayload: () => ({}),
      broadcastState: vi.fn(),
      refreshAzure,
      refreshGitHub,
      refreshGit: vi.fn(async () => {}),
      assertWorkspaceInViewerProfile: vi.fn(),
      assertPrInViewerProfile,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, syncPendingDrafts, assertPrInViewerProfile };
  }

  test("refuses to publish drafts for a PR outside the caller's profile", async () => {
    const { handlers, syncPendingDrafts } = makeHandlers();
    await expect(handlers.syncReviewBridgePullRequest({ prKey: "azure:pr1" }, "remote:sess-b")).rejects.toThrow(
      /Cross-profile/,
    );
    // The guard runs BEFORE any provider publish.
    expect(syncPendingDrafts).not.toHaveBeenCalled();
  });

  test("allows sync for the caller's own profile", async () => {
    const { handlers, syncPendingDrafts } = makeHandlers();
    await handlers.syncReviewBridgePullRequest({ prKey: "azure:pr1" }, "remote:sess-a");
    expect(syncPendingDrafts).toHaveBeenCalledTimes(1);
  });

  test("Publish / Retry refuses a draft whose inline anchor went stale, instead of posting it at a guessed line", async () => {
    const addPullRequestComment = vi.fn(async () => {});
    const failures: string[] = [];
    const syncPendingDrafts = vi.fn(async (_prKey: string, publish: (entry: unknown) => Promise<unknown>) => {
      await publish({
        body: "text",
        remoteThreadId: null,
        comment: { filePath: "gone.ts", lineNumber: 4, anchorStale: true },
      }).catch((error: Error) => failures.push(error.message));
    });
    const handlers = createReviewBridgeHandlers({
      azure: { addPullRequestComment, findSummary: () => null },
      github: { addPullRequestComment, findSummary: () => null },
      reviewBridgeStore: { getPullRequestContext: () => ({ provider: "azure-devops" }), syncPendingDrafts },
      getPayload: () => ({}),
      broadcastState: vi.fn(),
      refreshAzure: vi.fn(async () => {}),
      refreshGitHub: vi.fn(async () => {}),
      refreshGit: vi.fn(async () => {}),
      assertWorkspaceInViewerProfile: vi.fn(),
      assertPrInViewerProfile: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    await handlers.syncReviewBridgePullRequest({ prKey: "azure:pr1" });

    expect(addPullRequestComment).not.toHaveBeenCalled();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("gone.ts:4");
    expect(failures[0]).toContain("stale");
  });

  test("desktop IPC (no viewer id) is unaffected", async () => {
    const { handlers, syncPendingDrafts } = makeHandlers();
    await handlers.syncReviewBridgePullRequest({ prKey: "azure:pr1" });
    expect(syncPendingDrafts).toHaveBeenCalledTimes(1);
  });

  /**
   * Publishing through "Push & publish" now runs as a review Git operation; the
   * push itself is stubbed (nothing to push), so what is under test is only how
   * a queued draft's inline location reaches the provider.
   */
  async function pushAndPublish({
    store,
    state,
    azure,
    github,
  }: {
    store: unknown;
    state: { workspaces: unknown[] };
    azure: Record<string, unknown>;
    github: Record<string, unknown>;
  }) {
    const upToDate = { status: "up-to-date", message: "same", headSha: "", previousHeadSha: "" };
    const manager = (provider: Record<string, unknown>) => ({
      buildReviewSubject: () => ({}),
      pushReviewWorkspace: vi.fn(async () => upToDate),
      ...provider,
    });
    const service = createReviewGitService({
      getState: () => state as never,
      azure: manager(azure),
      github: manager(github),
      reviewBridgeStore: store as never,
      refreshGit: async () => {},
      refreshAzure: async () => {},
      refreshGitHub: async () => {},
      broadcastState: () => {},
      emit: () => {},
      auditStores: {},
      log: { info() {}, warn() {}, error() {} },
    });
    const started = service.start(
      { kind: "push-and-publish", workspaceId: "review-workspace" },
      { profileId: "default", requester: { source: "ui" } },
    );
    await service.operations.idle();
    return service.lookup(started.operationId, "default", "review-workspace") as {
      status: string;
      operation: { result: { publish: { published: string[]; failed: unknown[] } } };
    };
  }

  test.each([
    { publishMode: "sync", lineSide: "old" },
    { publishMode: "sync", lineSide: "new" },
    { publishMode: "push", lineSide: "old" },
    { publishMode: "push", lineSide: "new" },
  ] as const)(
    "preserves inline comment location through real store, $publishMode path, and ADO request ($lineSide side)",
    async ({ publishMode, lineSide }) => {
      const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-publish-location-"));
      tempPaths.push(rootPath);
      const prKey = "ado-main:repo-1:42";
      const connection = {
        id: "ado-main",
        orgUrl: "https://dev.azure.com/acme",
        login: "reviewer@example.com",
        tokenRef: "ado-token",
      };
      const store = await createReviewBridgeStore(rootPath);
      openStores.push(store);
      await store.syncPullRequest({
        provider: "azure-devops",
        prKey,
        connectionId: connection.id,
        project: { id: "project-1", name: "Platform" },
        repository: { id: "repo-1", name: "web-app" },
        pullRequest: { id: 42, title: "Inline location", status: "active", sourceRefName: "refs/heads/feature" },
        threads: [],
      });
      await store.createDraftComment({
        prKey,
        body: "The parser can throw here.",
        filePath: "src/parser.ts",
        lineNumber: 42,
        lineSide,
        autoQueue: true,
      });

      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return { ok: true, status: 200, json: async () => ({ id: 900 }) } as Response;
      });
      const manager = Object.create(AzureDevOpsManager.prototype) as Record<string, unknown>;
      manager.api = createAzureApi(fetchImpl as typeof fetch);
      manager.ensurePullRequestDetail = async () => ({
        connectionId: connection.id,
        project: { id: "project-1", name: "Platform" },
        repository: { id: "repo-1", name: "web-app" },
        pullRequest: { id: 42 },
      });
      manager.findAzureConnection = () => connection;
      manager.credentialStore = { getSecret: () => "test-token" };
      manager.setAuditContext = vi.fn();

      const azure = {
        addPullRequestComment: (input: Parameters<AzureDevOpsManager["addPullRequestComment"]>[0]) =>
          AzureDevOpsManager.prototype.addPullRequestComment.call(manager, input),
        findSummary: () => null,
      };
      const state = {
        workspaces: [
          {
            id: "review-workspace",
            cwd: rootPath,
            review: {
              provider: "azure-devops",
              prKey,
              pullRequest: { sourceRefName: "refs/heads/feature" },
            },
          },
        ],
      };

      let published = 0;
      if (publishMode === "sync") {
        const handlers = createReviewBridgeHandlers({
          azure,
          github: { addPullRequestComment: vi.fn(), findSummary: () => null },
          reviewBridgeStore: store,
          getState: () => state,
          getPayload: () => ({}),
          broadcastState: vi.fn(),
          refreshAzure: vi.fn(async () => {}),
          refreshGitHub: vi.fn(async () => {}),
          refreshGit: vi.fn(async () => {}),
          assertWorkspaceInViewerProfile: vi.fn(),
          assertPrInViewerProfile: vi.fn(),
          git: { execGit: vi.fn(async () => ({ stdout: "0" })) },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        await handlers.syncReviewBridgePullRequest({ prKey });
      } else {
        const looked = await pushAndPublish({
          store,
          state,
          azure,
          github: { addPullRequestComment: vi.fn(), findSummary: () => null },
        });
        published = looked.operation.result.publish.published.length;
        // The push and the comment are reported separately, and nothing failed.
        expect(looked.operation.result.publish.failed).toEqual([]);
      }

      const publishedContext = await store.getPullRequestContext(prKey);
      await store.close();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/pullRequests/42/threads?");
      expect(requests[0].body.threadContext).toMatchObject({
        filePath: "/src/parser.ts",
        ...(lineSide === "old"
          ? {
              leftFileStart: { line: 42, offset: 1 },
              leftFileEnd: { line: 42, offset: 1 },
            }
          : {
              rightFileStart: { line: 42, offset: 1 },
              rightFileEnd: { line: 42, offset: 1 },
            }),
      });
      expect(publishedContext?.comments).toHaveLength(0);
      expect(publishedContext?.syncQueue).toHaveLength(0);
      if (publishMode === "push") expect(published).toBe(1);
    },
  );

  test.each(["sync", "push"] as const)(
    "hands the inline comment location to GitHub through the real store and %s path",
    async (publishMode) => {
      const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-publish-github-"));
      tempPaths.push(rootPath);
      const prKey = "gh-main:acme:web:42";
      const store = await createReviewBridgeStore(rootPath);
      openStores.push(store);
      await store.syncPullRequest({
        provider: "github",
        prKey,
        connectionId: "gh-main",
        repository: { id: "", name: "web" },
        pullRequest: { id: 42, title: "Inline location", status: "open", sourceRefName: "feature" },
        threads: [],
        githubDiffRevision: {
          headSha: "confirmed-head",
          baseSha: "confirmed-base",
          accountId: "account-1",
          repositoryId: "101",
          profileId: "default",
          apiOrigin: "https://api.github.com",
        },
        changedFiles: [
          {
            path: "src/parser.ts",
            additions: 1,
            deletions: 1,
            patch: "@@ -42 +42 @@\n-old parser\n+new parser",
          },
        ],
      });
      await store.createDraftComment({
        prKey,
        body: "The parser can throw here.",
        filePath: "src/parser.ts",
        lineNumber: 42,
        lineSide: "old",
        autoQueue: true,
      });

      const addPullRequestComment = vi.fn(async ({ reservedOperationId }: { reservedOperationId: string }) => ({
        kind: "github-comment",
        auditOperationId: reservedOperationId,
        commentId: 501,
        targetUrl: "https://api.github.com/repos/acme/web/pulls/42",
      }));
      const state = {
        workspaces: [
          {
            id: "review-workspace",
            cwd: rootPath,
            review: { provider: "github", prKey, pullRequest: { sourceRefName: "feature" } },
          },
        ],
      };
      const github = {
        addPullRequestComment,
        findSummary: () => null,
        pushReviewWorkspace: vi.fn(async () => ({ status: "up-to-date", headSha: "confirmed-head" })),
      };

      if (publishMode === "sync") {
        const handlers = createReviewBridgeHandlers({
          azure: { addPullRequestComment: vi.fn(), findSummary: () => null },
          github,
          reviewBridgeStore: store,
          getState: () => state,
          getPayload: () => ({}),
          broadcastState: vi.fn(),
          refreshAzure: vi.fn(async () => {}),
          refreshGitHub: vi.fn(async () => {}),
          refreshGit: vi.fn(async () => {}),
          assertWorkspaceInViewerProfile: vi.fn(),
          assertPrInViewerProfile: vi.fn(),
          git: { execGit: vi.fn(async () => ({ stdout: "0" })) },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        await handlers.syncReviewBridgePullRequest({ prKey });
      } else {
        await pushAndPublish({
          store,
          state,
          azure: { addPullRequestComment: vi.fn(), findSummary: () => null },
          github,
        });
      }
      await store.close();

      expect(addPullRequestComment).toHaveBeenCalledTimes(1);
      expect(addPullRequestComment).toHaveBeenCalledWith({
        prKey,
        body: "The parser can throw here.",
        threadId: null,
        filePath: "src/parser.ts",
        lineNumber: 42,
        lineSide: "old",
        reservedOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        ...(publishMode === "push" && { viewerProfileId: "default" }),
        diffAnchor: expect.objectContaining({
          headSha: "confirmed-head",
          path: "src/parser.ts",
          line: 42,
          side: "old",
        }),
      });
    },
  );
});

describe("syncReviewBridgePullRequest — provider routing (registry)", () => {
  function setup(recordedProvider: unknown, githubKnows = false) {
    const managers = {
      azure: { addPullRequestComment: vi.fn(async () => {}), findSummary: () => null },
      github: { addPullRequestComment: vi.fn(async () => {}), findSummary: () => (githubKnows ? {} : null) },
      gitlab: {
        addPullRequestComment: vi.fn(async () => {}),
        publishReviewDrafts: vi.fn(async () => ({})),
        findSummary: () => null,
      },
    };
    const refresh = { azure: vi.fn(async () => {}), github: vi.fn(async () => {}), gitlab: vi.fn(async () => {}) };
    const anchor = {
      v: 2,
      provider: "gitlab",
      baseSha: "b",
      startSha: "s",
      headSha: "h",
      oldPath: "a.ts",
      newPath: "a.ts",
      newLine: 3,
      side: "right",
    };
    const entry = {
      body: "text",
      remoteThreadId: null,
      parentCommentId: 2,
      comment: { filePath: "a.ts", lineNumber: 3, anchor },
    };
    const syncPendingDrafts = vi.fn(async (_prKey: string, publish: (entry: unknown) => Promise<unknown>) => {
      await publish(entry);
    });
    const handlers = createReviewBridgeHandlers({
      ...managers,
      reviewBridgeStore: {
        getPullRequestContext: () => (recordedProvider === undefined ? null : { provider: recordedProvider }),
        syncPendingDrafts,
      },
      getPayload: () => ({}),
      broadcastState: vi.fn(),
      refreshAzure: refresh.azure,
      refreshGitHub: refresh.github,
      refreshGitLab: refresh.gitlab,
      refreshGit: vi.fn(async () => {}),
      assertWorkspaceInViewerProfile: vi.fn(),
      assertPrInViewerProfile: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, managers, refresh };
  }

  test("a GitLab merge request publishes through the GitLab manager and refreshes only GitLab", async () => {
    const { handlers, managers, refresh } = setup("gitlab");
    await handlers.syncReviewBridgePullRequest({ prKey: "gl:1:2" });
    // Per-item publication with receipts lives in the GitLab manager; the generic payload path is not used.
    expect(managers.gitlab.publishReviewDrafts).toHaveBeenCalledWith({ action: "queued", prKey: "gl:1:2" });
    expect(managers.gitlab.addPullRequestComment).not.toHaveBeenCalled();
    expect(managers.azure.addPullRequestComment).not.toHaveBeenCalled();
    expect(managers.github.addPullRequestComment).not.toHaveBeenCalled();
    expect(refresh.gitlab).toHaveBeenCalledTimes(1);
    expect(refresh.azure).not.toHaveBeenCalled();
    expect(refresh.github).not.toHaveBeenCalled();
  });

  test("a GitHub pull request keeps the body/threadId payload and the GitHub refresh (unchanged)", async () => {
    const { handlers, managers, refresh } = setup("github");
    await handlers.syncReviewBridgePullRequest({ prKey: "gh:1" });
    expect(managers.github.addPullRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({ prKey: "gh:1", body: "text", threadId: null, filePath: "a.ts", lineNumber: 3 }),
    );
    expect(refresh.github).toHaveBeenCalledTimes(1);
    expect(refresh.azure).not.toHaveBeenCalled();
  });

  test("an Azure DevOps pull request keeps the content/parentCommentId payload and the Azure refresh (unchanged)", async () => {
    const { handlers, managers, refresh } = setup("azure-devops");
    await handlers.syncReviewBridgePullRequest({ prKey: "az:1" });
    expect(managers.azure.addPullRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({ prKey: "az:1", content: "text", parentCommentId: 2 }),
    );
    expect(refresh.azure).toHaveBeenCalledTimes(1);
  });

  test("a PR the store has no context for is routed by the manager that knows it", async () => {
    const { handlers, managers } = setup(undefined, true);
    await handlers.syncReviewBridgePullRequest({ prKey: "gh:9" });
    expect(managers.github.addPullRequestComment).toHaveBeenCalledTimes(1);
  });

  test("an unknown PR or provider is an error, never Azure DevOps", async () => {
    const unknownPr = setup(undefined);
    await expect(unknownPr.handlers.syncReviewBridgePullRequest({ prKey: "x:1" })).rejects.toThrow(/not known/);
    const unknownProvider = setup("bitbucket");
    await expect(unknownProvider.handlers.syncReviewBridgePullRequest({ prKey: "x:1" })).rejects.toThrow(
      /Unknown review provider/,
    );
    expect(unknownPr.managers.azure.addPullRequestComment).not.toHaveBeenCalled();
    expect(unknownProvider.managers.azure.addPullRequestComment).not.toHaveBeenCalled();
  });
});

describe("createReviewBridgeDraftComment — GitLab anchor", () => {
  function setup(provider: string, resolved: unknown) {
    const createDraftComment = vi.fn(async () => {});
    const resolveInlineAnchor = vi.fn(async () => resolved);
    const handlers = createReviewBridgeHandlers({
      azure: {},
      github: {},
      gitlab: { resolveInlineAnchor },
      reviewBridgeStore: { getPullRequestContext: () => ({ provider }), createDraftComment },
      getPayload: () => ({}),
      broadcastState: vi.fn(),
      refreshAzure: vi.fn(),
      refreshGitHub: vi.fn(),
      refreshGitLab: vi.fn(),
      refreshGit: vi.fn(),
      assertWorkspaceInViewerProfile: vi.fn(),
      assertPrInViewerProfile: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { handlers, createDraftComment, resolveInlineAnchor };
  }
  const pick = { oldPath: "a.ts", newPath: "a.ts", side: "right", newLine: 3, headSha: "client-supplied" };
  const resolvedAnchor = { v: 2, provider: "gitlab", headSha: "backend-resolved" };

  test("the backend resolves the anchor itself: a client-supplied SHA is never stored", async () => {
    const { handlers, createDraftComment, resolveInlineAnchor } = setup("gitlab", { ok: true, anchor: resolvedAnchor });
    await handlers.createReviewBridgeDraftComment({ prKey: "gl:1:2", body: "x", anchor: pick });
    expect(resolveInlineAnchor).toHaveBeenCalledWith("gl:1:2", {
      oldPath: "a.ts",
      newPath: "a.ts",
      side: "right",
      oldLine: undefined,
      newLine: 3,
      lineRange: undefined,
    });
    expect(createDraftComment).toHaveBeenCalledWith(expect.objectContaining({ anchor: resolvedAnchor, body: "x" }));
  });

  test("a line the diff cannot anchor is reported, nothing is stored", async () => {
    const { handlers, createDraftComment } = setup("gitlab", {
      ok: false,
      reason: "not-in-diff",
      message: "Not in the diff.",
    });
    await expect(handlers.createReviewBridgeDraftComment({ prKey: "gl:1:2", body: "x", anchor: pick })).rejects.toThrow(
      "Not in the diff.",
    );
    expect(createDraftComment).not.toHaveBeenCalled();
  });

  test("does not anchor a click made on a diff that changed during the request", async () => {
    const { handlers, createDraftComment } = setup("gitlab", {
      ok: true,
      anchor: { ...resolvedAnchor, baseSha: "base", startSha: "target" },
    });
    await expect(
      handlers.createReviewBridgeDraftComment({
        prKey: "gl:1:2",
        body: "x",
        anchor: pick,
        expectedGitLabDiffRefs: { baseSha: "base", startSha: "target", headSha: "older-head" },
      }),
    ).rejects.toThrow("The GitLab diff changed");
    expect(createDraftComment).not.toHaveBeenCalled();
  });

  test("an anchor on a non-GitLab pull request is refused", async () => {
    const { handlers, createDraftComment } = setup("github", { ok: true, anchor: resolvedAnchor });
    await expect(handlers.createReviewBridgeDraftComment({ prKey: "gh:1", body: "x", anchor: pick })).rejects.toThrow(
      /Only a GitLab comment/,
    );
    expect(createDraftComment).not.toHaveBeenCalled();
  });
});
