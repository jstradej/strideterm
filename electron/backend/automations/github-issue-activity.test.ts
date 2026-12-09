import { describe, expect, it, vi } from "vitest";
import {
  ISSUE_ACTIVITY_OVERLAP_MS,
  pollGitHubIssueActivity,
  type GitHubIssueActivityComment,
  type GitHubIssueActivityEvent,
  type GitHubIssueActivityIssue,
  type GitHubIssueCursor,
  type GitHubIssueFeed,
} from "./github-issue-activity.js";

const scope = { host: "GitHub.com", profileId: "p1", connectionId: "c1", repositoryName: "Org/Ideas" };
const now = new Date("2026-01-01T12:00:00Z");

function issue(number: number, extra: Partial<GitHubIssueActivityIssue> = {}): GitHubIssueActivityIssue {
  return {
    number,
    title: `Issue ${number}`,
    webUrl: `https://github.com/org/ideas/issues/${number}`,
    state: "open",
    createdAt: "2026-01-01T00:00:00Z",
    labels: [],
    isPullRequest: false,
    ...extra,
  };
}
function feed(parts: {
  events?: GitHubIssueActivityEvent[];
  comments?: GitHubIssueActivityComment[];
  issues?: GitHubIssueActivityIssue[];
  lookup?: Record<number, GitHubIssueActivityIssue>;
  markers?: { eventId: number; commentId: number; issueNumber: number };
}): GitHubIssueFeed & { calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn();
  return {
    calls,
    markers: async () => {
      calls("markers");
      return parts.markers ?? { eventId: 100, commentId: 200, issueNumber: 9 };
    },
    events: async (afterId) => {
      calls("events", afterId);
      return (parts.events ?? []).filter((item) => item.id > afterId);
    },
    comments: async (since, afterId) => {
      calls("comments", since, afterId);
      return (parts.comments ?? []).filter((item) => item.id > afterId);
    },
    issuesSince: async (since) => {
      calls("issues", since);
      return parts.issues ?? [];
    },
    issue: async (number) => {
      calls("issue", number);
      return parts.lookup?.[number] ?? null;
    },
  };
}
const cursor: GitHubIssueCursor = { since: "2026-01-01T11:00:00Z", eventId: 100, commentId: 200, issueNumber: 9 };

describe("GitHub issue activity detection", () => {
  it("only baselines on the first poll, so existing history never floods", async () => {
    const source = feed({
      events: [{ id: 150, event: "labeled", createdAt: "2026-01-01T01:00:00Z", issue: issue(3), label: "ready" }],
      issues: [issue(10)],
    });
    const result = await pollGitHubIssueActivity(source, undefined, scope, now);
    expect(result.events).toEqual([]);
    expect(result.cursor).toEqual({ since: now.toISOString(), eventId: 100, commentId: 200, issueNumber: 9 });
    expect(source.calls).toHaveBeenCalledTimes(1);
    expect(source.calls).toHaveBeenCalledWith("markers");
  });

  it("detects new, labeled, assigned, comment, closed and reopened in order with metadata only", async () => {
    const target = issue(10, { labels: ["ready"], author: "alice", createdAt: "2026-01-01T11:10:00Z" });
    const source = feed({
      issues: [target, issue(5, { createdAt: "2025-12-01T00:00:00Z" })],
      events: [
        { id: 105, event: "reopened", createdAt: "2026-01-01T11:50:00Z", issue: target, actor: "bob" },
        { id: 104, event: "closed", createdAt: "2026-01-01T11:40:00Z", issue: target, actor: "bob" },
        {
          id: 103,
          event: "assigned",
          createdAt: "2026-01-01T11:20:00Z",
          issue: target,
          actor: "alice",
          assignee: "bot",
        },
        { id: 102, event: "labeled", createdAt: "2026-01-01T11:10:00Z", issue: target, actor: "alice", label: "ready" },
        { id: 101, event: "milestoned", createdAt: "2026-01-01T11:11:00Z", issue: target },
      ],
      comments: [{ id: 201, createdAt: "2026-01-01T11:30:00Z", issueNumber: 10, author: "carol" }],
    });
    const { events, cursor: next } = await pollGitHubIssueActivity(source, cursor, scope, now);
    expect(events.map((event) => event.kind)).toEqual([
      "issue-new",
      "issue-labeled",
      "issue-assigned",
      "issue-new-comment",
      "issue-closed",
      "issue-reopened",
    ]);
    expect(events[1]!.issue).toMatchObject({ label: "ready", actor: "alice", number: 10, labels: ["ready"] });
    expect(events[2]!.issue).toMatchObject({ assignee: "bot" });
    expect(events[3]!.issue).toMatchObject({ actor: "carol" });
    expect(new Set(events.map((event) => event.id)).size).toBe(6);
    for (const event of events) {
      expect(event).toMatchObject({ source: "github", profileId: "p1", connectionId: "c1" });
      expect(event.issue).toMatchObject({ host: "github.com", repositoryName: "Org/Ideas", number: 10 });
      expect(Object.keys(event.issue!)).not.toContain("body");
    }
    expect(next).toEqual({
      since: new Date(now.getTime() - ISSUE_ACTIVITY_OVERLAP_MS).toISOString(),
      eventId: 105,
      commentId: 201,
      issueNumber: 10,
    });
  });

  it("orders events inside one second by their cause, not by arrival", async () => {
    const target = issue(11, { createdAt: "2026-01-01T11:10:00Z" });
    const { events } = await pollGitHubIssueActivity(
      feed({
        issues: [target],
        events: [{ id: 102, event: "labeled", createdAt: "2026-01-01T11:10:00Z", issue: target, label: "a" }],
        comments: [{ id: 201, createdAt: "2026-01-01T11:10:00Z", issueNumber: 11 }],
      }),
      cursor,
      scope,
      now,
    );
    expect(events.map((event) => event.kind)).toEqual(["issue-new", "issue-labeled", "issue-new-comment"]);
  });

  it("excludes pull requests: items, their events and their comments", async () => {
    const pr = issue(12, { isPullRequest: true });
    const real = issue(13);
    const source = feed({
      issues: [pr, real],
      events: [
        { id: 110, event: "labeled", createdAt: "2026-01-01T11:10:00Z", issue: pr, label: "x" },
        { id: 111, event: "closed", createdAt: "2026-01-01T11:11:00Z", issue: pr },
      ],
      comments: [
        { id: 210, createdAt: "2026-01-01T11:12:00Z", issueNumber: 12 },
        { id: 211, createdAt: "2026-01-01T11:13:00Z", issueNumber: 777 },
      ],
      lookup: { 777: issue(777, { isPullRequest: true }) },
    });
    const { events, cursor: next } = await pollGitHubIssueActivity(source, cursor, scope, now);
    expect(events.map((event) => [event.kind, event.issue!.number])).toEqual([["issue-new", 13]]);
    // They still advance the cursor, so they are not examined again.
    expect(next.eventId).toBe(111);
    expect(next.commentId).toBe(211);
    expect(next.issueNumber).toBe(13);
    expect(source.calls).toHaveBeenCalledWith("issue", 777);
  });

  it("ignores events and comments at or below the cursor and never repeats an issue number", async () => {
    const old = issue(9, { createdAt: "2026-01-01T11:00:00Z" });
    const { events } = await pollGitHubIssueActivity(
      feed({
        issues: [old],
        events: [{ id: 100, event: "closed", createdAt: "2026-01-01T11:00:00Z", issue: old }],
        comments: [{ id: 200, createdAt: "2026-01-01T11:00:00Z", issueNumber: 9 }],
      }),
      cursor,
      scope,
      now,
    );
    expect(events).toEqual([]);
  });

  it("resolves a comment's issue by lookup when it is outside the updated window, and skips unknown issues", async () => {
    const lookup = { 4: issue(4, { labels: ["ready"] }) };
    const { events, skippedComments } = await pollGitHubIssueActivity(
      feed({
        comments: [
          { id: 201, createdAt: "2026-01-01T11:30:00Z", issueNumber: 4 },
          { id: 202, createdAt: "2026-01-01T11:31:00Z", issueNumber: 99 },
        ],
        lookup,
      }),
      cursor,
      scope,
      now,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "issue-new-comment", issue: { number: 4, labels: ["ready"] } });
    expect(skippedComments).toBe(1);
  });

  it("stamps the time GitHub reports, never later than the poll", async () => {
    const future = issue(14, { createdAt: "2030-01-01T00:00:00Z" });
    const { events } = await pollGitHubIssueActivity(feed({ issues: [future] }), cursor, scope, now);
    expect(events[0]!.detectedAt).toBe(now.toISOString());
    const past = await pollGitHubIssueActivity(
      feed({ issues: [issue(15, { createdAt: "2026-01-01T11:11:11Z" })] }),
      cursor,
      scope,
      now,
    );
    expect(past.events[0]!.detectedAt).toBe("2026-01-01T11:11:11.000Z");
  });

  it("builds ids from the lower-cased host and repository so overlapping polls dedupe", async () => {
    const target = issue(10);
    const run = () =>
      pollGitHubIssueActivity(
        feed({ events: [{ id: 150, event: "closed", createdAt: "2026-01-01T11:10:00Z", issue: target }] }),
        cursor,
        scope,
        now,
      );
    expect((await run()).events[0]!.id).toBe("issue:github.com/org/ideas:event:150");
    expect((await run()).events[0]!.id).toBe((await run()).events[0]!.id);
  });

  it("does not move the cursor backwards", async () => {
    const result = await pollGitHubIssueActivity(feed({}), { ...cursor, since: "2026-01-01T12:30:00Z" }, scope, now);
    expect(result.cursor.since).toBe("2026-01-01T12:30:00Z");
  });

  it("leaves the caller's cursor untouched when a request fails", async () => {
    const failing = feed({});
    failing.comments = async () => {
      throw new Error("boom");
    };
    await expect(pollGitHubIssueActivity(failing, cursor, scope, now)).rejects.toThrow("boom");
  });
});
