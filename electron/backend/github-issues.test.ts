import { expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-http-error.js";
import {
  createGitHubIssue,
  updateGitHubIssue,
  readGitHubIssueActivity,
  readGitHubIssuePermissions,
  searchGitHubIssues,
  setGitHubIssueStatus,
} from "./github-issues.js";

const item = {
  id: 900,
  number: 42,
  title: "Login problem",
  state: "open",
  repository_url: "https://ghe.example/api/v3/repos/team/client.app",
  updated_at: "2026-03-01T04:20:00Z",
  body: "Reproduction steps",
};

const target = { apiBase: "https://ghe.example/api/v3", hostUrl: "https://ghe.example", connectionId: "work-gh" };

test("resolves exact issue references in their selected repository and filters out PRs", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(item)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce({ ...item, pull_request: {} });
  await expect(
    searchGitHubIssues({
      ...target,
      read,
      query: "https://ghe.example/team/client.app/issues/42",
      includeBody: true,
    }),
  ).resolves.toEqual({
    partial: false,
    exact: true,
    issues: [
      {
        repository: "team/client.app",
        number: 42,
        id: "900",
        title: "Login problem",
        state: "open",
        updatedAt: item.updated_at,
        provider: "github",
        connectionId: "work-gh",
        url: "https://ghe.example/team/client.app/issues/42",
        body: "Reproduction steps",
        activity: { events: [], state: "complete" },
      },
    ],
  });
  await expect(
    searchGitHubIssues({ ...target, read, query: "#42", repositoryScope: "team/client.app" }),
  ).resolves.toEqual({ partial: false, exact: true, issues: [] });
  expect(read.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42"],
    ["/repos/team/client.app/issues/42/timeline?per_page=30"],
    ["/repos/team/client.app/issues/42"],
  ]);
});

test("carries the labels of search results into the list rows and leaves them out when there are none", async () => {
  const read = vi.fn().mockResolvedValueOnce({
    items: [
      { ...item, labels: [{ name: "bug" }, { name: "help wanted" }] },
      { ...item, id: 901, number: 43, labels: [] },
      { ...item, id: 902, number: 44 },
    ],
    incomplete_results: false,
    total_count: 3,
  });
  const { issues } = await searchGitHubIssues({ ...target, read, query: "login", repositoryScope: "team/client.app" });
  expect(issues.map((issue) => issue.labels)).toEqual([["bug", "help wanted"], [], undefined]);
});

test("carries the issue status of search rows and the detail, and drops a missing or malformed one", async () => {
  const status = { category: "started", id: 4, name: "In progress" };
  const read = vi.fn(async (path: string) =>
    path.endsWith("/42")
      ? { ...item, status }
      : {
          items: [
            { ...item, status },
            { ...item, id: 901, number: 43, status: null },
            { ...item, id: 902, number: 44 },
            { ...item, id: 903, number: 45, status: { name: "x".repeat(101), category: "started" } },
            { ...item, id: 904, number: 46, status: "In progress" },
          ],
          incomplete_results: false,
          total_count: 5,
        },
  );
  const rows = await searchGitHubIssues({ ...target, read, query: "login", repositoryScope: "team/client.app" });
  expect(rows.issues.map((issue) => issue.status)).toEqual([
    { name: "In progress", category: "started" },
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  const detail = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(detail.issues[0]?.status).toEqual({ name: "In progress", category: "started" });
  // A plain lookup by number (how a linked issue is refreshed) carries it too.
  const lookup = await searchGitHubIssues({ ...target, read, query: "team/client.app#42" });
  expect(lookup.issues[0]?.status).toEqual({ name: "In progress", category: "started" });
});

test("carries the author and assignees of search results, so More filters can suggest them", async () => {
  const read = vi.fn().mockResolvedValueOnce({
    items: [
      { ...item, user: { login: "octocat" }, assignees: [{ login: "hubot" }] },
      { ...item, id: 901, number: 43 },
    ],
    incomplete_results: false,
    total_count: 2,
  });
  const { issues } = await searchGitHubIssues({ ...target, read, query: "login", repositoryScope: "team/client.app" });
  expect(issues.map(({ author, assignees }) => ({ author, assignees }))).toEqual([
    { author: "octocat", assignees: ["hubot"] },
    { author: undefined, assignees: undefined },
  ]);
});

test("rejects foreign links and ambiguous bare numbers before calling GitHub", async () => {
  const read = vi.fn();
  await expect(
    searchGitHubIssues({ ...target, read, query: "https://github.com/team/client.app/issues/42" }),
  ).rejects.toThrow("selected GitHub host");
  await expect(searchGitHubIssues({ ...target, read, query: "#42" })).rejects.toThrow("Enter the repository");
  expect(read).not.toHaveBeenCalled();
});

test("keeps free text separate from scope qualifiers and reports incomplete results", async () => {
  const read = vi.fn(async (path: string) =>
    path.startsWith("/search/") ? { total_count: 7, incomplete_results: true, items: [item] } : [],
  );
  const result = await searchGitHubIssues({
    ...target,
    read,
    query: "repo:outside/project",
    repositoryScope: "team/client.app",
  });
  const url = new URL(read.mock.calls[0][0], target.apiBase);
  expect(url.searchParams.get("q")).toBe('is:issue "repo" "outside" "project" repo:team/client.app');
  expect(result.partial).toBe(true);
  expect(result.issues[0]).not.toHaveProperty("body");
});

test("loads a bounded discussion only after confirming the exact issue", async () => {
  const comment = {
    id: 8,
    body: "A follow-up",
    created_at: "2026-03-02T09:00:00Z",
    issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/42",
    user: { login: "octocat" },
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 21 })
    .mockResolvedValueOnce([
      comment,
      { ...comment, id: 9, issue_url: "https://ghe.example/api/v3/repos/other/client.app/issues/42" },
    ]);
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(read.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42"],
    ["/repos/team/client.app/issues/42/comments?per_page=20"],
    ["/repos/team/client.app/issues/42/timeline?per_page=30"],
  ]);
  expect(result.issues[0]?.discussion).toEqual({
    total: 21,
    state: "partial",
    comments: [
      {
        id: "8",
        author: "octocat",
        body: comment.body,
        createdAt: comment.created_at,
        url: "https://ghe.example/team/client.app/issues/42#issuecomment-8",
      },
    ],
  });
});

test("keeps the issue body if its discussion is unavailable", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 1 })
    .mockRejectedValueOnce(new Error("403"));
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]).toMatchObject({
    body: item.body,
    discussion: { total: 1, state: "unavailable", comments: [] },
  });
});

test("deduplicates consistent activity and omits conflicting event identities", async () => {
  const event = {
    id: 8,
    event: "labeled",
    actor: { login: "octocat" },
    created_at: "2026-03-02T09:00:00Z",
    label: { name: "bug" },
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce(item)
    .mockResolvedValueOnce([
      event,
      event,
      { ...event, id: 9, event: "commented" },
      { ...event, id: 10 },
      { ...event, id: 10, event: "closed" },
    ]);
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]?.activity).toEqual({
    events: [{ id: "8", kind: "labeled", actor: "octocat", createdAt: event.created_at, detail: "bug" }],
    state: "partial",
  });
});

test("keeps the issue available if timeline access fails", async () => {
  const read = vi.fn().mockResolvedValueOnce(item).mockRejectedValueOnce(new Error("403"));
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]).toMatchObject({
    body: item.body,
    activity: { events: [], state: "unavailable" },
  });
});

test("stops a paginated issue lookup before reading comments if the issue ID changed", async () => {
  const read = vi.fn().mockResolvedValue({ ...item, comments: 21 });
  await expect(
    searchGitHubIssues({
      ...target,
      read,
      query: "team/client.app#42",
      expectedIssueId: "901",
      discussionPage: 2,
    }),
  ).rejects.toThrow("The GitHub issue changed");
  expect(read).toHaveBeenCalledExactlyOnceWith("/repos/team/client.app/issues/42");
});

test.each(["discussionPage", "activityPage"] as const)(
  "propagates a revoked GitHub token while loading %s",
  async (page) => {
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ...item, comments: 21 })
      .mockRejectedValueOnce(denied);
    await expect(searchGitHubIssues({ ...target, read, query: "team/client.app#42", [page]: 2 })).rejects.toBe(denied);
  },
);

test.each(["complete", "transient", "denied", "rate limited", "conflicting overlap"] as const)(
  "handles a second issue comment page (outcome=%s)",
  async (outcome) => {
    const comment = {
      body: "A follow-up",
      created_at: "2026-03-02T09:00:00Z",
      issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/42",
      user: { login: "octocat" },
    };
    const read = vi.fn(async (path: string) => {
      if (path.endsWith("/42")) return { ...item, comments: 21 };
      if (path.includes("/timeline?")) return [];
      if (path.endsWith("per_page=20"))
        return Array.from({ length: 20 }, (_, index) => ({ ...comment, id: index + 1 }));
      if (path.endsWith("&page=2")) {
        if (outcome === "conflicting overlap") return [{ ...comment, id: 1, created_at: "2026-03-03T09:00:00Z" }];
        if (outcome !== "complete") {
          throw new GitHubHttpError(
            new Response(null, { status: outcome === "transient" ? 503 : 403 }),
            outcome === "rate limited" ? "Rate limit exceeded" : "Unavailable",
          );
        }
        return [{ ...comment, id: 21 }];
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
    const discussion = result.issues[0]?.discussion;
    expect(read).toHaveBeenCalledWith("/repos/team/client.app/issues/42/comments?per_page=20&page=2");
    expect(discussion?.state).toBe(
      outcome === "denied" ? "unavailable" : outcome === "complete" ? "complete" : "partial",
    );
    const ids = Array.from({ length: outcome === "denied" ? 0 : outcome === "complete" ? 21 : 20 }, (_, index) =>
      String(index + 1),
    );
    expect(discussion?.comments.map(({ id }) => id)).toEqual(outcome === "conflicting overlap" ? ids.slice(1) : ids);
  },
);

test.each(["complete", "transient", "denied", "rate limited"] as const)(
  "handles a second timeline page (outcome=%s)",
  async (outcome) => {
    const first = Array.from({ length: 30 }, (_, index) => ({
      event: "closed",
      id: index + 1,
      created_at: "2026-03-02T09:00:00Z",
    }));
    const read = vi.fn(async (path: string) => {
      if (path.endsWith("per_page=30")) return first;
      if (path.endsWith("&page=2")) {
        if (outcome !== "complete") {
          throw new GitHubHttpError(
            new Response(null, { status: outcome === "transient" ? 503 : 403 }),
            outcome === "rate limited" ? "Rate limit exceeded" : "Unavailable",
          );
        }
        return [first[29], { ...first[29], id: 31 }];
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const result = await readGitHubIssueActivity(read, "/repos/team/client.app/issues/42");
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.state).toBe(outcome === "denied" ? "unavailable" : outcome === "complete" ? "complete" : "partial");
    expect(result.events.map(({ id }) => id)).toEqual(
      Array.from({ length: outcome === "denied" ? 0 : outcome === "complete" ? 31 : 30 }, (_, index) =>
        String(index + 1),
      ),
    );
  },
);

test("links cross-references without event IDs and rejects URLs outside the selected host", async () => {
  const reference = (url: string) => ({
    event: "cross-referenced",
    created_at: "2026-03-02T09:00:00Z",
    actor: { login: "reporter" },
    source: { type: "issue", issue: { html_url: url } },
  });
  const result = await readGitHubIssueActivity(
    async () => [
      reference("https://ghe.example/team/other/pull/42?ignored=true"),
      reference("https://ghe.example/team/other/pull/42"),
      reference("https://ghe.example/team/other/issues/43"),
      reference("https://github.com/team/other/issues/44"),
      reference("https://user@ghe.example/team/other/issues/45"),
      reference("https://ghe.example/team/other/settings/46"),
    ],
    "/repos/team/client.app/issues/42",
    "https://ghe.example",
  );
  expect(result.state).toBe("complete");
  expect(result.events.map(({ kind, actor, detail, url }) => ({ kind, actor, detail, url }))).toEqual([
    {
      kind: "cross-referenced",
      actor: "reporter",
      detail: "team/other#42",
      url: "https://ghe.example/team/other/pull/42",
    },
    {
      kind: "cross-referenced",
      actor: "reporter",
      detail: "team/other#43",
      url: "https://ghe.example/team/other/issues/43",
    },
  ]);
});

test("reports the current lock state and moderation activity in issue details", async () => {
  const events = [
    { id: 1, event: "pinned" },
    { id: 2, event: "unpinned" },
    { id: 3, event: "locked", lock_reason: "off-topic" },
    { id: 4, event: "unlocked", lock_reason: "off-topic" },
    { id: 5, event: "locked", lock_reason: null },
  ].map((event) => ({ ...event, created_at: "2026-03-02T09:00:00Z", actor: { login: "maintainer" } }));
  const read = vi.fn(async (path: string) => (path.endsWith("/42") ? { ...item, locked: true } : events));
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]?.locked).toBe(true);
  expect(result.issues[0]?.activity?.events.map(({ kind, detail }) => [kind, detail])).toEqual([
    ["pinned", ""],
    ["unpinned", ""],
    ["locked", "off-topic"],
    ["unlocked", ""],
    ["locked", ""],
  ]);
});

test("shows the current milestone and milestone changes for an exact issue", async () => {
  const read = vi.fn(async (path: string) => {
    if (path.endsWith("/42")) return { ...item, milestone: { title: "Next release" } };
    return [
      { id: 1, event: "demilestoned", created_at: "2026-03-02T09:00:00Z", milestone: { title: "Previous release" } },
      { id: 2, event: "milestoned", created_at: "2026-03-02T09:01:00Z", milestone: { title: "Next release" } },
    ];
  });
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]?.milestone).toBe("Next release");
  expect(result.issues[0]?.activity?.events.map(({ kind, detail }) => [kind, detail])).toEqual([
    ["demilestoned", "Previous release"],
    ["milestoned", "Next release"],
  ]);
});

test("includes author, assignees, and labels only in the verified issue detail", async () => {
  const read = vi.fn(async (path: string) =>
    path.endsWith("/42")
      ? {
          ...item,
          user: { login: "reporter" },
          assignees: [{ login: "maintainer" }],
          labels: [{ name: "bug" }, "triage"],
        }
      : [],
  );
  const query = "team/client.app#42";
  const detail = await searchGitHubIssues({ ...target, read, query, includeBody: true });
  expect(detail.issues[0]).toMatchObject({
    author: "reporter",
    assignees: ["maintainer"],
    labels: ["bug", "triage"],
  });
  const result = await searchGitHubIssues({ ...target, read, query });
  for (const field of ["author", "assignees", "labels"]) expect(result.issues[0]).not.toHaveProperty(field);
});

test("applies typed state, assignment, commenter and author filters without treating search text as qualifiers", async () => {
  const read = vi.fn(async (_path: string) => ({
    total_count: 2,
    incomplete_results: false,
    items: [item, { ...item, id: 901, number: 43, state: "closed" }],
  }));
  const result = await searchGitHubIssues({
    ...target,
    read,
    query: "state:closed",
    repositoryScope: "team/client.app",
    state: "open",
    assignedToMe: true,
    commentedByMe: true,
    authoredByMe: true,
  });
  const url = new URL(read.mock.calls[0][0], target.apiBase);
  expect(url.searchParams.get("q")).toBe(
    'is:issue "state" "closed" repo:team/client.app state:open assignee:@me commenter:@me author:@me',
  );
  expect(result.issues.map(({ number }) => number)).toEqual([42]);
});

test("filters by a named author and validates it before sending the request", async () => {
  const read = vi.fn(async (_path: string) => ({ total_count: 0, incomplete_results: false, items: [] }));
  const request = { ...target, read, query: "" };
  await searchGitHubIssues({ ...request, author: "reporter-team" });
  expect(new URL(read.mock.calls[0][0], target.apiBase).searchParams.get("q")).toBe("is:issue author:reporter-team");
  await expect(searchGitHubIssues({ ...request, author: "reporter repo:other/repo" })).rejects.toThrow(
    "GitHub username",
  );
  await expect(searchGitHubIssues({ ...request, author: "reporter", authoredByMe: true })).rejects.toThrow(
    "Choose either Opened by me",
  );
  expect(read).toHaveBeenCalledOnce();
});

test("combines named assignee and commenter within the selected repository", async () => {
  const read = vi.fn(async (_path: string) => ({ total_count: 0, incomplete_results: false, items: [] }));
  const request = { ...target, read, query: "", repositoryScope: "team/client.app" };
  await searchGitHubIssues({ ...request, assignee: "maintainer", commenter: "reviewer" });
  expect(new URL(read.mock.calls[0][0], target.apiBase).searchParams.get("q")).toBe(
    "is:issue repo:team/client.app assignee:maintainer commenter:reviewer",
  );
  await expect(searchGitHubIssues({ ...request, assignee: "maintainer", assignedToMe: true })).rejects.toThrow(
    "Choose either Assigned to me",
  );
  await expect(searchGitHubIssues({ ...request, commenter: "reviewer is:pr" })).rejects.toThrow("GitHub username");
  expect(read).toHaveBeenCalledOnce();
});

test("keeps label and milestone filters in quoted qualifiers", async () => {
  const read = vi.fn(async (_path: string) => ({ total_count: 0, incomplete_results: false, items: [] }));
  const request = { ...target, read, query: "login", repositoryScope: "team/client.app" };
  await searchGitHubIssues({ ...request, label: "help wanted", milestone: "Next release" });
  const url = new URL(read.mock.calls[0][0], target.apiBase);
  expect(url.searchParams.get("q")).toBe(
    'is:issue "login" repo:team/client.app label:"help wanted" milestone:"Next release"',
  );
  await expect(searchGitHubIssues({ ...request, label: 'bug" repo:outside/project' })).rejects.toThrow("label name");
  expect(read).toHaveBeenCalledTimes(1);
});

test.each([
  ["day", "2026-03-14"],
  ["week", "2026-03-08"],
  ["month", "2026-02-13"],
  ["quarter", "2025-12-15"],
] as const)("turns the %s update window into an updated qualifier of UTC dates", async (updatedWithin, since) => {
  vi.useFakeTimers({ now: new Date("2026-03-15T23:30:00Z") });
  try {
    const read = vi.fn(async (_path: string) => ({ total_count: 0, incomplete_results: false, items: [] }));
    await searchGitHubIssues({ ...target, read, query: "", repositoryScope: "team/client.app", updatedWithin });
    expect(new URL(read.mock.calls[0][0], target.apiBase).searchParams.get("q")).toBe(
      `is:issue repo:team/client.app updated:>=${since}`,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("allows a scoped empty search, a repository-only or filter-only query, and rejects an unscoped empty one", async () => {
  const read = vi.fn(async (_path: string) => ({ total_count: 0, incomplete_results: false, items: [] }));
  const request = { ...target, read, query: "" };
  // No text, no filter and no scope would be every issue on GitHub.
  await expect(searchGitHubIssues(request)).rejects.toThrow("choose a repository or filter");
  // The connection's repositories, or the account's own owners, scope an empty search ("All states" and nothing else).
  await searchGitHubIssues({ ...request, repositoryFilters: ["team/client.app"] });
  await searchGitHubIssues({ ...request, readAccountOwners: async () => [{ login: "octocat", organization: false }] });
  await searchGitHubIssues({ ...request, repositoryScope: "team/client.app" });
  await searchGitHubIssues({ ...request, assignedToMe: true });
  const queries = read.mock.calls.map(([path]) => new URL(path, target.apiBase).searchParams.get("q"));
  expect(queries).toEqual([
    "is:issue repo:team/client.app",
    "is:issue user:octocat",
    "is:issue repo:team/client.app",
    "is:issue assignee:@me",
  ]);
});

test.each([
  { repositoryScope: "Team/Client.App" },
  { repositoryFilters: ["Team/Client.App"] },
  { ownerFilters: ["TEAM"] },
])("keeps text results inside the requested scope (%j)", async (scope) => {
  const read = vi.fn(async (path: string) =>
    path.startsWith("/search/")
      ? {
          total_count: 2,
          incomplete_results: false,
          items: [item, { ...item, id: 901, repository_url: "https://ghe.example/api/v3/repos/other/client.app" }],
        }
      : [],
  );
  const result = await searchGitHubIssues({ ...target, read, query: "login", ...scope });
  expect(result.issues.map(({ repository }) => repository)).toEqual(["team/client.app"]);
});

test("a text search with no scope stays within the owners of the account's repositories", async () => {
  const read = vi.fn(async (_path: string) => ({
    total_count: 2,
    incomplete_results: false,
    items: [item, { ...item, id: 901, repository_url: "https://ghe.example/api/v3/repos/other/client.app" }],
  }));
  const owners = [
    { login: "jstr", organization: false },
    { login: "Team", organization: true },
  ];
  const readAccountOwners = vi.fn(async () => owners);
  const result = await searchGitHubIssues({ ...target, read, query: "login", readAccountOwners });
  expect(new URL(read.mock.calls[0]![0], target.apiBase).searchParams.get("q")).toBe(
    'is:issue "login" user:jstr org:Team',
  );
  expect(result.issues.map(({ repository }) => repository)).toEqual(["team/client.app"]);
  // A chosen repository or a configured scope wins over the account's owners.
  await searchGitHubIssues({ ...target, read, query: "login", readAccountOwners, repositoryScope: "team/client.app" });
  await searchGitHubIssues({ ...target, read, query: "login", readAccountOwners, ownerFilters: ["team"] });
  expect(readAccountOwners).toHaveBeenCalledOnce();
  const searches = read.mock.calls.slice(1).filter(([path]) => path.startsWith("/search/"));
  expect(searches.map(([path]) => new URL(path, target.apiBase).searchParams.get("q"))).toEqual([
    'is:issue "login" repo:team/client.app',
    'is:issue "login" org:team',
  ]);
  await expect(
    searchGitHubIssues({ ...target, read, query: "login", readAccountOwners: async () => [] }),
  ).rejects.toThrow("no repositories to search");
});

test("also matches part of a title in the chosen repository, because GitHub search needs whole words", async () => {
  const listed = [
    { ...item, id: 1, number: 1, title: "Test ticket" },
    { ...item, id: 2, number: 2, title: "Unrelated" },
    { ...item, id: 3, number: 3, title: "Contest results", pull_request: {} },
    { ...item, id: 900, number: 42, title: "Login TEStimony" },
  ];
  const read = vi.fn(async (path: string) =>
    path.startsWith("/search/") ? { total_count: 1, incomplete_results: false, items: [item] } : listed,
  );
  const result = await searchGitHubIssues({
    ...target,
    read,
    query: "tes",
    repositoryScope: "team/client.app",
    state: "open",
    label: "bug",
  });
  expect(result.issues.map(({ number }) => number)).toEqual([42, 1]);
  expect(result.titleScanned).toBe(4);
  // GitHub's count covers its own search only, so it is left out once title matches were added.
  expect(result.totalCount).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
  const list = new URL(read.mock.calls[1]![0], target.apiBase);
  expect(list.pathname).toBe("/repos/team/client.app/issues");
  expect(Object.fromEntries(list.searchParams)).toEqual({
    state: "open",
    sort: "updated",
    direction: "desc",
    per_page: "100",
    page: "1",
    labels: "bug",
  });
});

test("keeps the search's results when the title scan fails", async () => {
  const read = vi.fn(async (path: string) => {
    if (path.startsWith("/search/")) return { total_count: 1, incomplete_results: false, items: [item] };
    throw new Error("secondary rate limit");
  });
  const result = await searchGitHubIssues({ ...target, read, query: "tes", repositoryScope: "team/client.app" });
  expect(result.issues.map(({ number }) => number)).toEqual([42]);
  expect(result.totalCount).toBe(1);
});

test("does not match titles when a filter the issue list can not apply is set, or without one repository", async () => {
  const read = vi.fn(async (path: string) =>
    path.startsWith("/search/") ? { total_count: 0, incomplete_results: false, items: [] } : [],
  );
  await searchGitHubIssues({ ...target, read, query: "tes", repositoryScope: "team/client.app", commentedByMe: true });
  await searchGitHubIssues({ ...target, read, query: "tes", repositoryScope: "team/client.app", milestone: "v1" });
  await searchGitHubIssues({ ...target, read, query: "tes", ownerFilters: ["team"] });
  await searchGitHubIssues({ ...target, read, query: "tes", repositoryScope: "team/client.app", label: "area, ui" });
  expect(read.mock.calls.every(([path]) => path.startsWith("/search/"))).toBe(true);
});

test("rejects invalid configured search scopes before querying the provider", async () => {
  const read = vi.fn();
  const request = { ...target, read, query: "login" };
  await expect(searchGitHubIssues({ ...request, repositoryScope: "invalid" })).rejects.toThrow("repository scope");
  await expect(searchGitHubIssues({ ...request, ownerFilters: ["invalid/owner"] })).rejects.toThrow("owner scope");
  expect(read).not.toHaveBeenCalled();
});

test.each(["#0", "#", "team/client.app#-1", "team/client.app#99999999999999999"])(
  "rejects malformed exact issue identifier %s without running a text search",
  async (query) => {
    const read = vi.fn();
    await expect(searchGitHubIssues({ ...target, read, query })).rejects.toThrow("positive GitHub issue number");
    expect(read).not.toHaveBeenCalled();
  },
);

test("resolves a bare issue number when configured repository aliases identify one repository", async () => {
  const read = vi.fn(async () => item);
  const result = await searchGitHubIssues({
    ...target,
    read,
    query: "#42",
    repositoryFilters: ["Team/Client.App", "team/client.app"],
  });
  expect(result.issues[0]?.number).toBe(42);
  expect(read).toHaveBeenCalledExactlyOnceWith("/repos/team/client.app/issues/42");
});

test("offers one bounded next page for full GitHub issue search pages", async () => {
  const read = vi.fn(async (_path: string) => ({
    total_count: 70,
    incomplete_results: false,
    items: Array.from({ length: 10 }, (_, index) => ({ ...item, id: index + 1 })),
  }));
  const request = { ...target, read, query: "login" };
  await expect(searchGitHubIssues({ ...request, page: 2 })).resolves.toMatchObject({
    nextPage: 3,
    partial: true,
    totalCount: 70,
  });
  expect(new URL(read.mock.calls[0][0], target.apiBase).searchParams.get("page")).toBe("2");
  const last = await searchGitHubIssues({ ...request, page: 5 });
  expect(last).not.toHaveProperty("nextPage");
  expect(last).toMatchObject({ partial: true, reachedResultLimit: 50 });
  await expect(searchGitHubIssues({ ...request, page: 6 })).rejects.toThrow("Invalid GitHub issue search page");
  expect(read).toHaveBeenCalledTimes(2);
});

test("asks GitHub for 50 results per page when the UI does and reaches the search ceiling of 1000", async () => {
  const read = vi.fn(async (_path: string) => ({
    total_count: 5000,
    incomplete_results: false,
    items: Array.from({ length: 50 }, (_, index) => ({ ...item, id: index + 1 })),
  }));
  const request = { ...target, read, query: "login", pageSize: 50 as const };
  await expect(searchGitHubIssues({ ...request, page: 19 })).resolves.toMatchObject({ nextPage: 20 });
  expect(new URL(read.mock.calls[0][0], target.apiBase).searchParams.get("per_page")).toBe("50");
  const last = await searchGitHubIssues({ ...request, page: 20 });
  expect(last).not.toHaveProperty("nextPage");
  expect(last).toMatchObject({ reachedResultLimit: 1000 });
  await expect(searchGitHubIssues({ ...request, page: 21 })).rejects.toThrow("Invalid GitHub issue search page");
  // A short page ends the list even when GitHub counts more.
  read.mockResolvedValueOnce({ total_count: 5000, incomplete_results: false, items: [{ ...item, id: 1 }] });
  expect(await searchGitHubIssues({ ...request, page: 2 })).not.toHaveProperty("nextPage");
  // Without a page size the request stays at 10 per page.
  await searchGitHubIssues({ ...target, read, query: "login" });
  expect(new URL(read.mock.calls.at(-1)![0], target.apiBase).searchParams.get("per_page")).toBe("10");
  await expect(searchGitHubIssues({ ...request, pageSize: 25 as never })).rejects.toThrow("page size");
});

test.each(["open", "closed"] as const)("shows close metadata only for closed issues (%s)", async (state) => {
  const created_at = "2026-03-01T09:00:00Z";
  const closed_at = "2026-03-02T09:00:00Z";
  const read = vi.fn(async (path: string) =>
    path.endsWith("/42") ? { ...item, state, created_at, closed_at, state_reason: "not_planned" } : [],
  );
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  const issue = result.issues[0];
  expect(issue?.createdAt).toBe(created_at);
  if (state === "closed") expect(issue).toMatchObject({ closedAt: closed_at, closeReason: "not_planned" });
  else {
    expect(issue).not.toHaveProperty("closedAt");
    expect(issue).not.toHaveProperty("closeReason");
  }
});

test("reads project memberships only for the verified issue detail", async () => {
  const read = vi.fn(async (path: string) => (path.endsWith("/42") ? { ...item, node_id: "issue-node" } : []));
  const projects = {
    state: "complete",
    entries: [{ title: "Work", url: "https://ghe.example/orgs/team/projects/2" }],
  } as const;
  const readProjects = vi.fn().mockResolvedValue(projects);
  const request = { ...target, read, readProjects, query: "team/client.app#42" };
  await searchGitHubIssues(request);
  expect(readProjects).not.toHaveBeenCalled();
  const result = await searchGitHubIssues({ ...request, includeBody: true });
  expect(readProjects).toHaveBeenCalledExactlyOnceWith("issue-node", "https://ghe.example/team/client.app/issues/42");
  expect(result.issues[0]?.projects).toEqual(projects);
});

test("reads only the requested comment page after verifying the exact issue", async () => {
  const comment = {
    id: 41,
    body: "A later comment",
    created_at: "2026-03-02T09:00:00Z",
    issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/42",
    user: null,
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 41 })
    .mockResolvedValueOnce([comment]);
  const result = await searchGitHubIssues({
    ...target,
    read,
    query: "team/client.app#42",
    discussionPage: 3,
  });
  expect(read.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42"],
    ["/repos/team/client.app/issues/42/comments?per_page=20&page=3"],
  ]);
  expect(result.issues[0]?.discussion).toMatchObject({
    state: "complete",
    total: 41,
    comments: [{ id: "41", body: comment.body }],
  });
  expect(result.issues[0]?.activity).toBeUndefined();
  expect(result.issues[0]?.body).toBeUndefined();
});

test("keeps the requested comment page retryable after a temporary failure", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 41 })
    .mockRejectedValueOnce(new Error("Unavailable"));
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", discussionPage: 3 });
  expect(result.issues[0]?.discussion).toEqual({ comments: [], total: 41, state: "partial", nextPage: 3 });
});

test("reads only the requested activity page after verifying the exact issue", async () => {
  const event = { id: 61, event: "reopened", actor: { login: "octocat" }, created_at: "2026-03-02T09:00:00Z" };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 41 })
    .mockResolvedValueOnce([event]);
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", activityPage: 3 });
  expect(read.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42"],
    ["/repos/team/client.app/issues/42/timeline?per_page=30&page=3"],
  ]);
  expect(result.issues[0]?.activity).toMatchObject({
    state: "complete",
    events: [{ id: "61", kind: "reopened" }],
  });
  expect(result.issues[0]?.discussion).toBeUndefined();
  expect(result.issues[0]?.body).toBeUndefined();
});

test("advertises more issue activity after both initial pages fill", async () => {
  const read = vi.fn(async (path: string) => {
    if (path.endsWith("/42")) return item;
    return Array.from({ length: 30 }, (_, index) => ({
      id: index + (path.includes("page=2") ? 31 : 1),
      event: "closed",
      created_at: "2026-03-02T09:00:00Z",
    }));
  });
  const result = await searchGitHubIssues({ ...target, read, query: "team/client.app#42", includeBody: true });
  expect(result.issues[0]?.activity).toMatchObject({ state: "partial", nextPage: 3 });
  expect(result.issues[0]?.activity?.events).toHaveLength(60);
});

test("does not accept an activity or project page for a text search", async () => {
  const read = vi.fn();
  const request = { ...target, read, query: "login" };
  await expect(searchGitHubIssues({ ...request, activityPage: 3 })).rejects.toThrow("exact GitHub issue");
  await expect(searchGitHubIssues({ ...request, projectPage: { cursor: "more", number: 3 } })).rejects.toThrow(
    "exact GitHub issue",
  );
  expect(read).not.toHaveBeenCalled();
});

test("loads a project continuation without fetching other issue detail sections", async () => {
  const read = vi.fn().mockResolvedValue({ ...item, node_id: "issue-node" });
  const readProjects = vi.fn().mockResolvedValue({ state: "complete", entries: [] });
  const projectPage = { cursor: "more", number: 3 };
  const result = await searchGitHubIssues({ ...target, read, readProjects, query: "team/client.app#42", projectPage });
  expect(read).toHaveBeenCalledExactlyOnceWith("/repos/team/client.app/issues/42");
  expect(readProjects).toHaveBeenCalledExactlyOnceWith(
    "issue-node",
    "https://ghe.example/team/client.app/issues/42",
    projectPage,
  );
  expect(result.issues[0]?.projects).toMatchObject({ state: "complete" });
  expect(result.issues[0]?.body).toBeUndefined();
});

const closeIssue = {
  repository: "team/client.app",
  number: 42,
  issueId: "900",
  expectedUpdatedAt: item.updated_at,
  action: "close",
  reason: "not_planned",
} as const;

test("reports a conflict when the desired issue state appears after GitHub rejected the write", async () => {
  const write = vi.fn().mockRejectedValue(new GitHubHttpError(new Response(null, { status: 422 }), "Rejected"));
  const readBack = vi.fn().mockResolvedValue({ ...item, state: "closed", state_reason: "not_planned" });
  await expect(
    updateGitHubIssue(
      { ...target, read: vi.fn().mockResolvedValue(item), write, readBack, assertCurrent: vi.fn() },
      closeIssue,
    ),
  ).resolves.toMatchObject({ state: "conflict", issue: { state: "closed", closeReason: "not_planned" } });
  expect(write).toHaveBeenCalledOnce();
});

test("keeps a definitive issue write rejection when readback is unavailable", async () => {
  const denied = new GitHubHttpError(new Response(null, { status: 422 }), "Invalid close reason");
  const write = vi.fn().mockRejectedValue(denied);
  const readBack = vi.fn().mockRejectedValue(new Error("Connection reset"));
  await expect(
    updateGitHubIssue(
      { ...target, read: vi.fn().mockResolvedValue(item), write, readBack, assertCurrent: vi.fn() },
      closeIssue,
    ),
  ).resolves.toMatchObject({ state: "rejected", issue: { state: "open" }, message: denied.message });
  expect(write).toHaveBeenCalledOnce();
});

test("refuses a stale issue write when GitHub changed the issue during the permission check", async () => {
  const snapshot = { ...item, node_id: "issue-node" };
  const read = vi
    .fn()
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({
      ...snapshot,
      state: "closed",
      updated_at: "2026-03-01T04:21:00Z",
    });
  const write = vi.fn();
  const readPermissions = vi.fn().mockResolvedValue({ close: true });
  await expect(
    updateGitHubIssue(
      { ...target, read, write, readPermissions, readBack: vi.fn(), assertCurrent: vi.fn() },
      closeIssue,
    ),
  ).resolves.toMatchObject({ state: "conflict", issue: { state: "closed" } });
  expect(read).toHaveBeenCalledTimes(2);
  expect(readPermissions).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

test("uses permissions only from the selected issue and rejects a denied close before writing", async () => {
  const url = "https://ghe.example/team/client.app/issues/42";
  const permissions = { close: false, reopen: false, edit: true, label: false, assign: false };
  const lookup = vi.fn().mockResolvedValue({ data: { node: { id: "issue-node", url, ...permissions } } });
  const readPermissions = (nodeId: string, issueUrl: string) => readGitHubIssuePermissions(lookup, nodeId, issueUrl);
  await expect(readPermissions("issue-node", `${url}0`)).resolves.toBeUndefined();
  await expect(readPermissions("another-node", url)).resolves.toBeUndefined();
  const write = vi.fn();
  const response = { ...item, node_id: "issue-node" };
  const result = await updateGitHubIssue(
    {
      ...target,
      read: vi.fn().mockResolvedValue(response),
      readPermissions,
      write,
      readBack: vi.fn(),
      assertCurrent: vi.fn(),
    },
    closeIssue,
  );
  expect(result).toMatchObject({ state: "rejected", issue: { permissions } });
  expect(lookup).toHaveBeenLastCalledWith(expect.stringContaining("viewerCanClose"), { id: "issue-node" });
  expect(write).not.toHaveBeenCalled();
  const detail = await searchGitHubIssues({
    ...target,
    query: "team/client.app#42",
    includeBody: true,
    read: vi.fn(async (path) => (path.endsWith("/42") ? response : [])),
    readPermissions,
  });
  expect(detail.issues).toMatchObject([{ permissions }]);
});

test("propagates credential revocation from the issue write or its readback without retrying", async () => {
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const write = vi.fn().mockRejectedValueOnce(denied).mockResolvedValueOnce(null);
  const readBack = vi.fn().mockRejectedValue(denied);
  const context = {
    ...target,
    read: vi.fn().mockResolvedValue(item),
    write,
    readBack,
    assertCurrent: vi.fn(),
  };
  await expect(updateGitHubIssue(context, closeIssue)).rejects.toBe(denied);
  expect(write).toHaveBeenCalledTimes(1);
  expect(readBack).not.toHaveBeenCalled();
  await expect(updateGitHubIssue(context, closeIssue)).rejects.toBe(denied);
  expect(write).toHaveBeenCalledTimes(2);
  expect(readBack).toHaveBeenCalledTimes(1);
});

test("closes the selected issue once and verifies the reason after a lost response", async () => {
  const write = vi.fn().mockRejectedValue(new Error("Connection reset"));
  const readBack = vi.fn().mockResolvedValue({
    ...item,
    state: "closed",
    state_reason: "not_planned",
    closed_at: "2026-03-02T00:00:00Z",
  });
  const result = await updateGitHubIssue(
    {
      ...target,
      read: vi.fn().mockResolvedValue(item),
      write,
      readBack,
      assertCurrent: vi.fn(),
    },
    closeIssue,
  );
  expect(result).toMatchObject({
    state: "confirmed",
    issue: { id: "900", state: "closed", closeReason: "not_planned" },
  });
  expect(write.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42", { state: "closed", state_reason: "not_planned" }],
  ]);
  expect(readBack.mock.calls).toEqual([["/repos/team/client.app/issues/42"]]);
});

test("rejects a pull request or changed issue identity before writing", async () => {
  const write = vi.fn();
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, pull_request: {} })
    .mockResolvedValueOnce({ ...item, id: 901 });
  const context = { ...target, read, write, readBack: vi.fn(), assertCurrent: vi.fn() };
  await expect(updateGitHubIssue(context, closeIssue)).rejects.toThrow("selected issue");
  await expect(updateGitHubIssue(context, closeIssue)).rejects.toThrow("selected issue");
  expect(write).not.toHaveBeenCalled();
});

test("returns the current issue on preflight conflict without writing", async () => {
  const updatedAt = "2026-03-02T00:00:00Z";
  const write = vi.fn();
  const readBack = vi.fn();
  await expect(
    updateGitHubIssue(
      {
        ...target,
        read: vi.fn().mockResolvedValue({ ...item, updated_at: updatedAt }),
        write,
        readBack,
        assertCurrent: vi.fn(),
      },
      closeIssue,
    ),
  ).resolves.toMatchObject({ state: "conflict", issue: { state: "open", updatedAt } });
  expect(write).not.toHaveBeenCalled();
  expect(readBack).not.toHaveBeenCalled();
});

test("pins an issue update and its readback to the issue node ID", async () => {
  const write = vi.fn();
  const readBack = vi.fn().mockResolvedValue({
    ...item,
    state: "closed",
    state_reason: closeIssue.reason,
    node_id: "other-node",
  });
  const context = {
    ...target,
    read: vi.fn().mockResolvedValue({ ...item, node_id: "issue-node" }),
    write,
    readBack,
    assertCurrent: vi.fn(),
  };
  await expect(updateGitHubIssue(context, { ...closeIssue, expectedNodeId: "other-node" })).rejects.toThrow(
    "selected issue",
  );
  expect(write).not.toHaveBeenCalled();
  await expect(updateGitHubIssue(context, closeIssue)).resolves.toEqual({ state: "uncertain" });
  expect(write).toHaveBeenCalledOnce();
});

test("reopens the issue without a close reason and reports an unavailable readback", async () => {
  const write = vi.fn();
  const readBack = vi.fn().mockRejectedValue(new Error("Connection reset"));
  const { reason, ...request } = closeIssue;
  await expect(
    updateGitHubIssue(
      {
        ...target,
        read: vi.fn().mockResolvedValue({ ...item, state: "closed", state_reason: reason }),
        write,
        readBack,
        assertCurrent: vi.fn(),
      },
      { ...request, action: "reopen" },
    ),
  ).resolves.toEqual({ state: "uncertain" });
  expect(write.mock.calls).toEqual([["/repos/team/client.app/issues/42", { state: "open" }]]);
});

test("requests project activity only for the verified full issue detail", async () => {
  const read = vi.fn(async (path: string) => (path.includes("/timeline") ? [] : { ...item, node_id: "issue-node" }));
  const readProjectActivity = vi.fn().mockResolvedValue({ state: "unavailable", events: [] });

  await expect(
    searchGitHubIssues({
      ...target,
      read,
      readProjectActivity,
      query: "team/client.app#43",
      includeBody: true,
    }),
  ).resolves.toMatchObject({ exact: true, issues: [] });
  await searchGitHubIssues({ ...target, read, readProjectActivity, query: "team/client.app#42" });
  expect(readProjectActivity).not.toHaveBeenCalled();

  await expect(
    searchGitHubIssues({
      ...target,
      read,
      readProjectActivity,
      query: "team/client.app#42",
      includeBody: true,
    }),
  ).resolves.toMatchObject({
    exact: true,
    issues: [
      {
        activity: { events: [], state: "complete" },
        projectActivity: { events: [], state: "unavailable" },
      },
    ],
  });
  expect(readProjectActivity.mock.calls).toEqual([["issue-node", "https://ghe.example/team/client.app/issues/42"]]);
  const projectActivityPage = { cursor: "older-events", number: 2 };
  await expect(
    searchGitHubIssues({
      ...target,
      read,
      readProjectActivity,
      query: "team/client.app#42",
      includeBody: true,
      projectActivityPage,
    }),
  ).rejects.toThrow("Invalid GitHub issue project activity page");
  await searchGitHubIssues({
    ...target,
    read,
    readProjectActivity,
    query: "team/client.app#42",
    projectActivityPage,
  });
  expect(readProjectActivity).toHaveBeenLastCalledWith(
    "issue-node",
    "https://ghe.example/team/client.app/issues/42",
    projectActivityPage,
  );
});

test("updates only the edited issue fields and reads back the result after a lost response", async () => {
  const write = vi.fn().mockRejectedValue(new Error("Connection reset"));
  const body = "Edited body";
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "edit",
    body: { expected: item.body, value: body },
  } as const;
  const readBack = vi.fn().mockResolvedValue({ ...item, body });
  await expect(
    updateGitHubIssue(
      {
        ...target,
        read: vi.fn().mockResolvedValue(item),
        write,
        readBack,
        assertCurrent: vi.fn(),
      },
      request,
    ),
  ).resolves.toMatchObject({ state: "confirmed", issue: { title: item.title, body } });
  expect(write.mock.calls).toEqual([["/repos/team/client.app/issues/42", { body }]]);
  expect(readBack).toHaveBeenCalledOnce();
});

test("rejects edits against changed or truncated content even with an unchanged timestamp", async () => {
  const prefix = "A".repeat(40_000);
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, body: "Different body" })
    .mockResolvedValueOnce({ ...item, body: prefix + "More" });
  const write = vi.fn();
  const context = { ...target, read, write, readBack: vi.fn(), assertCurrent: vi.fn() };
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "edit",
    body: { expected: item.body, value: "New body" },
  } as const;
  await expect(updateGitHubIssue(context, request)).resolves.toMatchObject({
    state: "conflict",
    issue: { body: "Different body" },
  });
  await expect(
    updateGitHubIssue(context, { ...request, body: { ...request.body, expected: prefix } }),
  ).resolves.toMatchObject({
    state: "conflict",
    issue: { body: prefix, bodyTruncated: true },
  });
  expect(write).not.toHaveBeenCalled();
});

test("posts one comment and verifies the returned issue identity and comment URL", async () => {
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "comment",
    body: "A new comment",
    expectedCommentCount: 0,
  } as const;
  const postComment = vi.fn().mockResolvedValue({
    id: 21,
    user: { login: "alice" },
    body: request.body,
    created_at: item.updated_at,
    issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/42",
    html_url: "https://example.net/invalid-link",
  });
  const write = vi.fn();
  const context = {
    ...target,
    read: vi.fn().mockResolvedValue({ ...item, comments: 0 }),
    write,
    postComment,
    readBack: vi.fn(),
    assertCurrent: vi.fn(),
  };
  await expect(updateGitHubIssue(context, request)).resolves.toEqual({
    state: "posted",
    comment: {
      id: "21",
      author: "alice",
      body: request.body,
      createdAt: item.updated_at,
      url: "https://ghe.example/team/client.app/issues/42#issuecomment-21",
    },
  });
  expect(postComment.mock.calls).toEqual([["/repos/team/client.app/issues/42/comments", { body: request.body }]]);
  expect(write).not.toHaveBeenCalled();
  expect(context.readBack).not.toHaveBeenCalled();
  const fullReceipt = await postComment();
  postComment.mockClear().mockResolvedValue({ id: 21 });
  context.readBack.mockResolvedValueOnce(fullReceipt).mockResolvedValueOnce({ ...fullReceipt, id: 22 });
  await expect(updateGitHubIssue(context, request)).resolves.toMatchObject({ state: "posted", comment: { id: "21" } });
  expect(postComment).toHaveBeenCalledOnce();
  expect(context.readBack).toHaveBeenCalledExactlyOnceWith("/repos/team/client.app/issues/comments/21");
  await expect(updateGitHubIssue(context, request)).resolves.toEqual({ state: "uncertain" });
  expect(postComment).toHaveBeenCalledTimes(2);
});

test("rejects a stale comment count before posting and does not retry unverifiable writes", async () => {
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "comment",
    body: "A new comment",
    expectedCommentCount: 0,
  } as const;
  const postComment = vi.fn().mockRejectedValueOnce(new Error("Connection reset")).mockResolvedValueOnce({
    id: 21,
    user: null,
    body: request.body,
    created_at: item.updated_at,
    issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/43",
  });
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, comments: 1 })
    .mockResolvedValue({ ...item, comments: 0 });
  const context = { ...target, read, write: vi.fn(), postComment, readBack: vi.fn(), assertCurrent: vi.fn() };
  await expect(updateGitHubIssue(context, request)).resolves.toMatchObject({ state: "conflict" });
  expect(postComment).not.toHaveBeenCalled();
  await expect(updateGitHubIssue(context, request)).resolves.toEqual({ state: "uncertain" });
  expect(postComment).toHaveBeenCalledOnce();
  await expect(updateGitHubIssue(context, request)).resolves.toEqual({ state: "uncertain" });
  expect(postComment).toHaveBeenCalledTimes(2);
});

test("uses a single patch to replace issue labels and clear assignees", async () => {
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "edit" as const,
    labels: { expected: ["triage", "bug"], value: ["needs, review", "bug"] },
    assignees: { expected: ["alice"], value: [] },
  };
  const write = vi.fn();
  const context = {
    ...target,
    write,
    assertCurrent: vi.fn(),
    read: vi.fn().mockResolvedValue({
      ...item,
      labels: [{ name: "Bug" }, "triage"],
      assignees: [{ login: "Alice" }],
    }),
    readBack: vi.fn().mockResolvedValue({
      ...item,
      labels: ["Bug", { name: "Needs, review" }],
      assignees: [],
    }),
  };
  await expect(updateGitHubIssue(context, request)).resolves.toMatchObject({
    state: "confirmed",
    issue: { labels: ["Bug", "Needs, review"], assignees: [] },
  });
  expect(write.mock.calls).toEqual([
    ["/repos/team/client.app/issues/42", { labels: ["needs, review", "bug"], assignees: [] }],
  ]);
});

test("rejects stale label edits and detects a replacement ignored by GitHub", async () => {
  const request = {
    repository: "team/client.app",
    issueId: "900",
    number: 42,
    expectedUpdatedAt: item.updated_at,
    action: "edit" as const,
    labels: { expected: ["bug"], value: [] },
  };
  const write = vi.fn();
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...item, labels: ["triage"] })
    .mockResolvedValueOnce({ ...item, labels: ["bug"] });
  const readBack = vi.fn().mockResolvedValue({ ...item, labels: ["bug"] });
  const context = { ...target, write, read, readBack, assertCurrent: vi.fn() };
  await expect(updateGitHubIssue(context, request)).resolves.toMatchObject({
    state: "conflict",
    issue: { labels: ["triage"] },
  });
  expect(write).not.toHaveBeenCalled();
  await expect(updateGitHubIssue(context, request)).resolves.toEqual({ state: "uncertain" });
  expect(write.mock.calls).toEqual([["/repos/team/client.app/issues/42", { labels: [] }]]);
});

test("exposes empty issue lists for editing and refuses to replace a truncated list", async () => {
  const request = { ...target, query: "team/client.app#42", includeBody: true };
  const labels = Array.from({ length: 101 }, (_, index) => `label-${index}`);
  const read = vi.fn(async (path: string) => (path.includes("/timeline") ? [] : { ...item, labels, assignees: [] }));
  const result = await searchGitHubIssues({ ...request, read });
  const issue = result.issues[0];
  expect(issue).toMatchObject({ assignees: [], labelsTruncated: true, labels: labels.slice(0, 100) });

  const write = vi.fn();
  await expect(
    updateGitHubIssue(
      {
        ...target,
        read,
        write,
        readBack: vi.fn(),
        assertCurrent: vi.fn(),
      },
      {
        repository: issue.repository,
        number: issue.number,
        issueId: issue.id,
        expectedUpdatedAt: issue.updatedAt,
        action: "edit",
        labels: { expected: issue.labels!, value: [] },
      },
    ),
  ).resolves.toMatchObject({ state: "conflict", issue: { labelsTruncated: true } });
  expect(write).not.toHaveBeenCalled();

  const readEmpty = vi.fn(async (path: string) =>
    path.includes("/timeline") ? [] : { ...item, labels: [], assignees: [] },
  );
  const empty = await searchGitHubIssues({ ...request, read: readEmpty });
  expect(empty.issues[0]).toMatchObject({ assignees: [], labels: [] });
});

test("rejects foreign or disabled repositories before issue creation and reports a lost response", async () => {
  const repository = "team/client.app";
  const request = { repository, title: item.title, body: item.body };
  const valid = { full_name: repository, has_issues: true, archived: false };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ...valid, full_name: "other/client.app" })
    .mockResolvedValueOnce({ ...valid, archived: true })
    .mockResolvedValue(valid);
  const post = vi
    .fn()
    .mockRejectedValueOnce(new Error("Connection reset"))
    .mockResolvedValueOnce({ ...item, repository_url: "https://ghe.example/api/v3/repos/other/client.app" });
  const readBack = vi.fn();
  const context = { ...target, read, post, readBack, assertCurrent: vi.fn() };
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "rejected" });
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "rejected" });
  expect(post).not.toHaveBeenCalled();
  await expect(createGitHubIssue(context, request)).resolves.toEqual({
    state: "uncertain",
    repositoryUrl: "https://ghe.example/team/client.app/issues",
  });
  expect(post).toHaveBeenCalledOnce();
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "uncertain" });
  expect(post).toHaveBeenCalledTimes(2);
  expect(readBack).not.toHaveBeenCalled();
  post.mockResolvedValue({ id: item.id, number: item.number });
  readBack.mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, id: 901 });
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "created", issue: { id: "900" } });
  expect(readBack).toHaveBeenCalledExactlyOnceWith("/repos/team/client.app/issues/42");
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "uncertain" });
  expect(post).toHaveBeenCalledTimes(4);
  readBack.mockClear();
  post.mockResolvedValue({
    id: item.id,
    number: item.number,
    repository_url: "https://foreign.example/api/v3/repos/team/client.app",
  });
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "uncertain" });
  expect(readBack).not.toHaveBeenCalled();

  post.mockResolvedValue({ id: item.id, number: item.number, node_id: "created-node" });
  readBack.mockResolvedValue({ ...item, node_id: "different-node" });
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "uncertain" });
  readBack.mockResolvedValue({ ...item, node_id: "created-node" });
  await expect(createGitHubIssue(context, request)).resolves.toMatchObject({ state: "created" });
});

test("lean detail skips the activity, project and permission reads the agent tools never return", async () => {
  const comment = {
    id: 8,
    body: "A follow-up",
    created_at: "2026-03-02T09:00:00Z",
    issue_url: "https://ghe.example/api/v3/repos/team/client.app/issues/42",
    user: { login: "octocat" },
  };
  const lazy = {
    readPermissions: vi.fn(),
    readProjects: vi.fn(),
    readProjectActivity: vi.fn(),
  };
  const run = async (lean?: "read" | "write") => {
    const read = vi.fn(async (path: string) =>
      path.endsWith("/comments?per_page=20") ? [comment] : { ...item, comments: 1, node_id: "I_kwDO1" },
    );
    const result = await searchGitHubIssues({
      ...target,
      ...lazy,
      read,
      query: "team/client.app#42",
      includeBody: true,
      lean,
    });
    return { read, issue: result.issues[0] };
  };

  const full = await run();
  expect(full.read.mock.calls.map(([path]) => path)).toContain("/repos/team/client.app/issues/42/timeline?per_page=30");

  // With a node id the full detail does read them, so the lean runs below prove the skip.
  expect(lazy.readPermissions).toHaveBeenCalledTimes(1);
  expect(lazy.readProjects).toHaveBeenCalledTimes(1);
  expect(lazy.readProjectActivity).toHaveBeenCalledTimes(1);
  for (const fn of Object.values(lazy)) fn.mockClear();

  const read = await run("read");
  expect(read.read.mock.calls.map(([path]) => path)).toEqual([
    "/repos/team/client.app/issues/42",
    "/repos/team/client.app/issues/42/comments?per_page=20",
  ]);
  expect(read.issue).not.toHaveProperty("activity");
  expect(read.issue?.discussion?.comments).toHaveLength(1);
  expect(read.issue?.body).toBe(item.body);

  const write = await run("write");
  expect(write.read.mock.calls.map(([path]) => path)).toEqual(["/repos/team/client.app/issues/42"]);
  expect(write.issue).toMatchObject({ id: "900", updatedAt: item.updated_at, body: item.body });
  // The comment count is what an edit or a comment guards on.
  expect(write.issue?.discussion?.total).toBe(1);
  expect(lazy.readPermissions).not.toHaveBeenCalled();
  expect(lazy.readProjects).not.toHaveBeenCalled();
  expect(lazy.readProjectActivity).not.toHaveBeenCalled();
});

test("lean detail is refused outside an exact issue lookup", async () => {
  await expect(
    searchGitHubIssues({ ...target, read: vi.fn(), query: "login", repositoryScope: "team/client.app", lean: "read" }),
  ).rejects.toThrow("exact GitHub issue");
});

const statusNodes = [
  { id: "S1", name: "In progress", category: { key: "started", state: "OPEN" } },
  { id: "S2", name: "Done", category: { key: "completed", state: "CLOSED", stateReason: "COMPLETED" } },
  { id: "S3", name: "Duplicate", category: { key: "duplicate", state: "CLOSED", stateReason: "DUPLICATE" } },
];
const statusItem = (status: { name: string; category: string }, extra = {}) => ({
  ...item,
  node_id: "I_900",
  status: { id: "x", ...status },
  ...extra,
});

test("filters a search by the exact status name and refuses an unsafe one", async () => {
  const read = vi.fn().mockResolvedValue({ items: [], incomplete_results: false, total_count: 0 });
  await searchGitHubIssues({ ...target, read, query: "", repositoryScope: "team/client.app", status: "In progress" });
  const params = new URLSearchParams(String(read.mock.calls[0]![0]).split("?")[1]);
  expect(params.get("q")).toContain('status:"In progress"');
  await expect(
    searchGitHubIssues({ ...target, read, query: "", repositoryScope: "team/client.app", status: 'a"b' }),
  ).rejects.toThrow("status name without quotation marks");
  await expect(
    searchGitHubIssues({ ...target, read, query: "", repositoryScope: "team/client.app", status: "x".repeat(101) }),
  ).rejects.toThrow("status name");
  // A status alone is a filter: the search needs no text.
  await expect(
    searchGitHubIssues({ ...target, read, query: "", status: "Done", repositoryFilters: ["team/client.app"] }),
  ).resolves.toMatchObject({ issues: [] });
});

test("the issue detail carries the status options, and a failed status read leaves them out", async () => {
  const read = vi.fn(async (path: string) =>
    path.endsWith("/timeline?per_page=30") ? [] : statusItem({ name: "Done", category: "completed" }),
  );
  const access = { viewerCanSetStatus: true, statusOptions: [] };
  const detail = await searchGitHubIssues({
    ...target,
    read,
    query: "team/client.app#42",
    includeBody: true,
    readStatusAccess: async () => access,
  });
  expect(detail.issues[0]).toMatchObject({ status: { name: "Done", category: "completed" }, viewerCanSetStatus: true });
  const failed = await searchGitHubIssues({
    ...target,
    read,
    query: "team/client.app#42",
    includeBody: true,
    readStatusAccess: async () => {
      throw new Error("boom");
    },
  });
  expect(failed.issues[0]).not.toHaveProperty("statusOptions");
  const writeLean = vi.fn();
  await searchGitHubIssues({
    ...target,
    read,
    query: "team/client.app#42",
    includeBody: true,
    lean: "write",
    readStatusAccess: writeLean,
  });
  expect(writeLean).not.toHaveBeenCalled();
  await searchGitHubIssues({
    ...target,
    read,
    query: "team/client.app#42",
    includeBody: true,
    lean: "read",
    readStatusAccess: async () => access,
  });
});

function statusContext(overrides: Record<string, unknown> = {}) {
  const options = [
    { id: "S1", name: "In progress", category: "started", closes: false },
    { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
    { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
  ];
  let current = statusItem({ name: "In progress", category: "started" });
  const read = vi.fn(async () => current);
  const mutate = vi.fn(async () => {
    current = statusItem(
      { name: "Done", category: "completed" },
      { state: "closed", state_reason: "completed", updated_at: "2026-03-02T00:00:00Z" },
    );
    return undefined;
  });
  const context = {
    ...target,
    read,
    readBack: read,
    readStatusAccess: vi.fn(async () => ({ viewerCanSetStatus: true, statusOptions: options })),
    mutate,
    assertCurrent: vi.fn(),
    ...overrides,
  };
  return { context, mutate, read };
}
const statusChange = {
  repository: "team/client.app",
  number: 42,
  issueId: "900",
  expectedNodeId: "I_900",
  expectedUpdatedAt: item.updated_at,
  statusId: "S2",
};

test("changes the status, reads the issue back and returns it", async () => {
  const { context, mutate } = statusContext();
  const result = await setGitHubIssueStatus(context, statusChange);
  expect(mutate).toHaveBeenCalledExactlyOnceWith("I_900", "S2");
  expect(result).toMatchObject({
    state: "confirmed",
    issue: { state: "closed", closeReason: "completed", status: { name: "Done" } },
  });
});

test("refuses Duplicate, an unknown status, a missing permission and unavailable statuses without writing", async () => {
  const cases: Array<[Record<string, unknown>, Partial<typeof statusChange>, string]> = [
    [{}, { statusId: "S3" }, "duplicates"],
    [{}, { statusId: "nope" }, "does not exist"],
    [
      {
        readStatusAccess: async () => ({
          viewerCanSetStatus: false,
          statusOptions: [{ id: "S2", name: "Done", category: "completed", closes: true }],
        }),
      },
      {},
      "cannot change the status",
    ],
    [{ readStatusAccess: async () => undefined }, {}, "not available"],
  ];
  for (const [overrides, change, message] of cases) {
    const { context, mutate } = statusContext(overrides);
    await expect(setGitHubIssueStatus(context, { ...statusChange, ...change })).resolves.toMatchObject({
      state: "rejected",
      message: expect.stringContaining(message),
    });
    expect(mutate).not.toHaveBeenCalled();
  }
});

test("a stale updatedAt is a conflict and GitHub's refusal is a rejection", async () => {
  const stale = statusContext();
  await expect(
    setGitHubIssueStatus(stale.context, { ...statusChange, expectedUpdatedAt: "2025-01-01T00:00:00Z" }),
  ).resolves.toMatchObject({ state: "conflict" });
  expect(stale.mutate).not.toHaveBeenCalled();
  const refused = statusContext({ mutate: vi.fn(async () => "Status cannot be set") });
  await expect(setGitHubIssueStatus(refused.context, statusChange)).resolves.toMatchObject({
    state: "rejected",
    message: "Status cannot be set",
  });
  const unchanged = statusContext({ mutate: vi.fn(async () => undefined) });
  await expect(setGitHubIssueStatus(unchanged.context, statusChange)).resolves.toEqual({ state: "uncertain" });
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const auth = statusContext({
    mutate: vi.fn(async () => {
      throw denied;
    }),
  });
  await expect(setGitHubIssueStatus(auth.context, statusChange)).rejects.toBe(denied);
});

test("a detail is marked uncacheable when a part could not be read, not when GitHub has none", async () => {
  const read = vi.fn(async (path: string) => (path.endsWith("/timeline?per_page=30") ? [] : item));
  const run = async (extra: Record<string, unknown>) => {
    const markUncacheable = vi.fn();
    await searchGitHubIssues({
      ...target,
      read,
      markUncacheable,
      query: "team/client.app#42",
      includeBody: true,
      ...extra,
    });
    return markUncacheable;
  };
  expect(await run({})).not.toHaveBeenCalled();
  // No statuses on the host is an answer; a failed status read is not.
  const withNode = vi.fn(async (path: string) =>
    path.endsWith("/timeline?per_page=30") ? [] : { ...item, node_id: "I_1" },
  );
  const statusRun = async (readStatusAccess: () => Promise<undefined>) => {
    const markUncacheable = vi.fn();
    await searchGitHubIssues({
      ...target,
      read: withNode,
      markUncacheable,
      query: "team/client.app#42",
      includeBody: true,
      readStatusAccess,
      readProjects: async () => ({ state: "complete", entries: [] }),
      readProjectActivity: async () => ({ state: "complete", events: [] }),
      readPermissions: async () => ({ canClose: true }) as never,
    });
    return markUncacheable;
  };
  expect(await statusRun(async () => undefined)).not.toHaveBeenCalled();
  expect(
    await statusRun(async () => {
      throw new Error("boom");
    }),
  ).toHaveBeenCalledOnce();
  // A part that answered "unavailable" degrades the detail too.
  const failingActivity = vi.fn(async (path: string) => {
    if (path.endsWith("/timeline?per_page=30")) throw new Error("boom");
    return item;
  });
  const markUncacheable = vi.fn();
  await searchGitHubIssues({
    ...target,
    read: failingActivity,
    markUncacheable,
    query: "team/client.app#42",
    includeBody: true,
  });
  expect(markUncacheable).toHaveBeenCalledOnce();
});

test("a search page is marked uncacheable when GitHub says it is incomplete or the title scan failed", async () => {
  const page = (incomplete: boolean) => ({ total_count: 1, incomplete_results: incomplete, items: [item] });
  const markUncacheable = vi.fn();
  await searchGitHubIssues({
    ...target,
    read: async (path: string) => (path.startsWith("/search/") ? page(true) : []),
    markUncacheable,
    query: "login",
    repositoryScope: "team/client.app",
  });
  expect(markUncacheable).toHaveBeenCalledOnce();
  markUncacheable.mockClear();
  await searchGitHubIssues({
    ...target,
    read: async (path: string) => {
      if (path.startsWith("/search/")) return page(false);
      throw new Error("secondary rate limit");
    },
    markUncacheable,
    query: "tes",
    repositoryScope: "team/client.app",
  });
  expect(markUncacheable).toHaveBeenCalledOnce();
  markUncacheable.mockClear();
  await searchGitHubIssues({
    ...target,
    read: async (path: string) => (path.startsWith("/search/") ? page(false) : []),
    markUncacheable,
    query: "login",
    repositoryScope: "team/client.app",
  });
  expect(markUncacheable).not.toHaveBeenCalled();
});
