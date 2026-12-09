import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import type { AutomationEvent } from "../../shared/automation-events.js";
import { createGitHubApi } from "../github-api.js";
import { createGitHubIssueFeed } from "./github-issue-activity.js";
import { GitHubIssueCursorStore, GitHubIssuePoller } from "./github-issue-poller.js";

/**
 * Live check against the fixture repository, run with `STRIDETERM_GH_LIVE=1`. It baselines the repository with the
 * real issue poller, then creates an issue, labels it, assigns it to the token's own user, comments and closes it,
 * and asserts the events the poller delivers, in order. The issue stays closed. The token is read in-process from
 * `gh auth token` and never printed.
 */
const live = process.env.STRIDETERM_GH_LIVE === "1";
const OWNER = "jstradej";
const REPO = "strideterm-gh-fixture";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!live)("GitHub issue automation polling (live)", () => {
  test("new, labeled, assigned, comment and closed arrive in order after a silent baseline", async () => {
    const token = (await promisify(execFile)("gh", ["auth", "token"])).stdout.trim();
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`https://api.github.com${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${method} ${route}`);
      return (await response.json()) as Record<string, unknown>;
    };
    const login = String((await call("GET", "/user")).login);
    const api = createGitHubApi(fetch);
    const connection = { id: "live", profileId: "default", apiBaseUrl: "https://api.github.com" };
    const dir = await mkdtemp(path.join(os.tmpdir(), "issue-poller-live-"));
    const published: AutomationEvent[] = [];
    const poller = new GitHubIssuePoller({
      targets: () => [{ profileId: "default", connectionId: "live", repositoryName: `${OWNER}/${REPO}` }],
      // A millisecond interval makes every pollDue() call poll again.
      resolve: () => ({
        feed: createGitHubIssueFeed(api, connection, token, OWNER, REPO),
        host: "github.com",
        intervalMs: 1,
      }),
      cursors: new GitHubIssueCursorStore(path.join(dir, "cursors.json"), (message) => console.warn(message)),
      publish: (event) => published.push(event),
      warn: (message, meta) => console.warn(message, meta),
    });
    let number = 0;
    try {
      await poller.pollDue();
      expect(published).toEqual([]);

      await sleep(1_500);
      const created = await call("POST", `/repos/${OWNER}/${REPO}/issues`, {
        title: "strIDEterm automation live test (safe to ignore)",
        body: "Created by a live test. SECRET-BODY-MARKER",
      });
      number = created.number as number;
      console.info(`live test issue: ${OWNER}/${REPO}#${number}`);
      await sleep(1_500);
      await call("POST", `/repos/${OWNER}/${REPO}/issues/${number}/labels`, { labels: ["fixture"] });
      await sleep(1_500);
      await call("POST", `/repos/${OWNER}/${REPO}/issues/${number}/assignees`, { assignees: [login] });
      await sleep(1_500);
      await call("POST", `/repos/${OWNER}/${REPO}/issues/${number}/comments`, { body: "A live-test comment." });
      await sleep(1_500);
      await call("PATCH", `/repos/${OWNER}/${REPO}/issues/${number}`, { state: "closed" });

      const mine = () => published.filter((event) => event.issue?.number === number);
      for (let attempt = 0; attempt < 8 && !mine().some((event) => event.kind === "issue-closed"); attempt++) {
        await sleep(4_000);
        await poller.pollDue();
      }
      console.info(
        `live test events: ${mine()
          .map((event) => event.kind)
          .join(", ")}`,
      );
      expect(mine().map((event) => event.kind)).toEqual([
        "issue-new",
        "issue-labeled",
        "issue-assigned",
        "issue-new-comment",
        "issue-closed",
      ]);
      expect(mine()[1]!.issue).toMatchObject({ label: "fixture", actor: login });
      expect(mine()[2]!.issue).toMatchObject({ assignee: login });
      expect(mine()[4]!.issue).toMatchObject({ state: "closed", repositoryName: `${OWNER}/${REPO}` });
      expect(JSON.stringify(published)).not.toContain("SECRET-BODY-MARKER");
      // Nothing else from this run, and no replay on another poll.
      const count = published.length;
      await poller.pollDue();
      expect(published).toHaveLength(count);
    } finally {
      if (number) await call("PATCH", `/repos/${OWNER}/${REPO}/issues/${number}`, { state: "closed" }).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
