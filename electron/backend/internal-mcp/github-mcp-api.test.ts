/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles are deliberately loosely typed */
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalMcpRequestSchema } from "../../shared/internal-mcp.js";
import { GitHubHttpError } from "../github-http-error.js";
import {
  createGitHubInternalMcpApi,
  type GitHubMcpApiOptions,
  type GitHubMcpConnection,
  type GitHubMcpHandlers,
} from "./github-mcp-api.js";
import type { InternalMcpGrantContext } from "./internal-mcp-broker.js";

const grant: InternalMcpGrantContext = {
  profileId: "p1",
  workspaceId: "ws-1",
  sessionId: "sess-1",
  panelId: "panel-1",
  command: "claude",
  githubEnabled: true,
};
const VIEWER = "agent:sess-1";
// A background operation acts in the grant's profile, not as the agent tab (which may be closed by then).
const PINNED_VIEWER = "agent-profile:p1";

const connection = (over: Partial<GitHubMcpConnection> = {}): GitHubMcpConnection => ({
  id: "gh-1",
  label: "Work",
  hostUrl: "https://github.com",
  currentUserLogin: "octo",
  enabled: true,
  profileId: "p1",
  ...over,
});

const issue = (over: Record<string, unknown> = {}) => ({
  provider: "github",
  connectionId: "gh-1",
  repository: "acme/widgets",
  id: "1001",
  number: 4,
  title: "Widget breaks",
  state: "open",
  url: "https://github.com/acme/widgets/issues/4",
  updatedAt: "2026-01-02T00:00:00.000Z",
  body: "It breaks",
  labels: ["bug"],
  assignees: [],
  discussion: { total: 2, state: "complete", comments: [] },
  ...over,
});

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "gh-mcp-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function harness(
  input: { connections?: GitHubMcpConnection[]; handlers?: Partial<GitHubMcpHandlers> } & Partial<
    Omit<GitHubMcpApiOptions, "connections" | "handlers">
  > = {},
) {
  const { connections: connectionList, handlers: handlerOverrides, ...over } = input;
  const handlers = new Proxy(handlerOverrides ?? {}, {
    get: (target, name: string) => (target as Record<string, unknown>)[name] ?? vi.fn(async () => ({})),
  }) as GitHubMcpHandlers;
  const records = new Map<string, any>();
  const pending: Array<Promise<unknown>> = [];
  const operations = {
    accept: vi.fn(async (input: any, runner: any) => {
      const key = JSON.stringify([input.profileId, input.originWorkspaceId, input.idempotencyKey]);
      const existing = [...records.values()].find((record) => record.key === key);
      if (existing) return { record: existing, replayed: true };
      const record: any = {
        ...input,
        key,
        operationId: `op-${records.size + 1}`,
        status: "running",
        step: input.initialStep,
        artifacts: {},
        createdAt: "t",
        updatedAt: "t",
      };
      records.set(record.operationId, record);
      pending.push(
        runner({
          record,
          update: async (patch: any) => {
            if (patch.step) record.step = patch.step;
            if (patch.workspaceId) record.workspaceId = patch.workspaceId;
          },
        }).then(
          (result: unknown) => Object.assign(record, { status: "succeeded", result }),
          (error: Error) =>
            Object.assign(record, { status: "failed", error: { code: "internal_error", message: error.message } }),
        ),
      );
      return { record, replayed: false };
    }),
    get: vi.fn((id: string, profileId: string) => {
      const record = records.get(id);
      return record && record.profileId === profileId ? record : null;
    }),
    findByKey: vi.fn((profileId: string, originWorkspaceId: string, idempotencyKey: string) => {
      const key = JSON.stringify([profileId, originWorkspaceId, idempotencyKey]);
      return [...records.values()].find((record) => record.key === key) ?? null;
    }),
    discard: vi.fn(async (id: string, profileId: string) => {
      const record = records.get(id);
      if (!record || record.profileId !== profileId || record.workspaceId) return false;
      return records.delete(id);
    }),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const finishDevelopment = vi.fn(async (input: any) => ({
    path: `/work/${input.branch}`,
    ...(input.agent ? { agentRunId: "sess-dev" } : {}),
  }));
  const options: GitHubMcpApiOptions = {
    handlers,
    connections: () => connectionList ?? [connection()],
    viewerProfile: (viewer) => (viewer === VIEWER ? "p1" : null),
    operations: operations as never,
    log,
    managedDataRoot: () => path.join(tmp, "agent-data"),
    attachmentFolderLimits: () => ({ maxFiles: 50, maxMegabytes: 5 }),
    workspaceRoots: () => [path.join(tmp, "repo")],
    callerFlags: () => ({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false }),
    finishDevelopment,
    ...over,
  };
  const api = createGitHubInternalMcpApi(options);
  const run = (operation: string, input: unknown, context: InternalMcpGrantContext = grant) =>
    api.execute(context, { operation, input }, () => undefined) as Promise<any>;
  return {
    api,
    run,
    handlers: handlers as any,
    log,
    operations,
    records,
    finishDevelopment,
    settle: () => Promise.all(pending),
  };
}

describe("GitHub MCP tool input validation", () => {
  const parse = (operation: string, input: unknown) => internalMcpRequestSchema.safeParse({ operation, input });

  it("accepts the documented shapes and rejects unknown, malformed and widening fields", () => {
    expect(parse("github_comment_issue", { repository: "acme/widgets", number: 1, body: "hi" }).success).toBe(true);
    expect(parse("github_comment_issue", { repository: "acme", number: 1, body: "hi" }).success).toBe(false);
    expect(
      parse("github_comment_issue", { repository: "acme/widgets", number: 1, body: "x".repeat(4001) }).success,
    ).toBe(false);
    expect(parse("github_comment_issue", { repository: "acme/widgets", number: 0, body: "hi" }).success).toBe(false);
    expect(
      parse("github_comment_issue", { repository: "acme/widgets", number: 1, body: "hi", profileId: "p2" }).success,
    ).toBe(false);
    expect(parse("github_list_connections", { connectionId: "x" }).success).toBe(false);
    expect(
      parse("github_rerun_workflow", { repository: "a/b", runId: 1, attempt: 1, headSha: "a".repeat(40), mode: "job" })
        .success,
    ).toBe(false);
    expect(
      parse("github_rerun_workflow", {
        repository: "a/b",
        runId: 1,
        attempt: 1,
        headSha: "a".repeat(40),
        mode: "job",
        jobId: 3,
      }).success,
    ).toBe(true);
    expect(parse("github_update_pull_request", { repository: "a/b", number: 1 }).success).toBe(false);
    expect(parse("github_start_development", { destinationRepository: "a/b", branch: "feat/x" }).success).toBe(true);
    expect(parse("github_start_development", { destinationRepository: "a/b", branch: "bad branch;rm" }).success).toBe(
      false,
    );
  });
});

describe("GitHub MCP connection and profile scoping", () => {
  it("lists only this profile's enabled connections and never a credential", async () => {
    const h = harness({
      connections: [
        { ...connection(), tokenRef: "secret-ref" } as GitHubMcpConnection,
        connection({ id: "gh-other", profileId: "p2" }),
        connection({ id: "gh-off", enabled: false }),
      ],
    });
    const result = await h.run("github_list_connections", {});
    expect(result.connections.map((item: { id: string }) => item.id)).toEqual(["gh-1"]);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("refuses another profile's connection without calling GitHub", async () => {
    const search = vi.fn(async () => ({ issues: [], partial: false, exact: false }));
    const h = harness({
      connections: [connection(), connection({ id: "gh-other", profileId: "p2" })],
      handlers: { searchGitHubIssues: search },
    });
    await expect(h.run("github_search_issues", { connectionId: "gh-other", query: "x" })).rejects.toMatchObject({
      code: "scope_denied",
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("uses the only connection when connectionId is left out and asks for one when there are several", async () => {
    const one = harness();
    one.handlers.searchGitHubIssues = vi.fn(async () => ({ issues: [issue()], partial: false, exact: false }));
    await one.run("github_search_issues", { query: "widget" });
    expect(one.handlers.searchGitHubIssues).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "gh-1" }),
      VIEWER,
    );
    const many = harness({ connections: [connection(), connection({ id: "gh-2" })] });
    await expect(many.run("github_search_issues", { query: "widget" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    const none = harness({ connections: [connection({ profileId: "p2" })] });
    await expect(none.run("github_search_issues", { query: "widget" })).rejects.toMatchObject({
      code: "github_unavailable",
    });
  });

  it("refuses a repository outside the connection's owner and repository filters", async () => {
    const h = harness({ connections: [connection({ repositoryFilters: ["acme/widgets"] })] });
    await expect(h.run("github_get_issue", { repository: "acme/other", number: 1 })).rejects.toMatchObject({
      code: "scope_denied",
    });
    const owners = harness({ connections: [connection({ ownerFilters: ["acme"] })] });
    await expect(
      owners.run("github_comment_issue", { repository: "evil/x", number: 1, body: "hi" }),
    ).rejects.toMatchObject({
      code: "scope_denied",
    });
  });

  it("acts as the agent's own viewer and refuses when its session is gone or in another profile", async () => {
    const h = harness();
    await expect(h.run("github_list_connections", {}, { ...grant, sessionId: "gone" })).rejects.toMatchObject({
      code: "scope_denied",
    });
    await expect(h.run("github_list_connections", {}, { ...grant, profileId: "p2" })).rejects.toMatchObject({
      code: "scope_denied",
    });
  });

  it("stops before doing anything when the grant is no longer live", async () => {
    const h = harness();
    await expect(
      h.api.execute(grant, { operation: "github_list_connections", input: {} }, () => {
        throw new Error("expired");
      }),
    ).rejects.toMatchObject({ code: "github_unavailable" });
  });
});

describe("GitHub MCP reads", () => {
  it("returns an issue with its comments and attachment references, without signed URLs or tokens", async () => {
    const h = harness();
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    h.handlers.searchGitHubIssues = vi.fn(async () => ({
      exact: true,
      partial: false,
      issues: [
        issue({
          body: `See ![shot](https://github.com/user-attachments/assets/${uuid}) and https://private-user-images.githubusercontent.com/1/x.png?jwt=SECRETJWT and ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
          discussion: {
            total: 1,
            state: "complete",
            comments: [
              {
                id: "c1",
                author: "octo",
                body: "me too",
                createdAt: "t",
                url: "https://github.com/acme/widgets/issues/4#c1",
              },
            ],
          },
        }),
      ],
    }));
    const result = await h.run("github_get_issue", { repository: "acme/widgets", number: 4 });
    expect(result).toMatchObject({ number: 4, state: "open", comments: { total: 1 } });
    expect(result.attachments).toEqual([
      { assetUrl: `https://github.com/user-attachments/assets/${uuid}`, image: true, alt: "shot", in: "body" },
    ]);
    const text = JSON.stringify(result);
    expect(text).not.toContain("SECRETJWT");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("returns the tail of a job log, bounded and redacted", async () => {
    const h = harness();
    h.handlers.getGitHubActionsJobLog = vi.fn(async () => ({
      text: [
        ...Array.from({ length: 500 }, (_, index) => `line ${index}`),
        "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      ].join("\n"),
      truncated: false,
      capped: false,
    }));
    const result = await h.run("github_get_job_log", {
      repository: "acme/widgets",
      runId: 9,
      attempt: 1,
      headSha: "a".repeat(40),
      jobId: 3,
      tailLines: 5,
    });
    expect(result.text.split("\n")).toHaveLength(5);
    expect(result.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(result.text).toContain("line 499");
  });

  it("lists attached projects without a projectId", async () => {
    const h = harness({
      connections: [
        connection({
          projects: [
            { projectId: "PVT_1", viewId: "V1", title: "Roadmap", url: "https://github.com/orgs/acme/projects/1" },
          ],
        }),
      ],
    });
    const result = await h.run("github_get_project_board", {});
    expect(result.projects).toEqual([expect.objectContaining({ projectId: "PVT_1", viewId: "V1", title: "Roadmap" })]);
  });
});

describe("GitHub MCP request economy", () => {
  it("reads an issue with only the detail each tool returns", async () => {
    const h = harness();
    const search = vi.fn(async (_request: Record<string, unknown>) => ({
      exact: true,
      issues: [issue()],
      partial: false,
    }));
    h.handlers.searchGitHubIssues = search;
    h.handlers.updateGitHubIssue = vi.fn(async () => ({ state: "posted", comment: { id: "c9", url: "u" } }));
    await h.run("github_get_issue", { repository: "acme/widgets", number: 4 });
    await h.run("github_comment_issue", { repository: "acme/widgets", number: 4, body: "x" });
    expect(search.mock.calls[0][0]).toMatchObject({ includeBody: true, lean: "read" });
    expect(search.mock.calls[1][0]).toMatchObject({ includeBody: true, lean: "write" });
    await h.run("github_get_issue", { repository: "acme/widgets", number: 4, commentsPage: 2 });
    expect(search.mock.calls[2][0]).toMatchObject({ discussionPage: 2 });
    expect(search.mock.calls[2][0]).not.toHaveProperty("lean");
  });

  it("reads through the shared issue cache with the default contract and returns no cache metadata", async () => {
    const h = harness();
    const search = vi.fn(async (_request: Record<string, unknown>) => ({
      exact: false,
      issues: [issue()],
      partial: false,
      cache: { source: "cache", fetchedAt: 1, stale: false },
    }));
    h.handlers.searchGitHubIssues = search;
    const found = await h.run("github_search_issues", { repository: "acme/widgets", query: "x" });
    // No cacheOnly (the tool's strict input schema has no such field): an agent never gets a stale page.
    expect(search.mock.calls[0][0]).not.toHaveProperty("cacheOnly");
    expect(search.mock.calls[0][0]).not.toHaveProperty("forceRefresh");
    expect(JSON.stringify(found)).not.toContain("fetchedAt");
  });

  it("asks the Actions catalog to skip the write-access read nothing returns", async () => {
    const h = harness();
    const catalog = vi.fn(async (_request: Record<string, unknown>) => ({ items: [], run: {}, jobs: [] }));
    h.handlers.getGitHubActionsCatalog = catalog;
    await h.run("github_list_workflows", { repository: "acme/widgets" });
    await h.run("github_list_workflow_runs", { repository: "acme/widgets" });
    await h.run("github_get_workflow_run", {
      repository: "acme/widgets",
      runId: 1,
      attempt: 1,
      headSha: "a".repeat(40),
    });
    expect(catalog.mock.calls.map(([request]) => request.skipWriteAccess)).toEqual([true, true, true]);
  });
});

describe("GitHub MCP writes", () => {
  it("comments on an issue against its current state and records the write in strideterm.log", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [issue()], partial: false }));
    h.handlers.updateGitHubIssue = vi.fn(async () => ({
      state: "posted",
      comment: { id: "c9", url: "https://github.com/acme/widgets/issues/4#c9" },
    }));
    const result = await h.run("github_comment_issue", { repository: "acme/widgets", number: 4, body: "Back-link" });
    expect(result).toMatchObject({ posted: true, commentUrl: "https://github.com/acme/widgets/issues/4#c9" });
    expect(h.handlers.updateGitHubIssue).toHaveBeenCalledWith(
      expect.objectContaining({ action: "comment", issueId: "1001", expectedCommentCount: 2, body: "Back-link" }),
      VIEWER,
    );
    expect(h.log.info).toHaveBeenCalledWith(
      "github mcp write",
      expect.objectContaining({ operation: "github_comment_issue", repository: "acme/widgets" }),
    );
    expect(JSON.stringify(h.log.info.mock.calls)).not.toContain("Back-link");
    expect(h.log.info).toHaveBeenCalledWith(
      "github mcp write",
      expect.objectContaining({ connectionId: "-", number: 4, sessionId: "sess-1" }),
    );
  });

  describe("issue statuses", () => {
    const options = [
      { id: "S1", name: "In progress", category: "started", closes: false },
      { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
      { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
    ];
    const withStatuses = (over: Record<string, unknown> = {}) =>
      issue({
        status: { name: "In progress", category: "started" },
        viewerCanSetStatus: true,
        statusOptions: options,
        ...over,
      });

    it("returns the status in results, lists the assignable ones on get, and passes a status filter on", async () => {
      const h = harness();
      h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [withStatuses()], partial: false }));
      const got = await h.run("github_get_issue", { repository: "acme/widgets", number: 4 });
      expect(got).toMatchObject({
        status: { name: "In progress", category: "started" },
        canSetStatus: true,
        availableStatuses: ["In progress", "Done"],
      });
      const found = await h.run("github_search_issues", { repository: "acme/widgets", status: "In progress" });
      expect(found.issues[0].status).toEqual({ name: "In progress", category: "started" });
      expect(h.handlers.searchGitHubIssues).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "In progress" }),
        VIEWER,
      );
      expect(
        internalMcpRequestSchema.safeParse({
          operation: "github_search_issues",
          input: { status: "x".repeat(101) },
        }).success,
      ).toBe(false);
    });

    it("changes the status by name through the status write and reports it as applied", async () => {
      const h = harness();
      h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [withStatuses()], partial: false }));
      h.handlers.setGitHubIssueStatus = vi.fn(async () => ({
        state: "confirmed",
        issue: issue({ state: "closed", status: { name: "Done", category: "completed" } }),
      }));
      const result = await h.run("github_update_issue", { repository: "acme/widgets", number: 4, status: "done" });
      expect(h.handlers.setGitHubIssueStatus).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: "1001", statusId: "S2", expectedUpdatedAt: "2026-01-02T00:00:00.000Z" }),
        VIEWER,
      );
      expect(result).toMatchObject({ applied: ["status"], state: "closed", status: { name: "Done" } });
    });

    it("decides whether the status already matches on a fresh read, not on a cached one", async () => {
      const h = harness();
      const cachedDone = withStatuses({ status: { name: "Done", category: "completed" } });
      h.handlers.searchGitHubIssues = vi.fn(async (request: Record<string, unknown>) => ({
        exact: true,
        issues: [request.forceRefresh ? withStatuses() : cachedDone],
        partial: false,
      }));
      h.handlers.setGitHubIssueStatus = vi.fn(async () => ({ state: "confirmed", issue: cachedDone }));
      await h.run("github_update_issue", { repository: "acme/widgets", number: 4, status: "done" });
      expect(h.handlers.searchGitHubIssues).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ lean: "read", forceRefresh: true }),
        VIEWER,
      );
      expect(h.handlers.setGitHubIssueStatus).toHaveBeenCalledWith(expect.objectContaining({ statusId: "S2" }), VIEWER);
    });

    it("refuses Duplicate, an unknown status, a missing permission and state together with status before writing", async () => {
      const h = harness();
      const write = vi.fn();
      h.handlers.setGitHubIssueStatus = write;
      h.handlers.updateGitHubIssue = write;
      h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [withStatuses()], partial: false }));
      for (const status of ["Duplicate", "Nope"]) {
        const error = await h
          .run("github_update_issue", { repository: "acme/widgets", number: 4, status, title: "New" })
          .catch((caught) => caught);
        expect(error.code).toBe("invalid_request");
        expect(error.message).toContain("In progress, Done");
      }
      const both = await h
        .run("github_update_issue", { repository: "acme/widgets", number: 4, status: "Done", state: "closed" })
        .catch((caught) => caught);
      expect(both.code).toBe("invalid_request");
      h.handlers.searchGitHubIssues = vi.fn(async () => ({
        exact: true,
        issues: [withStatuses({ viewerCanSetStatus: false })],
        partial: false,
      }));
      const denied = await h
        .run("github_update_issue", { repository: "acme/widgets", number: 4, status: "Done" })
        .catch((caught) => caught);
      expect(denied.message).toContain("cannot change");
      expect(write).not.toHaveBeenCalled();
    });
  });

  it("does not log a replayed start as a new write, nor an attachment upload when it is only accepted", async () => {
    const h = harness();
    h.handlers.addGitHubIssueAttachments = vi.fn(async () => ({ operationId: "up-1" }));
    await mkdir(path.join(tmp, "repo"), { recursive: true });
    await writeFile(path.join(tmp, "repo", "a.png"), "x");
    await h.run("github_add_issue_attachments", { repository: "acme/widgets", issueNumber: 4, paths: ["a.png"] });
    expect(h.log.info).not.toHaveBeenCalledWith("github mcp write", expect.anything());
  });

  it("says what was already changed when closing fails after the edit went through", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [issue()], partial: false }));
    h.handlers.updateGitHubIssue = vi
      .fn()
      .mockResolvedValueOnce({ state: "confirmed", issue: issue({ labels: ["bug", "p1"] }) })
      .mockResolvedValueOnce({ state: "conflict" });
    const error = await h
      .run("github_update_issue", { repository: "acme/widgets", number: 4, addLabels: ["p1"], state: "closed" })
      .catch((caught) => caught);
    expect(error.message).toContain("Labels was updated, but closing failed");
  });

  it("names the parts of a pull request it could not read instead of leaving them out", async () => {
    const h = harness();
    h.handlers.agentGetPullRequest = vi.fn(async () => ({
      lookup: { repository: "acme/widgets", number: 7, title: "T", state: "open", webUrl: "u" },
      snapshot: null,
      detail: null,
    }));
    const result = await h.run("github_get_pull_request", { repository: "acme/widgets", number: 7 });
    expect(result).toMatchObject({ partial: true });
    expect(result.unavailable).toEqual(expect.arrayContaining(["checks", "mergeReadiness", "files", "threads"]));
  });

  it("retries a comment once when new comments arrived meanwhile, then reports", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [issue()], partial: false }));
    h.handlers.updateGitHubIssue = vi
      .fn()
      .mockResolvedValueOnce({ state: "conflict", issue: issue() })
      .mockResolvedValueOnce({ state: "posted", comment: { id: "c1", url: "u" } });
    await expect(
      h.run("github_comment_issue", { repository: "acme/widgets", number: 4, body: "hi" }),
    ).resolves.toMatchObject({ posted: true });
    h.handlers.updateGitHubIssue = vi.fn(async () => ({ state: "conflict", issue: issue() }));
    await expect(
      h.run("github_comment_issue", { repository: "acme/widgets", number: 4, body: "hi" }),
    ).rejects.toMatchObject({
      code: "github_unavailable",
    });
  });

  it("reports an unconfirmed write as github_unconfirmed, never as success", async () => {
    const h = harness();
    h.handlers.createGitHubIssue = vi.fn(async () => ({ state: "uncertain", repositoryUrl: "u" }));
    await expect(h.run("github_create_issue", { repository: "acme/widgets", title: "T" })).rejects.toMatchObject({
      code: "github_unconfirmed",
    });
    h.handlers.createGitHubIssue = vi.fn(async () => ({ state: "rejected", message: "Issues are disabled" }));
    await expect(h.run("github_create_issue", { repository: "acme/widgets", title: "T" })).rejects.toMatchObject({
      code: "github_unavailable",
      message: "Issues are disabled",
    });
  });

  it("creates an issue and reports labels that could not be applied instead of hiding the created issue", async () => {
    const h = harness();
    h.handlers.createGitHubIssue = vi.fn(async () => ({ state: "created", issue: issue({ number: 7 }) }));
    h.handlers.searchGitHubIssues = vi.fn(async () => ({
      exact: true,
      issues: [issue({ number: 7 })],
      partial: false,
    }));
    h.handlers.updateGitHubIssue = vi.fn(async () => ({
      state: "rejected",
      issue: issue(),
      message: "Label does not exist",
    }));
    const result = await h.run("github_create_issue", { repository: "acme/widgets", title: "T", labels: ["nope"] });
    expect(result.number).toBe(7);
    expect(result.followUpFailed).toContain("Label does not exist");
  });

  it("edits against the issue it read: merged labels, then a close with the fresh revision", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [issue()], partial: false }));
    const edited = issue({ updatedAt: "2026-01-03T00:00:00.000Z", labels: ["bug", "p1"] });
    h.handlers.updateGitHubIssue = vi
      .fn()
      .mockResolvedValueOnce({ state: "confirmed", issue: edited })
      .mockResolvedValueOnce({ state: "confirmed", issue: { ...edited, state: "closed" } });
    const result = await h.run("github_update_issue", {
      repository: "acme/widgets",
      number: 4,
      addLabels: ["p1"],
      state: "closed",
      stateReason: "not_planned",
    });
    expect(result).toMatchObject({ state: "closed", applied: ["labels", "state"] });
    const calls = h.handlers.updateGitHubIssue.mock.calls;
    expect(calls[0][0]).toMatchObject({
      action: "edit",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      labels: { expected: ["bug"], value: ["bug", "p1"] },
    });
    expect(calls[1][0]).toMatchObject({
      action: "close",
      reason: "not_planned",
      expectedUpdatedAt: "2026-01-03T00:00:00.000Z",
    });
  });

  it("opens a pull request with the closes line appended to the description", async () => {
    const h = harness();
    h.handlers.agentCreatePullRequest = vi.fn(async () => ({
      pullRequestNumber: 12,
      url: "https://github.com/acme/widgets/pull/12",
      title: "T",
    }));
    const result = await h.run("github_create_pull_request", {
      repository: "acme/widgets",
      head: "fix/x",
      base: "main",
      title: "T",
      body: "Body",
      closes: "Closes acme/widgets#4",
    });
    expect(result).toEqual({
      repository: "acme/widgets",
      number: 12,
      url: "https://github.com/acme/widgets/pull/12",
      title: "T",
    });
    expect(h.handlers.agentCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Body\n\nCloses acme/widgets#4", draft: false }),
      VIEWER,
    );
  });

  it("maps 'ready' to the app's set_ready action and passes the head guard", async () => {
    const h = harness();
    h.handlers.agentPullRequestAction = vi.fn(async () => ({ webUrl: "u", outcome: { kind: "done" } }));
    await h.run("github_pull_request_action", {
      repository: "acme/widgets",
      number: 3,
      action: "ready",
      expectedHeadSha: "b".repeat(40),
    });
    expect(h.handlers.agentPullRequestAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "set_ready", expectedHeadSha: "b".repeat(40) }),
      VIEWER,
    );
  });

  it("runs a rerun through the app's preview and confirmation without asking anybody", async () => {
    const h = harness();
    h.handlers.runGitHubActionsCommand = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "preview",
        target: { action: "rerun-failed-jobs" },
        confirmation: "11111111-1111-4111-8111-111111111111",
      })
      .mockResolvedValueOnce({ kind: "accepted", runId: 5 });
    const result = await h.run("github_rerun_workflow", {
      repository: "acme/widgets",
      runId: 5,
      attempt: 1,
      headSha: "a".repeat(40),
    });
    expect(result).toMatchObject({ outcome: "accepted", runId: 5 });
    expect(h.handlers.runGitHubActionsCommand.mock.calls[1][0]).toMatchObject({
      action: "rerun-failed-jobs",
      confirmation: "11111111-1111-4111-8111-111111111111",
    });
  });
});

describe("GitHub MCP error shapes", () => {
  it("gives an agent a stable code and a safe message, never the provider's text or a token", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => {
      throw new GitHubHttpError(
        new Response(null, { status: 401 }),
        "Bad credentials ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      );
    });
    const error = await h.run("github_search_issues", { query: "x" }).catch((caught) => caught);
    expect(error).toMatchObject({ code: "github_unavailable" });
    expect(error.message).toContain("sign in");
    expect(error.message).not.toContain("ghp_");
    expect(h.log.warn).toHaveBeenCalledWith(
      "github mcp call failed",
      expect.objectContaining({ operation: "github_search_issues", code: "github_unavailable" }),
    );
    expect(JSON.stringify(h.log.warn.mock.calls)).not.toContain("ghp_");
  });

  it("tells an agent how long to wait when GitHub rate limits the account", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => {
      throw new GitHubHttpError(
        new Response(null, { status: 429, headers: { "retry-after": "30" } }),
        "rate limit exceeded",
      );
    });
    const error = await h.run("github_search_issues", { query: "x" }).catch((caught) => caught);
    expect(error).toMatchObject({ code: "github_unavailable" });
    expect(error.message).toContain("Wait for retryAfterMs");
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(error.retryAfterMs).toBeLessThanOrEqual(30_000);
  });

  it("logs a failing read once, then its recovery, and logs every failed write", async () => {
    const h = harness();
    const fail = vi.fn(async () => {
      throw new GitHubHttpError(new Response(null, { status: 404 }), "not found");
    });
    h.handlers.searchGitHubIssues = fail;
    for (let i = 0; i < 3; i += 1) await h.run("github_search_issues", { query: "x" }).catch(() => undefined);
    expect(h.log.warn).toHaveBeenCalledTimes(1);
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ issues: [], partial: false }));
    await h.run("github_search_issues", { query: "x" });
    expect(h.log.info).toHaveBeenCalledWith(
      "github mcp call recovered",
      expect.objectContaining({ operation: "github_search_issues", previousCode: "github_unavailable" }),
    );
    h.handlers.searchGitHubIssues = vi.fn(async () => ({ exact: true, issues: [issue()], partial: false }));
    h.handlers.updateGitHubIssue = vi.fn(async () => {
      throw new Error("boom");
    });
    h.log.warn.mockClear();
    for (let i = 0; i < 2; i += 1)
      await h.run("github_comment_issue", { repository: "acme/widgets", number: 4, body: "x" }).catch(() => undefined);
    expect(h.log.warn).toHaveBeenCalledTimes(2);
  });

  it("redacts a token inside a plain error message too", async () => {
    const h = harness();
    h.handlers.searchGitHubIssues = vi.fn(async () => {
      throw new Error("failed with ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    });
    const error = await h.run("github_search_issues", { query: "x" }).catch((caught) => caught);
    expect(error.message).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("GitHub MCP attachments", () => {
  async function workspaceFiles() {
    const repo = path.join(tmp, "repo");
    await mkdir(repo, { recursive: true });
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await writeFile(path.join(repo, "shot.png"), png);
    await writeFile(path.join(tmp, "outside.png"), png);
    await symlink(path.join(tmp, "outside.png"), path.join(repo, "link.png"));
    return { repo, png };
  }

  it("uploads files inside the workspace and returns the operation id at once", async () => {
    const { png } = await workspaceFiles();
    const h = harness();
    h.handlers.addGitHubIssueAttachments = vi.fn(async () => ({ operationId: "up-1" }));
    const result = await h.run("github_add_issue_attachments", {
      repository: "acme/widgets",
      issueNumber: 4,
      paths: ["shot.png"],
    });
    expect(result.operationId).toBe("up-1");
    expect(h.handlers.addGitHubIssueAttachments).toHaveBeenCalledWith(
      {
        connectionId: "gh-1",
        repository: "acme/widgets",
        issueNumber: 4,
        files: [{ name: "shot.png", data: png.toString("base64") }],
      },
      VIEWER,
    );
  });

  it("refuses paths outside the workspace, links that lead outside, and missing files", async () => {
    await workspaceFiles();
    const h = harness();
    h.handlers.addGitHubIssueAttachments = vi.fn(async () => ({ operationId: "up-1" }));
    for (const bad of [path.join(tmp, "outside.png"), "../outside.png", "link.png", "/etc/hosts", "missing.png"]) {
      await expect(
        h.run("github_add_issue_attachments", { repository: "acme/widgets", issueNumber: 4, paths: [bad] }),
        bad,
      ).rejects.toMatchObject({ code: "file_not_accessible" });
    }
    expect(h.handlers.addGitHubIssueAttachments).not.toHaveBeenCalled();
  });

  it("saves a downloaded attachment only into the managed folder of this workspace", async () => {
    const h = harness();
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    h.handlers.getGitHubIssueAttachment = vi.fn(async () => ({
      state: "ok",
      contentType: "image/png",
      size: 4,
      data: Buffer.from("png!").toString("base64"),
    }));
    const result = await h.run("github_get_attachment", {
      repository: "acme/widgets",
      issueNumber: 4,
      assetUrl: `https://github.com/user-attachments/assets/${uuid}`,
    });
    expect(result.filePath).toBe(
      path.join(await realTmp(), "agent-data", "p1", "ws-1", "github-attachments", `${uuid}.png`),
    );
    expect(await readFile(result.filePath, "utf8")).toBe("png!");
    for (const fileName of ["../escape.png", "a/b.png", ".hidden"]) {
      await expect(
        h.run("github_get_attachment", {
          repository: "acme/widgets",
          issueNumber: 4,
          assetUrl: `https://github.com/user-attachments/assets/${uuid}`,
          fileName,
        }),
        fileName,
      ).rejects.toBeTruthy();
    }
  });
});

async function realTmp() {
  const { realpath } = await import("node:fs/promises");
  return realpath(tmp);
}

describe("github_start_development", () => {
  const input = {
    issue: { repository: "acme/private-ideas", number: 4 },
    destinationRepository: "acme/public-app",
    branch: "feat/idea-4",
  };
  const target = {
    owner: "acme",
    repo: "public-app",
    remoteUrl: "https://github.com/acme/public-app.git",
    defaultBranch: "main",
    issueRef: {
      connectionId: "gh-1",
      repository: "acme/private-ideas",
      number: 4,
      issueId: "1001",
      origin: "https://github.com",
    },
  };

  function developmentHarness(flags = { githubMcpEnabled: true, jiraMcpEnabled: true, unattended: false }) {
    const h = harness({ callerFlags: () => flags });
    h.handlers.agentResolveDevelopmentTarget = vi.fn(async () => target);
    h.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => ({ workspaceId: "ws-new" }));
    return h;
  }

  it("creates a workspace in a repository other than the issue's, through an operation the agent can poll", async () => {
    const h = developmentHarness();
    const started = await h.run("github_start_development", input);
    expect(started).toMatchObject({ operationId: "op-1", replayed: false });
    // validated synchronously: nothing was cloned before the answer
    await h.settle();
    expect(h.handlers.githubQuickFixCreateWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "public-app",
        baseBranch: "main",
        newBranchName: "feat/idea-4",
        githubIssueRef: target.issueRef,
        storeGitHubIssueContext: true,
        confirmDifferentRepository: true,
        deferActivation: true,
      }),
      PINNED_VIEWER,
      undefined,
      expect.any(Function),
    );
    const view = h.api.operationGet({ profileId: "p1", workspaceId: "ws-1" }, "op-1");
    expect(view).toMatchObject({
      status: "succeeded",
      workspaceId: "ws-new",
      result: {
        workspaceId: "ws-new",
        path: "/work/feat/idea-4",
        branch: "feat/idea-4",
        baseBranch: "main",
        agentRunId: null,
        agentMode: "none",
      },
    });
    expect(h.api.operationGet({ profileId: "p2", workspaceId: "other" }, "op-1")).toBeNull();
    expect(h.api.operationGet({ profileId: "p1", workspaceId: "other" }, "op-1")).toBeNull();
  });

  it("refuses a destination or issue outside the connection's scope before starting anything", async () => {
    const h = harness({ connections: [connection({ repositoryFilters: ["acme/private-ideas"] })] });
    await expect(h.run("github_start_development", input)).rejects.toMatchObject({ code: "scope_denied" });
    expect(h.operations.accept).not.toHaveBeenCalled();
  });

  it("returns the same operation for the same request and refuses a prompt without an agent", async () => {
    const h = developmentHarness();
    const first = await h.run("github_start_development", { ...input, idempotencyKey: "same-key-1" });
    const second = await h.run("github_start_development", { ...input, idempotencyKey: "same-key-1" });
    expect(second).toMatchObject({ operationId: first.operationId, replayed: true });
    await expect(h.run("github_start_development", { ...input, prompt: "Do it" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      h.run("github_start_development", { destinationRepository: "acme/public-app", branch: "x/y", agent: "claude" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("runs the agent interactively from an interactive tab and one-shot from an automation", async () => {
    const interactive = developmentHarness();
    await interactive.run("github_start_development", { ...input, agent: "codex", prompt: "Implement it" });
    await interactive.settle();
    expect(interactive.finishDevelopment).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "codex", unattended: false, workspaceId: "ws-new" }),
    );
    expect(interactive.finishDevelopment.mock.calls[0][0].prompt).toContain("Implement it");
    expect(interactive.api.operationGet({ profileId: "p1", workspaceId: "ws-1" }, "op-1")).toMatchObject({
      result: { agentRunId: "sess-dev", agentMode: "interactive" },
    });

    const unattended = developmentHarness({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: true });
    await unattended.run("github_start_development", { ...input, agent: "gemini", prompt: "Implement it" });
    await unattended.settle();
    expect(unattended.finishDevelopment).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "gemini", unattended: true }),
    );
    expect(unattended.api.operationGet({ profileId: "p1", workspaceId: "ws-1" }, "op-1")).toMatchObject({
      result: { agentMode: "one-shot" },
    });
  });

  it("gives the new workspace at most the tools the calling workspace has, and none unless asked", async () => {
    const h = developmentHarness({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false });
    await h.run("github_start_development", {
      ...input,
      githubMcpEnabled: true,
      jiraMcpEnabled: true,
      idempotencyKey: "narrow-1",
    });
    await h.run("github_start_development", { ...input, branch: "feat/other", idempotencyKey: "narrow-2" });
    await h.settle();
    expect(h.finishDevelopment.mock.calls[0][0]).toMatchObject({ githubMcpEnabled: true, jiraMcpEnabled: false });
    expect(h.finishDevelopment.mock.calls[1][0]).toMatchObject({ githubMcpEnabled: false, jiraMcpEnabled: false });
  });

  it("tells the finisher whether the workspace was resumed, and narrows to what the caller holds now", async () => {
    const resumed = developmentHarness();
    resumed.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => ({ workspaceId: "ws-old", resumed: true }));
    await resumed.run("github_start_development", { ...input, githubMcpEnabled: true });
    await resumed.settle();
    expect(resumed.finishDevelopment.mock.calls[0][0]).toMatchObject({ resumed: true, workspaceId: "ws-old" });

    let flags = { githubMcpEnabled: true, jiraMcpEnabled: true, unattended: false };
    const narrowed = harness({ callerFlags: () => flags });
    narrowed.handlers.agentResolveDevelopmentTarget = vi.fn(async () => target);
    narrowed.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => {
      flags = { ...flags, jiraMcpEnabled: false };
      return { workspaceId: "ws-new" };
    });
    await narrowed.run("github_start_development", { ...input, githubMcpEnabled: true, jiraMcpEnabled: true });
    await narrowed.settle();
    expect(narrowed.finishDevelopment.mock.calls[0][0]).toMatchObject({
      resumed: false,
      githubMcpEnabled: true,
      jiraMcpEnabled: false,
    });
  });

  it("limits the workspace of an isolated caller, and leaves others alone", async () => {
    const isolation = { sandboxAllowedDomains: ["a.test"], sandboxHostCommands: [] };
    const flags = { githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false };
    const start = async (callerIsolation?: typeof isolation) => {
      const h = harness({
        callerFlags: () => ({ ...flags, ...(callerIsolation ? { isolation: callerIsolation } : {}) }),
      });
      const created: any = { id: "ws-new", name: "New", panels: [] };
      h.handlers.agentResolveDevelopmentTarget = vi.fn(async () => target);
      h.handlers.githubQuickFixCreateWorkspace = vi.fn(
        async (_request: unknown, _viewer: unknown, _accepted: unknown, limit: any) => {
          limit(created, false);
          return { workspaceId: "ws-new" };
        },
      );
      await h.run("github_start_development", input);
      await h.settle();
      return { created, finish: h.finishDevelopment.mock.calls[0][0] };
    };

    const isolated = await start(isolation);
    expect(isolated.created).toMatchObject({ sandboxEnabled: true, sandboxAllowedDomains: ["a.test"] });
    expect(isolated.finish.isolation).toEqual(isolation);

    const plain = await start();
    expect(plain.created).toEqual({ id: "ws-new", name: "New", panels: [] });
    expect(plain.finish).not.toHaveProperty("isolation");
  });

  it("refuses an isolated caller an existing workspace that is not isolated", async () => {
    const h = harness({
      callerFlags: () => ({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false, isolation: {} }),
    });
    h.handlers.agentResolveDevelopmentTarget = vi.fn(async () => target);
    h.handlers.githubQuickFixCreateWorkspace = vi.fn(
      async (_request: unknown, _viewer: unknown, _accepted: unknown, limit: any) => {
        limit({ id: "ws-old", name: "Old", panels: [] }, true);
        return { workspaceId: "ws-old", resumed: true };
      },
    );
    await h.run("github_start_development", { ...input, agent: "claude", prompt: "Go" });
    await h.settle();
    expect(h.finishDevelopment).not.toHaveBeenCalled();
    expect(h.records.get("op-1").error.message).toContain("is isolated");
  });

  it("stops before starting an agent when GitHub tools were turned off for the caller meanwhile", async () => {
    let flags = { githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false };
    const h = harness({ callerFlags: () => flags });
    h.handlers.agentResolveDevelopmentTarget = vi.fn(async () => target);
    h.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => {
      flags = { ...flags, githubMcpEnabled: false };
      return { workspaceId: "ws-new" };
    });
    await h.run("github_start_development", { ...input, agent: "claude", prompt: "Go" });
    await h.settle();
    expect(h.finishDevelopment).not.toHaveBeenCalled();
    expect(h.records.get("op-1")).toMatchObject({ status: "failed", workspaceId: "ws-new" });
    expect(h.records.get("op-1").error.message).toContain("turned off for the calling workspace");
  });

  it("keeps working after the agent's tab closed: the runner acts in the grant's profile", async () => {
    const h = developmentHarness();
    await h.run("github_start_development", input);
    await h.settle();
    for (const call of [
      h.handlers.agentResolveDevelopmentTarget.mock.calls[0],
      h.handlers.githubQuickFixCreateWorkspace.mock.calls[0],
    ])
      expect(call[1]).toBe(PINNED_VIEWER);
  });

  it("can be run again with the same settings after a failure that saved no workspace", async () => {
    const h = developmentHarness();
    h.handlers.githubQuickFixCreateWorkspace = vi
      .fn()
      .mockRejectedValueOnce(new Error("clone failed"))
      .mockResolvedValue({ workspaceId: "ws-new" });
    const first = await h.run("github_start_development", input);
    await h.settle();
    expect(h.records.get(first.operationId)).toMatchObject({ status: "failed" });
    const again = await h.run("github_start_development", input);
    await h.settle();
    expect(again).toMatchObject({ replayed: false });
    expect(h.operations.discard).toHaveBeenCalledWith(first.operationId, "p1");
    expect(h.handlers.githubQuickFixCreateWorkspace).toHaveBeenCalledTimes(2);
    expect(h.records.get(again.operationId)).toMatchObject({ status: "succeeded" });
    // one that saved a workspace is never repeated
    const saved = await h.run("github_start_development", { ...input, branch: "feat/other" });
    await h.settle();
    expect(await h.run("github_start_development", { ...input, branch: "feat/other" })).toMatchObject({
      operationId: saved.operationId,
      replayed: true,
    });
  });

  it("needs a prompt for an agent when the issue context is not saved or nobody can answer questions", async () => {
    const h = developmentHarness();
    await expect(
      h.run("github_start_development", { ...input, agent: "claude", storeIssueContext: false }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: "Without the saved issue context, pass a prompt for the agent.",
    });
    const unattended = developmentHarness({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: true });
    await expect(unattended.run("github_start_development", { ...input, agent: "claude" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(h.operations.accept).not.toHaveBeenCalled();
    expect(unattended.operations.accept).not.toHaveBeenCalled();
  });

  it("maps a runner failure to a stable code with its guidance", async () => {
    const h = developmentHarness();
    h.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => {
      throw new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    });
    await h.run("github_start_development", input);
    await h.settle();
    expect(h.records.get("op-1").error.message).toContain("sign in");
  });

  it("without an issue it skips the issue context and requires the prompt for an agent", async () => {
    const h = developmentHarness();
    h.handlers.agentResolveDevelopmentTarget = vi.fn(async () => ({ ...target, issueRef: undefined }));
    await h.run("github_start_development", {
      destinationRepository: "acme/public-app",
      branch: "feat/x",
      agent: "claude",
      prompt: "Go",
    });
    await h.settle();
    expect(h.handlers.githubQuickFixCreateWorkspace.mock.calls[0][0]).toMatchObject({ storeGitHubIssueContext: false });
    expect(h.handlers.githubQuickFixCreateWorkspace.mock.calls[0][0].githubIssueRef).toBeUndefined();
  });

  it("records a failed run as a failed operation with a stable error, not a crash", async () => {
    const h = developmentHarness();
    h.handlers.githubQuickFixCreateWorkspace = vi.fn(async () => {
      throw new Error("A workspace is already being created for this issue or branch.");
    });
    await h.run("github_start_development", input);
    await h.settle();
    expect(h.api.operationGet({ profileId: "p1", workspaceId: "ws-1" }, "op-1")).toMatchObject({ status: "failed" });
  });
});
