import { expect, test, vi } from "vitest";
import { GitHubManager } from "./github-manager.js";

test("reads issue activity for a connection the manager's snapshot does not hold (a profile without a window)", async () => {
  const requested: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(`${new URL(String(input)).pathname} ${(init?.headers as Record<string, string>).Authorization}`);
    return Response.json([]);
  });
  const manager = new GitHubManager({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentialStore: { getSecret: () => "unused" } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviewStore: { getTrackedPullRequest: () => null } as any,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
  });
  expect(manager.getSnapshot().connections).toEqual([]);
  const feed = manager.issueActivityFeed(
    { id: "closed-profile", profileId: "other", apiBaseUrl: "https://api.github.com" },
    "token-from-state",
    "org",
    "ideas",
  );
  await expect(feed.markers()).resolves.toEqual({ eventId: 0, commentId: 0, issueNumber: 0 });
  await expect(feed.events(0)).resolves.toEqual([]);
  expect(requested).toContain("/repos/org/ideas/issues/events Bearer token-from-state");
});

test("a review sync of other profiles keeps the API sessions that issue polling uses", async () => {
  const manager = new GitHubManager({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentialStore: { getSecret: () => "unused" } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviewStore: { getTrackedPullRequest: () => null, getState: () => ({ connections: {} }) } as any,
    fetchImpl: vi.fn(async () => Response.json([])) as unknown as typeof fetch,
    execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const forget = vi.spyOn((manager as any).api, "forgetInactiveSessions");
  manager.setIssuePollConnections([{ id: "closed-profile", profileId: "other" }]);
  await manager.sync({ connections: [], workspaces: [] }).catch(() => undefined);
  expect(forget).toHaveBeenCalledWith([expect.objectContaining({ id: "closed-profile", profileId: "other" })]);
});
