import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { GitHubManager } from "./github-manager.js";
import { buildGitHubReviewAnchor, normalizeGitHubPatchFile } from "./github-review-anchor.js";
import { createPullRequestKey } from "./github-utils.js";

/**
 * Live check of "Submit inline review" (one GitHub review carrying every selected inline draft), run with
 * `STRIDETERM_GH_LIVE=1` against the fixture repository only. The token is read in-process from `gh auth token`
 * and never printed.
 *
 * Fixture PR #1 renames src/calc.js to src/math.js (removing `sub`, adding `div`) and deletes src/legacy.js. The
 * test posts one COMMENT review with drafts on an added line, an added range, an unchanged line, a removed line, a
 * removed range and a line of the deleted file, then reads the comments back and checks GitHub placed each one
 * where strIDEterm meant it. It also checks that GitHub refuses a whole review, posting nothing, when one comment
 * is invalid or the decision is not allowed (a single account cannot approve its own PR). The comments it posted
 * are deleted afterwards; a submitted review itself cannot be deleted and stays in the PR timeline.
 */
const live = process.env.STRIDETERM_GH_LIVE === "1";
const OWNER = "jstradej";
const REPO = "strideterm-gh-fixture";
const PULL = 1;
const run = promisify(execFile);

describe.skipIf(!live)("GitHub inline review (live)", () => {
  test("one review places every inline draft, and a refused review posts nothing", async () => {
    const token = (await run("gh", ["auth", "token"])).stdout.trim();
    const temp = await mkdtemp(path.join(tmpdir(), "strideterm-gh-inline-live-"));
    const rest = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`https://api.github.com${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw GitHub REST payloads
      return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
    };
    const connection = {
      id: "live",
      label: "Fixture",
      hostUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      tokenRef: "live-ref",
      repositoryFilters: [`${OWNER}/${REPO}`],
      reviewRoot: path.join(temp, "review"),
      enabled: true,
      profileId: "p1",
    };
    const reviewState = {
      trackedPullRequests: {} as Record<string, Record<string, unknown>>,
      connections: {} as Record<string, Record<string, unknown>>,
    };
    const manager = new GitHubManager({
      credentialStore: { getSecret: (ref: string) => (ref === "live-ref" ? token : "") } as never,
      reviewStore: {
        getState: () => reviewState,
        getTrackedPullRequest: (key: string) => reviewState.trackedPullRequests[key] ?? null,
        upsertTrackedPullRequest: async (key: string, patch: Record<string, unknown>) => {
          reviewState.trackedPullRequests[key] = { ...reviewState.trackedPullRequests[key], ...patch };
        },
        upsertConnectionState: async (id: string, patch: Record<string, unknown>) => {
          reviewState.connections[id] = { ...reviewState.connections[id], ...patch };
        },
      } as never,
      auditLogStore: { logEntry: () => undefined } as never,
    });
    const route = `/repos/${OWNER}/${REPO}/pulls/${PULL}`;
    const marker = `strideterm-inline-live-${Date.now()}`;
    const posted: number[] = [];
    try {
      await manager.sync({ connections: [connection as never], workspaces: [], gitSnapshots: {} });
      expect(reviewState.connections[connection.id]?.lastError).toBeFalsy();
      const prKey = createPullRequestKey(connection.id, OWNER, REPO, PULL);
      await manager.ensurePullRequestDetail(prKey);

      const pr = (await rest("GET", route)).json;
      const user = (await rest("GET", "/user")).json;
      const files = (await rest("GET", `${route}/files`)).json.map(normalizeGitHubPatchFile);
      const revision = {
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        accountId: String(user.id),
        profileId: "p1",
        repositoryId: String(pr.base.repo.id),
        apiOrigin: "https://api.github.com",
      };
      const cases = [
        { name: "added line", path: "src/math.js", line: 10, side: "new" },
        { name: "added range", path: "src/math.js", line: 11, side: "new", startLine: 9 },
        { name: "unchanged line", path: "src/math.js", line: 5, side: "new" },
        { name: "removed line", path: "src/math.js", line: 5, side: "old" },
        { name: "removed range", path: "src/math.js", line: 7, side: "old", startLine: 5 },
        { name: "deleted file", path: "src/legacy.js", line: 1, side: "old" },
      ] as const;
      const drafts = cases.map((item) => {
        const startLine = "startLine" in item ? item.startLine : undefined;
        const anchor = buildGitHubReviewAnchor(prKey, revision, files, item.path, item.line, item.side, startLine);
        expect(anchor, item.name).not.toBeNull();
        return { body: `${marker} ${item.name}`, anchor: anchor! };
      });

      // GitHub refuses the whole review when one comment cannot be placed, and posts none of the others.
      const before = (await rest("GET", `${route}/comments?per_page=100`)).json.length;
      const invalid = await rest("POST", `${route}/reviews`, {
        commit_id: revision.headSha,
        event: "COMMENT",
        comments: [
          { path: "src/math.js", line: 10, side: "RIGHT", body: `${marker} valid` },
          { path: "src/math.js", line: 400, side: "RIGHT", body: `${marker} invalid` },
        ],
      });
      expect(invalid.status).toBe(422);
      // A decision GitHub does not allow (approving your own PR) refuses the review and its comments too.
      await expect(
        manager.submitInlinePullRequestReview({ prKey, event: "APPROVE", drafts: drafts.slice(0, 1) }),
      ).rejects.toThrow("422");
      expect((await rest("GET", `${route}/comments?per_page=100`)).json.length).toBe(before);

      const receipt = await manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        body: `${marker} review`,
        drafts,
      });
      expect(receipt).toMatchObject({ state: "COMMENTED", commitId: revision.headSha, accountId: revision.accountId });

      const comments = (await rest("GET", `${route}/reviews/${receipt.reviewId}/comments?per_page=100`)).json;
      posted.push(...comments.map((comment: { id: number }) => comment.id));
      const full = (await rest("GET", `${route}/comments?per_page=100`)).json;
      for (const item of cases) {
        const comment = full.find((entry: { body: string }) => entry.body === `${marker} ${item.name}`);
        expect(comment, item.name).toBeDefined();
        expect(comment.path, item.name).toBe(item.path);
        expect(comment.line, item.name).toBe(item.line);
        expect(comment.side, item.name).toBe(item.side === "old" ? "LEFT" : "RIGHT");
        expect(comment.start_line ?? undefined, item.name).toBe("startLine" in item ? item.startLine : undefined);
        expect(comment.pull_request_review_id, item.name).toBe(receipt.reviewId);
        expect(comment.commit_id, item.name).toBe(revision.headSha);
      }
      expect(posted).toHaveLength(cases.length);
    } finally {
      for (const id of posted) await rest("DELETE", `/repos/${OWNER}/${REPO}/pulls/comments/${id}`);
      await rm(temp, { recursive: true, force: true });
    }
  }, 120_000);
});
