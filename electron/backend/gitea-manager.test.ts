import { expect, it, vi } from "vitest";
import { GiteaManager } from "./gitea-manager.js";
import { createGiteaHandlers } from "./runtime-gitea-handlers.js";

const key = "c1:team/repo:7";
const pr = {
  id: 27,
  number: 7,
  title: "Current",
  state: "open",
  user: { login: "sam" },
  updated_at: "2026-12-10T12:00:00Z",
  base: { repo: { id: 3, full_name: "team/repo" }, ref: "main", sha: "a".repeat(40) },
  head: { ref: "fix", sha: "b".repeat(40) },
};

function harness(fetchImpl: typeof fetch, repositoryFilters: string[] = []) {
  const syncPullRequest = vi.fn(async () => {});
  const manager = new GiteaManager({
    credentialStore: {
      getSecret: () => "test-token",
      setSecret: vi.fn(),
      hasSecret: () => true,
      deleteSecret: vi.fn(),
      listRefs: () => [],
      isEncryptionAvailable: () => true,
    },
    connections: () => [
      {
        id: "c1",
        profileId: "default",
        enabled: true,
        hostUrl: "https://gitea.example.com",
        label: "Gitea",
        tokenRef: "c1",
        currentUserLogin: "lee",
        currentUserName: "Lee",
        currentUserId: "42",
        version: "",
        repositoryFilters,
        pollSeconds: 60,
        reviewRoot: "",
      },
    ],
    reviewStore: {
      getState: () => ({}),
      getTrackedPullRequest: () => null,
      upsertConnectionState: vi.fn(),
      upsertTrackedPullRequest: vi.fn(),
    },
    reviewBridgeStore: { syncPullRequest },
    fetchImpl,
  });
  return { manager, syncPullRequest };
}

it("reads each Gitea PR once when adjacent search pages overlap", async () => {
  let pulls = 0;
  let pages = 0;
  const { manager } = harness(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/repos/issues/search")) {
      pages++;
      return Response.json([{ number: 7, repository: { full_name: pages === 1 ? "Team/Repo" : "team/repo" } }], {
        headers: { "x-total-count": "2" },
      });
    }
    if (path.endsWith("/pulls/7")) {
      pulls++;
      return Response.json(pr);
    }
    return Response.json([]);
  });
  await manager.sync();
  expect(pages).toBe(2);
  expect(pulls).toBe(1);
  expect(manager.getSnapshot().pullRequests[key]).toBeDefined();
});

it("a late Gitea detail cannot overwrite a newer snapshot or sync old threads", async () => {
  let release!: (_value: Response) => void;
  const delayed = new Promise<Response>((resolve) => (release = resolve));
  let pulls = 0;
  const { manager, syncPullRequest } = harness(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/pulls/7")) {
      if (++pulls === 1) return delayed;
      return Response.json(pr);
    }
    return Response.json([]);
  });
  const first = manager.ensurePullRequestDetail(key);
  await manager.ensurePullRequestDetail(key);
  release(Response.json({ ...pr, title: "Old" }));
  await first;
  expect(manager.getSnapshot().pullRequests[key]).toMatchObject({ pullRequest: { title: "Current" } });
  expect(syncPullRequest).toHaveBeenCalledTimes(1);
});

function issueHandlers(fetchImpl: typeof fetch, viewerProfile: string, repositoryFilters: string[] = []) {
  const { manager } = harness(fetchImpl, repositoryFilters);
  return createGiteaHandlers({
    gitea: manager,
    getViewerProfileId: () => viewerProfile,
  } as unknown as Parameters<typeof createGiteaHandlers>[0]);
}
const createIssue = {
  operation: "create-issue" as const,
  connectionId: "c1",
  repository: "team/repo",
  title: "A new issue",
  body: "",
};

it("creates a Gitea issue only for the viewer's profile and inside the repository filters", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ number: 9 }, { status: 201 }));
  await expect(issueHandlers(fetchImpl, "work").giteaRequest(createIssue, "remote:phone")).rejects.toThrow(
    "another profile",
  );
  await expect(
    issueHandlers(fetchImpl, "default", ["team/other"]).giteaRequest(createIssue, "remote:phone"),
  ).rejects.toThrow("outside the Gitea connection's filters");
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(issueHandlers(fetchImpl, "default").giteaRequest(createIssue, "remote:phone")).resolves.toMatchObject({
    number: 9,
  });
});

it("says a Gitea issue may exist when the answer to its creation was lost, but not when Gitea refused it", async () => {
  for (const fetchImpl of [
    async () => Response.json({ message: "bad gateway" }, { status: 502 }),
    async () => Promise.reject(new TypeError("fetch failed")),
  ]) {
    await expect(issueHandlers(fetchImpl, "default").giteaRequest(createIssue)).rejects.toThrow(
      "may have accepted the issue creation",
    );
  }
  const refused = issueHandlers(async () => Response.json({ message: "nope" }, { status: 422 }), "default");
  await expect(refused.giteaRequest(createIssue)).rejects.toThrow(/^Gitea request failed \(422\)/);
});
