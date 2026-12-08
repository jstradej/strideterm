/**
 * Live GitLab suite (plan §12.4). Opt-in and skipped everywhere else: it needs the local GitLab CE of
 * `scripts/gitlab-e2e` (or, with STRIDETERM_GITLAB_E2E_ALLOW_REMOTE=1, a gitlab.com project you own, plan §12.5).
 *
 *   set -a; . scripts/gitlab-e2e/.env.gitlab-e2e; set +a
 *   STRIDETERM_GITLAB_E2E=1 npx vitest run --config vitest.backend.config.ts electron/backend/gitlab.live.e2e.test.ts
 *
 * Contract with `scripts/gitlab-e2e/seed.mts` (everything arrives through the environment, nothing is read at import):
 *   STRIDETERM_GITLAB_E2E_URL            default http://127.0.0.1:8929
 *   STRIDETERM_GITLAB_E2E_AUTHOR_TOKEN   PAT (api, read/write_repository) of the MR author
 *   STRIDETERM_GITLAB_E2E_REVIEWER_TOKEN PAT of the reviewer (also owns the fork)
 *   STRIDETERM_GITLAB_E2E_READONLY_TOKEN optional PAT with only read_repository (the /metadata scope probe)
 *   STRIDETERM_GITLAB_E2E_MANIFEST       JSON `{ projectId, forkProjectId, projectPath, mr: { normal, draft, rename, … } }`
 *
 * Each destructive case (approve, merge, auto-merge, close, rebase, draft toggle) has its own seeded MR. Where the plan
 * (§14) lists a behaviour as unverified, the test RECORDS what the server did (`console.info("[gitlab-e2e] …")`) and
 * asserts only invariants, so a first live run produces the evidence instead of a guessed expectation.
 * The suite was written without a GitLab to run it against: it has not been executed (see CLAUDE.md).
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewStore } from "../../test/helpers/gitlab-manager-harness.js";
import { GitLabManager } from "./gitlab-manager.js";
import { createGitLabApi, isGitLabRequestError } from "./gitlab-api.js";
import { buildGitLabPosition, parseUnifiedDiff, resolveInlineAnchor, type GitLabApiDiffFile } from "./gitlab-anchor.js";
import { deriveApiBaseUrl } from "./gitlab-utils.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab JSON */
const execFileAsync = promisify(execFile);
const observe = (what: string, value: unknown) => console.info(`[gitlab-e2e] ${what}: ${JSON.stringify(value)}`);

describe.runIf(process.env.STRIDETERM_GITLAB_E2E === "1")("GitLab live suite", () => {
  // Resolved in beforeAll, never at import.
  const cfg = {} as {
    host: string;
    conn: { id: string; apiBaseUrl: string };
    author: string;
    reviewer: string;
    projectId: number;
    forkProjectId: number;
    projectPath: string;
    mr: Record<string, number>;
  };
  const gl = createGitLabApi(((input: any, init?: any) => globalThis.fetch(input, init)) as typeof fetch);
  const scratch: string[] = [];

  const need = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set (run scripts/gitlab-e2e/seed.mts and load .env.gitlab-e2e)`);
    return value;
  };

  /** The three diff refs and the parsed diff lines of one file of an MR. */
  async function diffOf(iid: number, file = "src/a.ts") {
    const [versions, diffs] = await Promise.all([
      gl.listVersions(cfg.conn, cfg.author, cfg.projectId, iid),
      gl.listDiffs(cfg.conn, cfg.author, cfg.projectId, iid),
    ]);
    const v = versions[0];
    const refs = { baseSha: v.base_commit_sha, startSha: v.start_commit_sha, headSha: v.head_commit_sha };
    const files = diffs.items as GitLabApiDiffFile[];
    const f = files.find((x) => x.new_path === file)!;
    return { refs, files, lines: parseUnifiedDiff(f.diff), file: f };
  }

  /** A position built by the production anchor code, so the live server judges what the app would send. */
  async function position(iid: number, input: Parameters<typeof resolveInlineAnchor>[0]["input"]) {
    const { refs, files, lines } = await diffOf(iid, input.newPath);
    const resolved = resolveInlineAnchor({ input, diffRefs: refs, files });
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true);
    return buildGitLabPosition((resolved as any).anchor, { diffLines: lines });
  }

  beforeAll(() => {
    cfg.host = (process.env.STRIDETERM_GITLAB_E2E_URL || "http://127.0.0.1:8929").replace(/\/+$/, "");
    cfg.conn = { id: "live", apiBaseUrl: deriveApiBaseUrl(cfg.host) };
    cfg.author = need("STRIDETERM_GITLAB_E2E_AUTHOR_TOKEN");
    cfg.reviewer = need("STRIDETERM_GITLAB_E2E_REVIEWER_TOKEN");
    const manifest = JSON.parse(need("STRIDETERM_GITLAB_E2E_MANIFEST"));
    cfg.projectId = manifest.projectId;
    cfg.forkProjectId = manifest.forkProjectId;
    cfg.projectPath = manifest.projectPath;
    cfg.mr = manifest.mr;
  });
  afterAll(async () => {
    await Promise.all(scratch.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  function manager(token: string) {
    return new GitLabManager({
      credentialStore: { getSecret: () => token } as any,
      reviewStore: createReviewStore() as any,
      reviewBridgeStore: { syncPullRequest: async () => {} } as any,
      fetchImpl: ((input: any, init?: any) => globalThis.fetch(input, init)) as typeof fetch,
    } as any) as GitLabManager & Record<string, any>;
  }
  const connectionOf = (token: string, user: { id: string; login: string }) => ({
    id: "live",
    label: "Live",
    enabled: true,
    hostUrl: cfg.host,
    tokenRef: "cred:live",
    profileId: "default",
    currentUserId: user.id,
    currentUserLogin: user.login,
    projectFilters: [] as string[],
    token,
  });

  it("verifies the connection: login, scopes and metadata", async () => {
    const m = manager(cfg.reviewer);
    const result = await m.verifyConnection({ id: "live", hostUrl: cfg.host, pat: cfg.reviewer });
    expect(result.ok).toBe(true);
    expect(result.login).toBe("e2e-reviewer");
    expect(result.server.version).toMatch(/^\d+\.\d+/);
    expect(result.token?.scopes ?? []).toContain("api");
    observe("verify", {
      version: result.server.version,
      enterprise: result.server.enterprise,
      scopes: result.token?.scopes,
      capabilities: result.capabilities,
      warnings: result.warnings,
    });
    // §14: which scope `/metadata` needs. Record it for an `api` token and for one with only read_repository.
    const meta = await gl.getMetadata(cfg.conn, cfg.reviewer);
    observe("metadata source (api token)", meta.source);
    const readOnly = process.env.STRIDETERM_GITLAB_E2E_READONLY_TOKEN;
    if (readOnly) {
      const response = await fetch(`${cfg.conn.apiBaseUrl}/metadata`, { headers: { "PRIVATE-TOKEN": readOnly } });
      observe("GET /metadata with a read_repository-only token: HTTP status", response.status);
      // Through the app's client: it must fall back to /version when /metadata refuses the scope.
      const fallback = await gl.getMetadata(cfg.conn, readOnly).catch((error: unknown) => ({ error: String(error) }));
      observe("getMetadata (read_repository-only token)", fallback);
    } else
      observe("metadata source (read_repository-only token)", "skipped: STRIDETERM_GITLAB_E2E_READONLY_TOKEN not set");
  });

  it("syncs the inbox of both users and loads the MR detail", async () => {
    const reviewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const author = await gl.getCurrentUser(cfg.conn, cfg.author);
    for (const [token, user, expectKey] of [
      [cfg.author, author, `live:${cfg.projectId}:${cfg.mr.normal}`],
      [cfg.reviewer, reviewer, `live:${cfg.projectId}:${cfg.mr.normal}`],
    ] as const) {
      const m = manager(token) as any;
      const snapshot: any = await m.sync({
        connections: [connectionOf(token, { id: String(user.id), login: user.username })],
        workspaces: [],
        activeProfileId: "default",
      });
      const keys = (snapshot.inbox.recentlyUpdated as any[]).map((item) => item.prKey);
      expect(keys, `inbox of ${user.username}`).toContain(expectKey);
      const detail = await m.ensurePullRequestDetail(expectKey, { workspaces: [] });
      expect(detail.provider).toBe("gitlab");
      expect(detail.diffRefs?.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(detail.diffFiles.length).toBeGreaterThan(0);
    }
  });

  it("posts inline comments on an added, a removed and an unchanged line and reads the position back", async () => {
    const iid = cfg.mr.normal;
    const cases = [
      {
        name: "added",
        input: { oldPath: "src/a.ts", newPath: "src/a.ts", side: "right" as const, newLine: 2 },
        back: { new_line: 2, old_line: null },
      },
      {
        name: "removed",
        input: { oldPath: "src/a.ts", newPath: "src/a.ts", side: "left" as const, oldLine: 2 },
        back: { old_line: 2, new_line: null },
      },
      {
        name: "unchanged",
        input: { oldPath: "src/a.ts", newPath: "src/a.ts", side: "right" as const, oldLine: 1, newLine: 1 },
        back: { old_line: 1, new_line: 1 },
      },
    ];
    for (const c of cases) {
      const pos = await position(iid, c.input);
      const created = await gl.createDiscussion(cfg.conn, cfg.reviewer, cfg.projectId, iid, {
        body: `live ${c.name} line`,
        position: pos,
      });
      const all = await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid);
      const found = (all.items as any[]).find((d) => d.id === created.id);
      expect(found?.notes?.[0]?.position, c.name).toMatchObject({ new_path: "src/a.ts", ...c.back });
    }
  });

  it("probes a multi-line range with line_code (the condition for enabling ranges in the UI, §14)", async () => {
    const iid = cfg.mr.normal;
    const { refs, lines } = await diffOf(iid);
    const anchor = {
      v: 2 as const,
      provider: "gitlab" as const,
      ...refs,
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      side: "right" as const,
      newLine: 3,
      lineRange: { startLine: 2, endLine: 3 },
    };
    const pos = buildGitLabPosition(anchor, { supportsRange: true, diffLines: lines });
    try {
      const created = await gl.createDiscussion(cfg.conn, cfg.reviewer, cfg.projectId, iid, {
        body: "live range",
        position: pos,
      });
      const all = await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid);
      const back = (all.items as any[]).find((d) => d.id === created.id)?.notes?.[0]?.position;
      observe("range accepted", { line_range: back?.line_range ?? null, new_line: back?.new_line });
      expect(back?.new_line).toBe(3);
    } catch (error) {
      observe("range rejected", isGitLabRequestError(error) ? { status: (error as any).status } : String(error));
      expect(isGitLabRequestError(error)).toBe(true);
    }
  });

  it("replies to a discussion and resolves / unresolves it", async () => {
    const iid = cfg.mr.normal;
    const created = await gl.createDiscussion(cfg.conn, cfg.reviewer, cfg.projectId, iid, { body: "to resolve" });
    await gl.replyToDiscussion(cfg.conn, cfg.author, cfg.projectId, iid, created.id, "a reply");
    const resolvable = (await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid)).items.find(
      (d: any) => d.id === created.id,
    );
    // §14: whether overview discussions are resolvable.
    observe("overview discussion resolvable", resolvable?.notes?.[0]?.resolvable);
    if (resolvable?.notes?.[0]?.resolvable) {
      await gl.setDiscussionResolved(cfg.conn, cfg.reviewer, cfg.projectId, iid, created.id, true);
      let now = (await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid)).items.find(
        (d: any) => d.id === created.id,
      );
      expect(now.notes.every((n: any) => n.resolved)).toBe(true);
      await gl.setDiscussionResolved(cfg.conn, cfg.reviewer, cfg.projectId, iid, created.id, false);
      now = (await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid)).items.find(
        (d: any) => d.id === created.id,
      );
      expect(now.notes.some((n: any) => n.resolved)).toBe(false);
    }
    // The inline discussion is resolvable by definition.
    const pos = await position(iid, { oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 3 });
    const inline = await gl.createDiscussion(cfg.conn, cfg.reviewer, cfg.projectId, iid, {
      body: "inline to resolve",
      position: pos,
    });
    await gl.setDiscussionResolved(cfg.conn, cfg.reviewer, cfg.projectId, iid, inline.id, true);
    const after = (await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid)).items.find(
      (d: any) => d.id === inline.id,
    );
    expect(after.notes[0].resolved).toBe(true);
  });

  it("publishes draft notes with explicit ids while a foreign pending draft note exists", async () => {
    const iid = cfg.mr.normal;
    const foreign = await gl.createDraftNote(cfg.conn, cfg.author, cfg.projectId, iid, {
      note: "foreign pending draft",
    });
    const mine = await gl.createDraftNote(cfg.conn, cfg.reviewer, cfg.projectId, iid, { note: "my draft" });
    try {
      await gl.bulkPublishDraftNotes(cfg.conn, cfg.reviewer, cfg.projectId, iid, { ids: [mine.id] });
      const mineLeft = (await gl.listDraftNotes(cfg.conn, cfg.reviewer, cfg.projectId, iid)).items.map(
        (d: any) => d.id,
      );
      expect(mineLeft).not.toContain(mine.id);
      const foreignLeft = (await gl.listDraftNotes(cfg.conn, cfg.author, cfg.projectId, iid)).items.map(
        (d: any) => d.id,
      );
      // Drafts are per user: the author's pending draft is untouched by the reviewer's publish.
      expect(foreignLeft).toContain(foreign.id);
    } finally {
      await gl.deleteDraftNote(cfg.conn, cfg.author, cfg.projectId, iid, foreign.id).catch(() => {});
    }
  });

  it("records whether bulk_publish without draft notes sets reviewer_state (CE falls back to reviewed, §14)", async () => {
    const iid = cfg.mr.actions;
    try {
      await gl.bulkPublishDraftNotes(cfg.conn, cfg.reviewer, cfg.projectId, iid, { reviewerState: "reviewed" });
    } catch (error) {
      observe(
        "bulk_publish without drafts",
        isGitLabRequestError(error) ? { status: (error as any).status } : String(error),
      );
    }
    const reviewers = await gl.listReviewers(cfg.conn, cfg.reviewer, cfg.projectId, iid);
    observe(
      "reviewer states after bulk_publish",
      reviewers.map((r: any) => ({ user: r.user?.username, state: r.state })),
    );
    expect(Array.isArray(reviewers)).toBe(true);
  });

  it("approves with the current sha, refuses a stale sha with 409, and unapproves", async () => {
    const iid = cfg.mr.approve;
    const mr = await gl.getMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, iid);
    const stale = await gl
      .approveMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, iid, { sha: "0".repeat(40) })
      .catch((e) => e);
    observe("stale-sha approve status", (stale as any)?.status);
    expect((stale as any)?.status).toBe(409);
    await gl.approveMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, iid, { sha: mr.sha });
    expect(
      (await gl.getApprovals(cfg.conn, cfg.reviewer, cfg.projectId, iid)).approved_by.map((a: any) => a.user.username),
    ).toContain("e2e-reviewer");
    await gl.unapproveMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, iid);
    expect(
      (await gl.getApprovals(cfg.conn, cfg.reviewer, cfg.projectId, iid)).approved_by.map((a: any) => a.user.username),
    ).not.toContain("e2e-reviewer");
  });

  it("toggles draft through the title and records the result (§14)", async () => {
    const iid = cfg.mr["draft-toggle"];
    const before = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
    await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { title: `Draft: ${before.title}` });
    const drafted = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
    expect(drafted.draft).toBe(true);
    await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { title: before.title });
    expect((await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid)).draft).toBe(false);
  });

  it("closes and reopens a merge request", async () => {
    const iid = cfg.mr.close;
    await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { stateEvent: "close" });
    expect((await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid)).state).toBe("closed");
    await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { stateEvent: "reopen" });
    expect((await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid)).state).toBe("opened");
  });

  it("sets auto-merge and cancels it (parameter names chosen by server version)", async () => {
    const iid = cfg.mr.automerge;
    const verified = await manager(cfg.author).verifyConnection({ id: "live", hostUrl: cfg.host, pat: cfg.author });
    const mr = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
    try {
      await gl.mergeMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, {
        sha: mr.sha,
        autoMerge: true,
        autoMergeParam: verified.capabilities.autoMergeParam,
      });
      const armed = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
      observe("auto-merge state", {
        merge_when_pipeline_succeeds: armed.merge_when_pipeline_succeeds,
        state: armed.state,
        detailed: armed.detailed_merge_status,
      });
      if (armed.merge_when_pipeline_succeeds) {
        await gl.cancelAutoMerge(cfg.conn, cfg.author, cfg.projectId, iid, verified.capabilities.cancelAutoMerge);
        expect((await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid)).merge_when_pipeline_succeeds).toBe(
          false,
        );
      }
    } catch (error) {
      // Without a runner there is no pipeline, so the project may merge at once or refuse; record, do not guess.
      observe("auto-merge refused", isGitLabRequestError(error) ? { status: (error as any).status } : String(error));
      expect(isGitLabRequestError(error)).toBe(true);
    }
  });

  it("merges with the sha guard and rebases on the server", async () => {
    const rebaseIid = cfg.mr.rebase;
    const rebase = await gl.rebaseMergeRequest(cfg.conn, cfg.author, cfg.projectId, rebaseIid).catch((e) => e);
    observe("rebase", isGitLabRequestError(rebase) ? { status: (rebase as any).status } : rebase);
    const iid = cfg.mr.merge;
    const mr = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
    const stale = await gl
      .mergeMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { sha: "0".repeat(40) })
      .catch((e) => e);
    observe("stale-sha merge status", (stale as any)?.status);
    expect(isGitLabRequestError(stale)).toBe(true);
    const merged = await gl.mergeMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { sha: mr.sha });
    expect(["merged", "opened"]).toContain(merged.state);
  });

  it("reads pipelines, jobs, a job log (size, ANSI), then retries and cancels (needs a runner)", async () => {
    const iid = cfg.mr.normal;
    const pipelines = await gl.listMergeRequestPipelines(cfg.conn, cfg.author, cfg.projectId, iid);
    observe(
      "pipelines",
      pipelines.items.map((p: any) => ({ id: p.id, status: p.status, source: p.source })),
    );
    if (!pipelines.items.length) return; // the project may have no pipeline without `workflow` rules matching: nothing to assert
    const pipeline = pipelines.items[0];
    const jobs = await gl.listPipelineJobs(cfg.conn, cfg.author, pipeline.project_id ?? cfg.projectId, pipeline.id);
    expect(jobs.items.length).toBeGreaterThan(0);
    const finished = (jobs.items as any[]).find((j) => ["success", "failed"].includes(j.status));
    if (!finished) {
      observe(
        "no finished job (no runner registered?)",
        jobs.items.map((j: any) => j.status),
      );
      return;
    }
    const trace = await gl.readJobTrace(cfg.conn, cfg.author, cfg.projectId, finished.id, { maxBytes: 4096 });
    expect(trace.text).not.toMatch(/\u001b\[/); // ANSI stripped
    observe("trace", { bytes: trace.text.length, truncated: trace.truncated, total: trace.totalBytes });
    await gl.retryJob(cfg.conn, cfg.author, cfg.projectId, finished.id);
    const running = (await gl.listPipelineJobs(cfg.conn, cfg.author, cfg.projectId, pipeline.id)).items.find((j: any) =>
      ["pending", "running", "created"].includes(j.status),
    );
    if (running)
      await gl.cancelJob(cfg.conn, cfg.author, cfg.projectId, running.id).catch((e) => observe("cancel", String(e)));
  });

  it("creates an MR from the fork and fetches refs/merge-requests/<iid>/head over HTTPS with the PAT", async () => {
    // A fresh branch in the fork (the seeded one already has its MR), then the MR across projects.
    await gl.requestJson(cfg.conn, cfg.reviewer, `/projects/${cfg.forkProjectId}/repository/branches`, {
      method: "POST",
      query: { branch: `fork-live-${Date.now()}`, ref: "fork-change" },
    });
    const forkBranches = await gl.listBranches(cfg.conn, cfg.reviewer, cfg.forkProjectId, { search: "fork-live-" });
    const created = await gl.createMergeRequest(cfg.conn, cfg.reviewer, cfg.forkProjectId, {
      sourceBranch: (forkBranches.items.at(-1) as any).name,
      targetBranch: "main",
      title: "Second MR from the fork",
      targetProjectId: cfg.projectId,
    });
    expect(created.target_project_id).toBe(cfg.projectId);
    expect(created.source_project_id).toBe(cfg.forkProjectId);
    const iid = cfg.mr.fork;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gitlab-e2e-"));
    scratch.push(dir);
    const auth = Buffer.from(`oauth2:${cfg.author}`).toString("base64");
    // The token travels in the environment (GIT_CONFIG_*), never in argv or the clone URL.
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
    };
    const url = `${cfg.host}/${cfg.projectPath}.git`;
    await execFileAsync("git", ["clone", "--quiet", "--no-checkout", url, dir], { env });
    await execFileAsync("git", ["fetch", "--quiet", "origin", `refs/merge-requests/${iid}/head`], { env, cwd: dir });
    const { stdout } = await execFileAsync("git", ["rev-parse", "FETCH_HEAD"], { cwd: dir });
    const mr = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid);
    expect(stdout.trim()).toBe(mr.sha);
  }, 180_000);

  it("checks out an MR with real git using the oauth2 login (review checkout)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gitlab-e2e-"));
    scratch.push(dir);
    const auth = Buffer.from(`oauth2:${cfg.reviewer}`).toString("base64");
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
    };
    const mr = await gl.getMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, cfg.mr.normal);
    await execFileAsync(
      "git",
      ["clone", "--quiet", "--branch", mr.source_branch, `${cfg.host}/${cfg.projectPath}.git`, dir],
      { env },
    );
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir });
    expect(stdout.trim()).toBe(mr.sha);
  }, 180_000);

  it("records the behaviour of simple=true on /projects and the head_pipeline of the MR (§14)", async () => {
    const response = await gl.requestJson(cfg.conn, cfg.reviewer, "/projects", {
      query: { membership: true, simple: true },
    });
    observe("simple=true project keys", Object.keys((response.data as any[])[0] ?? {}));
    const mr = await gl.getMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, cfg.mr.normal);
    observe("head_pipeline", { id: mr.head_pipeline?.id ?? null, sha: mr.head_pipeline?.sha ?? null, mrSha: mr.sha });
    expect(Array.isArray(response.data)).toBe(true);
  });
});
