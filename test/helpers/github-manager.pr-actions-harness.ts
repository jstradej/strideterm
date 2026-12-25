/**
 * Shared set-up for the `github-manager.pr-actions*.test.ts` files: the connection fixture and the manager factory.
 */
import { vi } from "vitest";
import { GitHubManager, createPullRequestKey } from "../../electron/backend/github-manager.js";

export const connection = {
  id: "gh-actions",
  hostUrl: "https://github.com",
  apiBaseUrl: "https://api.github.com",
  tokenRef: "github-actions-token",
  enabled: true,
};

export type MockPullRequest = {
  [key: string]: unknown;
  head: { sha: string; ref: string; repo: { full_name: string } };
  base: { sha: string; ref: string; repo: { full_name: string } };
};

export function createManager({ tracked = false, legacySummary = false } = {}) {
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
