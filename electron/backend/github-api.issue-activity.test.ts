import { describe, expect, it, vi } from "vitest";
import { createGitHubApi } from "./github-api.js";

const connection = { id: "c", apiBaseUrl: "https://api.github.com", profileId: "p" };
const issueJson = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/o/r/issues/${number}`,
  state: "open",
  created_at: "2026-01-01T00:00:00Z",
  body: "SECRET BODY",
  labels: [{ name: "ready" }, "plain"],
  user: { login: "alice" },
  ...extra,
});
function api(handler: (url: URL) => unknown) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => Response.json(handler(new URL(String(input)))));
  return { api: createGitHubApi(fetchImpl as unknown as typeof fetch), fetchImpl };
}

describe("GitHub repository issue activity", () => {
  it("reads the newest ids as a baseline", async () => {
    const { api: client, fetchImpl } = api((url) =>
      url.pathname.endsWith("/issues/events")
        ? [{ id: 900 }]
        : url.pathname.endsWith("/issues/comments")
          ? [{ id: 700 }]
          : [issueJson(31)],
    );
    expect(await client.readIssueActivityMarkers(connection, "t", "o", "r")).toEqual({
      eventId: 900,
      commentId: 700,
      issueNumber: 31,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("returns zero markers for an empty repository", async () => {
    const { api: client } = api(() => []);
    expect(await client.readIssueActivityMarkers(connection, "t", "o", "r")).toEqual({
      eventId: 0,
      commentId: 0,
      issueNumber: 0,
    });
  });

  it("lists events newer than the cursor, stops paging at it, and drops issue bodies", async () => {
    const { api: client, fetchImpl } = api((url) => [
      {
        id: 12,
        event: "labeled",
        created_at: "2026-01-01T00:00:00Z",
        actor: { login: "bob" },
        label: { name: "ready" },
        issue: issueJson(3),
      },
      {
        id: 11,
        event: "assigned",
        created_at: "2026-01-01T00:00:00Z",
        assignee: { login: "bot" },
        issue: issueJson(4, { pull_request: { url: "x" } }),
      },
      { id: 10, event: "closed", created_at: "2026-01-01T00:00:00Z", issue: issueJson(5) },
      { id: 9, event: "closed", created_at: "2026-01-01T00:00:00Z", issue: issueJson(6) },
    ]);
    const events = await client.listRepositoryIssueEvents(connection, "t", "o", "r", 10);
    expect(events.map((event) => event.id)).toEqual([12, 11]);
    expect(events[0]).toMatchObject({ event: "labeled", actor: "bob", label: "ready" });
    expect(events[0]!.issue).toMatchObject({
      number: 3,
      labels: ["ready", "plain"],
      isPullRequest: false,
      author: "alice",
    });
    expect(events[1]).toMatchObject({ assignee: "bot", issue: { isPullRequest: true } });
    expect(JSON.stringify(events)).not.toContain("SECRET BODY");
    // The cursor was reached on the first page, so there is no second request.
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("lists comments after the cursor with the issue number from issue_url, without bodies", async () => {
    const { api: client, fetchImpl } = api(() => [
      {
        id: 5,
        created_at: "2026-01-01T00:00:00Z",
        issue_url: "https://api.github.com/repos/o/r/issues/8",
        user: { login: "c" },
        body: "SECRET BODY",
      },
      { id: 4, created_at: "2026-01-01T00:00:00Z", issue_url: "https://api.github.com/repos/o/r/issues/9" },
      { id: 6, created_at: "2026-01-01T00:00:00Z", issue_url: "not-a-url" },
    ]);
    const comments = await client.listRepositoryIssueComments(connection, "t", "o", "r", "2026-01-01T00:00:00Z", 4);
    expect(comments).toEqual([{ id: 5, createdAt: "2026-01-01T00:00:00Z", issueNumber: 8, author: "c" }]);
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.searchParams.get("since")).toBe("2026-01-01T00:00:00Z");
  });

  it("lists issues and pull requests updated since a time, any state", async () => {
    const { api: client, fetchImpl } = api(() => [issueJson(1), issueJson(2, { pull_request: {}, state: "closed" })]);
    const issues = await client.listRepositoryIssuesSince(connection, "t", "o", "r", "2026-01-01T00:00:00Z");
    expect(issues.map((issue) => [issue.number, issue.isPullRequest, issue.state])).toEqual([
      [1, false, "open"],
      [2, true, "closed"],
    ]);
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.searchParams.get("state")).toBe("all");
    expect(JSON.stringify(issues)).not.toContain("SECRET BODY");
  });

  it("reports a list that was cut off at the page limit instead of truncating silently", async () => {
    const { api: client, fetchImpl } = api(() => Array.from({ length: 50 }, (_, index) => issueJson(index + 1)));
    const onTruncated = vi.fn();
    const issues = await client.listRepositoryIssuesSince(
      connection,
      "t",
      "o",
      "r",
      "2026-01-01T00:00:00Z",
      undefined,
      onTruncated,
    );
    expect(issues).toHaveLength(250);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(onTruncated).toHaveBeenCalledOnce();
  });

  it("reads one issue's metadata only", async () => {
    const { api: client } = api(() => issueJson(7, { labels: [{ name: "a" }] }));
    expect(await client.getRepositoryIssueMetadata(connection, "t", "o", "r", 7)).toEqual({
      number: 7,
      title: "Issue 7",
      webUrl: "https://github.com/o/r/issues/7",
      state: "open",
      createdAt: "2026-01-01T00:00:00Z",
      labels: ["a"],
      isPullRequest: false,
      author: "alice",
    });
  });

  describe("pagination links", () => {
    const comment = (id: number) => ({
      id,
      created_at: "2026-01-01T00:00:00Z",
      issue_url: "https://api.github.com/repos/o/r/issues/1",
    });
    const fullPage = Array.from({ length: 50 }, (_, index) => comment(100 + index));
    function paged(link: string) {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        return url.searchParams.get("page") === "2" || url.origin !== "https://api.github.com"
          ? Response.json([comment(999)])
          : Response.json(fullPage, { headers: { link: `<${link}>; rel="next"` } });
      });
      return { client: createGitHubApi(fetchImpl as unknown as typeof fetch), fetchImpl };
    }
    it("follows GitHub's repository-id alias of the same list", async () => {
      const { client, fetchImpl } = paged(
        "https://api.github.com/repositories/42/issues/comments?since=2026-01-01T00%3A00%3A00Z&sort=created&direction=asc&per_page=50&page=2",
      );
      const comments = await client.listRepositoryIssueComments(connection, "t", "o", "r", "2026-01-01T00:00:00Z", 0);
      expect(comments).toHaveLength(51);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
    it("refuses a next link on another host or another list, so the token is never sent there", async () => {
      for (const link of [
        "https://evil.example/repos/o/r/issues/comments?since=2026-01-01T00%3A00%3A00Z&sort=created&direction=asc&per_page=50&page=2",
        "https://api.github.com/repos/o/r/issues?since=2026-01-01T00%3A00%3A00Z&sort=created&direction=asc&per_page=50&page=2",
      ]) {
        const { client, fetchImpl } = paged(link);
        await expect(
          client.listRepositoryIssueComments(connection, "t", "o", "r", "2026-01-01T00:00:00Z", 0),
        ).rejects.toThrow("pagination");
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      }
    });
  });
});
