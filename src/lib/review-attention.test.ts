import { expect, test, vi } from "vitest";
import { projectReviewAttention } from "./review-attention.js";

const githubPr = {
  prKey: "gh:acme/widgets:42",
  connectionId: "gh",
  pullRequest: { id: 42, title: "GitHub PR", state: "open", webUrl: "https://github.com/acme/widgets/pull/42" },
  repository: { fullName: "acme/widgets" },
  role: "reviewer",
  reviewerSummary: { myIsRequested: true },
  lastRemoteActivityAt: "2026-03-16T10:00:00Z",
};

test("projects reasons for each provider and account from profile-scoped snapshots", () => {
  const author = {
    prKey: "az:project:42",
    connectionId: "az",
    pullRequest: {
      id: 42,
      title: "Azure PR",
      status: "active",
      webUrl: "https://dev.azure.com/acme/Team/_git/Widgets/pullrequest/42",
    },
    project: { name: "Team" },
    repository: { id: "repo-1", name: "Widgets" },
    role: "author",
    checks: { failedCount: 1 },
    newCommentsCount: 2,
    reviewWorkspaceId: "review-azure",
    lastActivityAt: "2026-03-17T10:00:00Z",
  };
  const draftSummary = vi.fn((key: string) => (key === author.prKey ? { draftCount: 1 } : undefined));
  const rows = projectReviewAttention(
    {
      github: {
        connections: [
          { id: "gh", profileId: "work", hostUrl: "https://github.com", currentUserLogin: "reviewer" },
          { id: "gh-other", profileId: "personal", hostUrl: "https://github.com" },
        ],
        inbox: {
          recentlyUpdated: [githubPr, { ...githubPr, connectionId: "gh-other", prKey: "unowned" }],
          needsMyReview: [githubPr],
        },
      },
      azure: {
        connections: [
          { id: "az", profileId: "work", orgUrl: "https://dev.azure.com/acme", login: "author", status: "error" },
        ],
        inbox: { myPullRequests: [author] },
      },
    },
    "work",
    draftSummary,
  );
  expect(rows).toMatchObject([
    {
      provider: "azure",
      prKey: author.prKey,
      number: "42",
      reasons: ["checks", "discussion", "draft"],
      workspaceId: "review-azure",
      stale: true,
      webUrl: author.pullRequest.webUrl,
    },
    {
      provider: "github",
      prKey: githubPr.prKey,
      number: "42",
      reasons: ["review"],
      stale: false,
      webUrl: githubPr.pullRequest.webUrl,
    },
  ]);
  expect(rows[0].key).not.toBe(rows[1].key);
  expect(draftSummary).not.toHaveBeenCalledWith("unowned");
});

test("keeps the same number separate across repositories, hosts and accounts", () => {
  const connections = [
    { id: "gh", hostUrl: "https://github.com" },
    { id: "gh-team", hostUrl: "https://github.com" },
    { id: "ghes", hostUrl: "https://ghe.example" },
  ];
  const rows = projectReviewAttention(
    {
      github: {
        connections,
        inbox: {
          recentlyUpdated: [
            githubPr,
            { ...githubPr, prKey: "gh:other/widgets:42", repository: { fullName: "other/widgets" } },
            { ...githubPr, connectionId: "gh-team", prKey: "gh-team:acme/widgets:42" },
            { ...githubPr, connectionId: "ghes", prKey: "ghes:acme/widgets:42" },
          ],
        },
      },
      azure: null,
    },
    "default",
    () => null,
  );
  expect(new Set(rows.map((row) => row.key))).toHaveLength(4);
  expect(new Set(rows.map((row) => row.repositoryKey))).toHaveLength(3);
  expect(new Set(rows.map((row) => row.accountKey))).toHaveLength(3);
});

test("does not turn completed reviews, closed pull requests, or disabled connections into tasks", () => {
  const rows = projectReviewAttention(
    {
      github: {
        connections: [{ id: "gh" }, { id: "disabled", enabled: false }],
        inbox: {
          recentlyUpdated: [
            { ...githubPr, reviewerSummary: { myIsRequested: false } },
            { ...githubPr, connectionId: "disabled" },
            { ...githubPr, pullRequest: { ...githubPr.pullRequest, state: "closed" } },
          ],
          needsMyReview: [githubPr],
        },
      },
      azure: null,
    },
    "default",
    () => undefined,
  );
  expect(rows).toEqual([]);
});

test("projects actionable GitLab reviews within the connection's instance and profile", () => {
  const mr = {
    prKey: "gl:31:42",
    connectionId: "gl",
    pullRequest: {
      id: 42,
      title: "GitLab MR",
      state: "open",
      webUrl: "https://example.test/gitlab/acme/sub/widgets/-/merge_requests/42",
    },
    repository: { id: "31", fullName: "acme/sub/widgets" },
    role: "reviewer",
    reviewerSummary: { myIsRequested: true },
  };
  const draft = { ...mr, pullRequest: { ...mr.pullRequest, id: 43, draft: true } };
  const merged = { ...mr, pullRequest: { ...mr.pullRequest, id: 44, state: "merged" } };
  const otherProfile = { ...mr, pullRequest: { ...mr.pullRequest, id: 45 }, connectionId: "other-profile" };
  const author = {
    ...mr,
    prKey: "gl:31:46",
    role: "author",
    checks: { failedCount: 1 },
    pullRequest: { ...mr.pullRequest, id: 46, webUrl: "https://example.test/outside/scope" },
  };
  const rows = projectReviewAttention(
    {
      gitlab: {
        connections: [
          { id: "gl", hostUrl: "https://example.test/gitlab", profileId: "work", partial: true },
          { id: "other-profile", hostUrl: "https://gitlab.com", profileId: "personal" },
        ],
        inbox: { recentlyUpdated: [mr, draft, merged, otherProfile], myPullRequests: [author] },
      },
    },
    "work",
    () => null,
  );
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.number === "42")).toMatchObject({
    provider: "gitlab",
    repositoryLabel: "acme/sub/widgets",
    reasons: ["review"],
    partial: true,
    webUrl: mr.pullRequest.webUrl,
  });
  const authoredRow = rows.find((row) => row.number === "46");
  expect(authoredRow?.reasons).toEqual(["checks"]);
  expect(authoredRow?.webUrl).toBeUndefined();
});

test.each([
  "https://dev.azure.com/acme-other/Team/_git/Widgets/pullrequest/42",
  "https://other.example/acme/Team/_git/Widgets/pullrequest/42",
  "https://user:password@dev.azure.com/acme/Team/_git/Widgets/pullrequest/42",
  "data:text/plain,not-a-review",
])("omits a provider link outside the connection's web scope (%s)", (webUrl) => {
  const rows = projectReviewAttention(
    {
      github: null,
      azure: {
        connections: [{ id: "az", orgUrl: "https://dev.azure.com/acme" }],
        inbox: {
          myPullRequests: [
            {
              ...githubPr,
              connectionId: "az",
              pullRequest: { id: 42, title: "Azure PR", status: "active", webUrl },
              repository: { name: "Widgets" },
              role: "author",
              checks: { failedCount: 1 },
            },
          ],
        },
      },
    },
    "default",
    () => null,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].webUrl).toBeUndefined();
});
