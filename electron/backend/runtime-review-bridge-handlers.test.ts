import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AzureDevOpsManager } from "./azure-devops-manager.js";
import { createAzureApi } from "./azure-devops-api.js";
import { createReviewBridgeHandlers } from "./runtime-review-bridge-handlers.js";
import { createReviewGitService } from "./review-git/service.js";
import { createReviewBridgeStore } from "./review-bridge-store.js";

const tempPaths: string[] = [];
const openStores: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openStores.splice(0).map((store) => store.close()));
  await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, { recursive: true, force: true })));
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
      });
      await store.createDraftComment({
        prKey,
        body: "The parser can throw here.",
        filePath: "src/parser.ts",
        lineNumber: 42,
        lineSide: "old",
        autoQueue: true,
      });

      const addPullRequestComment = vi.fn(async () => {});
      const state = {
        workspaces: [
          {
            id: "review-workspace",
            cwd: rootPath,
            review: { provider: "github", prKey, pullRequest: { sourceRefName: "feature" } },
          },
        ],
      };
      const github = { addPullRequestComment, findSummary: () => null };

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

  test("an anchor on a non-GitLab pull request is refused", async () => {
    const { handlers, createDraftComment } = setup("github", { ok: true, anchor: resolvedAnchor });
    await expect(handlers.createReviewBridgeDraftComment({ prKey: "gh:1", body: "x", anchor: pick })).rejects.toThrow(
      /Only a GitLab comment/,
    );
    expect(createDraftComment).not.toHaveBeenCalled();
  });
});
