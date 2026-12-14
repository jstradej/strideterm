import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationEvent } from "../../shared/automation-events.js";
import type { AppState } from "../../shared/types/state.js";
import { GitHubHttpError } from "../github-http-error.js";
import type { GitHubIssueFeed } from "./github-issue-activity.js";
import {
  GitHubIssueCursorStore,
  GitHubIssuePoller,
  type GitHubIssuePollerOptions,
  githubIssuePollTargets,
  repositoryIssuePollingProblems,
  planGitHubIssuePolling,
  type RepositoryIssuePollTarget,
} from "./github-issue-poller.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "issue-cursors-"));
  dirs.push(dir);
  return path.join(dir, "cursors.json");
}

type Conn = {
  id: string;
  profileId?: string;
  enabled?: boolean;
  repositoryFilters?: string[];
  ownerFilters?: string[];
};
function appState(
  automations: Array<{ id: string; profileId?: string; enabled?: boolean; trigger: Record<string, unknown> }>,
  connections: Conn[],
): Pick<AppState, "workspaces" | "settings"> {
  return {
    workspaces: automations.map((item) => ({
      id: item.id,
      kind: "automation",
      profileId: item.profileId,
      automation: { enabled: item.enabled ?? true, trigger: { type: "event", source: "github", ...item.trigger } },
    })),
    settings: { integrations: { github: { connections } } },
  } as unknown as Pick<AppState, "workspaces" | "settings">;
}
const issueTrigger = (repositories: string[], extra: Record<string, unknown> = {}) => ({
  kinds: ["issue-new"],
  repositories,
  ...extra,
});

describe("githubIssuePollTargets", () => {
  const connections: Conn[] = [
    { id: "c1", profileId: "p1" },
    { id: "c2", profileId: "p2" },
  ];
  it("polls only repositories named by enabled issue triggers, in the automation's own profile", () => {
    const targets = githubIssuePollTargets(
      appState(
        [
          { id: "a", profileId: "p1", trigger: issueTrigger(["org/ideas"]) },
          { id: "b", profileId: "p2", trigger: issueTrigger(["org/other"]) },
          { id: "off", profileId: "p1", enabled: false, trigger: issueTrigger(["org/off"]) },
          { id: "pr", profileId: "p1", trigger: { kinds: ["pr-new"], repositories: ["org/pr"] } },
          { id: "jira", profileId: "p1", trigger: { source: "jira", kinds: ["jira-issue-added"] } },
        ],
        connections,
      ),
    );
    expect(targets).toEqual([
      { profileId: "p1", connectionId: "c1", repositoryName: "org/ideas" },
      { profileId: "p2", connectionId: "c2", repositoryName: "org/other" },
    ]);
  });
  it("never uses another profile's connection, and treats a missing profile as default", () => {
    expect(
      githubIssuePollTargets(
        appState([{ id: "a", profileId: "p1", trigger: issueTrigger(["o/r"], { connectionId: "c2" }) }], connections),
      ),
    ).toEqual([]);
    expect(githubIssuePollTargets(appState([{ id: "a", trigger: issueTrigger(["o/r"]) }], [{ id: "d" }]))).toEqual([
      { profileId: "default", connectionId: "d", repositoryName: "o/r" },
    ]);
  });
  it("deduplicates repositories case-insensitively across automations and skips disabled or out-of-scope connections", () => {
    const targets = githubIssuePollTargets(
      appState(
        [
          { id: "a", profileId: "p1", trigger: issueTrigger(["Org/Ideas"]) },
          { id: "b", profileId: "p1", trigger: issueTrigger(["org/ideas", "org/second"]) },
        ],
        [
          { id: "off", profileId: "p1", enabled: false },
          { id: "scoped", profileId: "p1", ownerFilters: ["someone"] },
          { id: "ok", profileId: "p1", repositoryFilters: ["ORG/IDEAS", "org/second"] },
        ],
      ),
    );
    expect(targets.map((target) => [target.connectionId, target.repositoryName])).toEqual([
      ["ok", "Org/Ideas"],
      ["ok", "org/second"],
    ]);
  });
  it("reads a repository through every allowed connection of the profile unless the trigger pins one", () => {
    const both: Conn[] = [
      { id: "personal", profileId: "p1" },
      { id: "work", profileId: "p1" },
    ];
    const any = githubIssuePollTargets(appState([{ id: "a", profileId: "p1", trigger: issueTrigger(["o/r"]) }], both));
    expect(any.map((target) => target.connectionId)).toEqual(["personal", "work"]);
    const pinned = githubIssuePollTargets(
      appState([{ id: "a", profileId: "p1", trigger: issueTrigger(["o/r"], { connectionId: "work" }) }], both),
    );
    expect(pinned.map((target) => target.connectionId)).toEqual(["work"]);
  });
  it("ignores repository names that are not owner/repository", () => {
    expect(
      githubIssuePollTargets(
        appState([{ id: "a", profileId: "p1", trigger: issueTrigger(["nope", "a/b/c", "x/y"]) }], connections),
      ),
    ).toEqual([{ profileId: "p1", connectionId: "c1", repositoryName: "x/y" }]);
  });
});

describe("GitHubIssueCursorStore", () => {
  const cursor = { since: "2026-01-01T00:00:00Z", eventId: 1, commentId: 2, issueNumber: 3 };
  it("persists cursors across instances and prunes unused ones", async () => {
    const file = await tempFile();
    const first = new GitHubIssueCursorStore(file, () => {});
    await first.set("a", cursor);
    await first.set("b", { ...cursor, eventId: 9 });
    const second = new GitHubIssueCursorStore(file, () => {});
    expect(await second.get("a")).toEqual(cursor);
    await second.retain(new Set(["b"]));
    const third = new GitHubIssueCursorStore(file, () => {});
    expect(await third.get("a")).toBeUndefined();
    expect((await third.get("b"))?.eventId).toBe(9);
  });
  it("starts from a fresh baseline when the file is damaged, and says so", async () => {
    const file = await tempFile();
    await writeFile(file, "{not json");
    const warn = vi.fn();
    const store = new GitHubIssueCursorStore(file, warn);
    expect(await store.get("a")).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    await store.set("a", cursor);
    expect(JSON.parse(await readFile(file, "utf8")).cursors.a).toEqual(cursor);
  });
  it("stays silent about a missing file", async () => {
    const warn = vi.fn();
    expect(await new GitHubIssueCursorStore(`${await tempFile()}.missing`, warn).get("a")).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("GitHubIssuePoller", () => {
  const target: RepositoryIssuePollTarget = { profileId: "p1", connectionId: "c1", repositoryName: "Org/Ideas" };
  function setup(options: { targets?: RepositoryIssuePollTarget[]; feed?: Partial<GitHubIssueFeed> } = {}) {
    let time = Date.parse("2026-01-01T12:00:00Z");
    const published: AutomationEvent[] = [];
    const warn = vi.fn();
    const info = vi.fn();
    const baseFeed: GitHubIssueFeed = {
      markers: async () => ({ eventId: 1, commentId: 1, issueNumber: 1 }),
      events: async () => [],
      comments: async () => [],
      issuesSince: async () => [],
      issue: async () => null,
      ...options.feed,
    };
    const resolve = vi.fn(() => ({ feed: baseFeed, host: "github.com", intervalMs: 60_000 }));
    return {
      published,
      warn,
      info,
      resolve,
      advance: (ms: number) => (time += ms),
      make: (file: string, extra: Partial<GitHubIssuePollerOptions> = {}) =>
        new GitHubIssuePoller({
          targets: () => options.targets ?? [target],
          resolve,
          cursors: new GitHubIssueCursorStore(file, () => {}),
          publish: (event) => published.push(event),
          warn,
          info,
          now: () => time,
          ...extra,
        }),
    };
  }

  it("baselines silently, then publishes new activity once and persists the cursor across restarts", async () => {
    const file = await tempFile();
    const issue = {
      number: 5,
      title: "T",
      webUrl: "u",
      state: "open" as const,
      createdAt: "2026-01-01T12:00:30Z",
      labels: [],
      isPullRequest: false,
    };
    const ctx = setup({ feed: { issuesSince: async () => [issue] } });
    const poller = ctx.make(file);
    await poller.pollDue();
    expect(ctx.published).toEqual([]);
    ctx.advance(60_000);
    await poller.pollDue();
    expect(ctx.published.map((event) => event.kind)).toEqual(["issue-new"]);
    // A restart (new poller and store on the same file) neither replays nor re-baselines.
    ctx.advance(60_000);
    await ctx.make(file).pollDue();
    expect(ctx.published).toHaveLength(1);
  });

  it("waits for the connection's poll interval and polls nothing without targets", async () => {
    const markers = vi.fn(async () => ({ eventId: 1, commentId: 1, issueNumber: 1 }));
    const ctx = setup({ feed: { markers } });
    const poller = ctx.make(await tempFile());
    await poller.pollDue();
    await poller.pollDue();
    expect(markers).toHaveBeenCalledOnce();
    const idle = setup({ targets: [], feed: { markers } });
    await idle.make(await tempFile()).pollDue();
    expect(idle.resolve).not.toHaveBeenCalled();
    expect(markers).toHaveBeenCalledOnce();
  });

  it("backs off after a failure, keeps the cursor, logs once per cause, and recovers", async () => {
    const file = await tempFile();
    let failing = true;
    const events = vi.fn(async () => {
      if (failing) throw new Error("GitHub is down");
      return [];
    });
    const ctx = setup({ feed: { events } });
    const poller = ctx.make(file);
    await poller.pollDue(); // baseline
    ctx.advance(60_000);
    await poller.pollDue();
    expect(events).toHaveBeenCalledOnce();
    ctx.advance(60_000); // still inside the doubled backoff
    await poller.pollDue();
    expect(events).toHaveBeenCalledOnce();
    ctx.advance(120_000);
    await poller.pollDue();
    expect(events).toHaveBeenCalledTimes(2);
    expect(ctx.warn).toHaveBeenCalledOnce();
    expect(ctx.warn).toHaveBeenCalledWith(
      "GitHub issue polling failed",
      expect.objectContaining({
        repository: "Org/Ideas",
        connectionId: "c1",
        profileId: "p1",
        err: "GitHub is down",
      }),
    );
    failing = false;
    ctx.advance(10 * 60_000);
    await poller.pollDue();
    expect(ctx.info).toHaveBeenCalledWith("GitHub issue polling recovered", {
      repository: "Org/Ideas",
      connectionId: "c1",
      profileId: "p1",
    });
    expect(poller.health()).toEqual([]);
  });

  it("waits out a GitHub rate limit using the cooldown the API client reported", async () => {
    const limited = new GitHubHttpError(
      new Response(null, { status: 429, headers: { "retry-after": "600" } }),
      "rate limited",
      Date.parse("2026-01-01T12:01:00Z"),
    );
    const events = vi.fn(async () => {
      throw limited;
    });
    const ctx = setup({ feed: { events } });
    const poller = ctx.make(await tempFile());
    await poller.pollDue(); // baseline at 12:00
    ctx.advance(60_000);
    await poller.pollDue(); // rate limited at 12:01, retry at 12:11
    ctx.advance(8 * 60_000);
    await poller.pollDue();
    expect(events).toHaveBeenCalledOnce();
    ctx.advance(3 * 60_000);
    await poller.pollDue();
    expect(events).toHaveBeenCalledTimes(2);
  });

  it("treats an unavailable connection as nothing to poll and retries later", async () => {
    const ctx = setup();
    ctx.resolve.mockReturnValueOnce(null as never);
    const poller = ctx.make(await tempFile());
    await poller.pollDue();
    expect(ctx.warn).not.toHaveBeenCalled();
    ctx.advance(61_000);
    await poller.pollDue();
    expect(ctx.info).toHaveBeenCalledWith("GitHub issue polling baseline established", { repository: "Org/Ideas" });
  });

  it("reports a connection that cannot be used and never logs issue content", async () => {
    const ctx = setup();
    ctx.resolve.mockImplementationOnce(() => {
      throw new Error("PAT is missing.");
    });
    await ctx.make(await tempFile()).pollDue();
    expect(ctx.warn).toHaveBeenCalledWith(
      "GitHub issue polling failed",
      expect.objectContaining({ err: "PAT is missing." }),
    );
    expect(JSON.stringify([ctx.warn.mock.calls, ctx.info.mock.calls])).not.toMatch(/body/iu);
  });

  it("exposes a readable cause and the next attempt while polling fails, and tells the dashboard when it changes", async () => {
    const events = vi.fn(async () => {
      throw new GitHubHttpError(new Response(null, { status: 404 }), "not found", Date.parse("2026-01-01T12:01:00Z"));
    });
    const ctx = setup({ feed: { events } });
    const onHealthChange = vi.fn();
    const poller = ctx.make(await tempFile(), { onHealthChange });
    await poller.pollDue(); // baseline
    ctx.advance(61_000);
    await poller.pollDue();
    const [health] = poller.health();
    expect(health).toMatchObject({
      repositoryName: "Org/Ideas",
      message: "Issue polling for Org/Ideas is failing: the connection cannot see this repository.",
    });
    expect(health!.nextRetryAt).toBeGreaterThan(health!.failingSince);
    expect(JSON.stringify(health)).not.toMatch(/404|GitHub request failed/u);
    expect(onHealthChange).toHaveBeenCalled();
    expect(ctx.warn).toHaveBeenCalledWith(
      "GitHub issue polling failed",
      expect.objectContaining({ status: 404, connectionId: "c1", profileId: "p1" }),
    );
  });

  it("warns once per automation and repository about a repository no connection can read", async () => {
    const ctx = setup({ targets: [] });
    const unreachable = [
      { workspaceId: "w1", profileId: "p1", repositoryName: "me/ideas", message: "No enabled GitHub connection" },
    ];
    const poller = ctx.make(await tempFile(), { unreachable: () => unreachable });
    await poller.pollDue();
    await poller.pollDue();
    expect(ctx.warn).toHaveBeenCalledOnce();
    expect(ctx.warn).toHaveBeenCalledWith("No enabled GitHub connection", {
      workspaceId: "w1",
      profileId: "p1",
      repository: "me/ideas",
    });
  });

  it("logs once per poll when a busy window was cut off", async () => {
    const truncated = new Set<"events" | "comments" | "issues">(["events"]);
    const ctx = setup({ feed: { truncated } });
    const poller = ctx.make(await tempFile());
    await poller.pollDue();
    expect(ctx.info).toHaveBeenCalledWith(
      "GitHub issue polling dropped part of a busy window",
      expect.objectContaining({ repository: "Org/Ideas", connectionId: "c1", lists: ["events"] }),
    );
  });
});

describe("issue polling problems", () => {
  const workspace = {
    id: "w",
    profileId: "p1",
    automation: { trigger: { type: "event", repositories: ["me/ideas"] } },
  };
  it("reports a repository that no enabled connection can read", () => {
    const plan = planGitHubIssuePolling(
      appState(
        [{ id: "w", profileId: "p1", trigger: issueTrigger(["me/ideas"]) }],
        [{ id: "c", profileId: "p1", ownerFilters: ["someone"] }],
      ),
    );
    expect(plan.targets).toEqual([]);
    expect(repositoryIssuePollingProblems(workspace, plan, [])).toEqual([
      {
        repository: "me/ideas",
        message:
          "No enabled GitHub connection in this profile can read me/ideas (check the connection's owner and repository filters).",
      },
    ]);
  });
  it("reports failing polling only when every connection that could read the repository fails", () => {
    const plan = planGitHubIssuePolling(
      appState(
        [{ id: "w", profileId: "p1", trigger: issueTrigger(["me/ideas"]) }],
        [
          { id: "a", profileId: "p1" },
          { id: "b", profileId: "p1" },
        ],
      ),
    );
    const failing = (connectionId: string) => ({
      profileId: "p1",
      connectionId,
      repositoryName: "me/ideas",
      message: "Issue polling for me/ideas is failing: x",
      failingSince: 1,
      nextRetryAt: 2000,
    });
    expect(repositoryIssuePollingProblems(workspace, plan, [failing("a")])).toEqual([]);
    const pinned = { ...workspace, automation: { trigger: { ...workspace.automation.trigger, connectionId: "a" } } };
    expect(repositoryIssuePollingProblems(pinned, plan, [failing("a")])).toEqual([
      {
        repository: "me/ideas",
        message: "Issue polling for me/ideas is failing: x",
        nextRetryAt: new Date(2000).toISOString(),
      },
    ]);
    expect(repositoryIssuePollingProblems(workspace, plan, [failing("a"), failing("b")])).toEqual([
      {
        repository: "me/ideas",
        message: "Issue polling for me/ideas is failing: x",
        nextRetryAt: new Date(2000).toISOString(),
      },
    ]);
  });
});
