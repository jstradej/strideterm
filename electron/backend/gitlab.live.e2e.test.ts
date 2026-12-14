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
 * The seeded CE instance can run the suite with a project runner to exercise job traces and actions.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewStore } from "../../test/helpers/gitlab-manager-harness.js";
import { GitLabManager } from "./gitlab-manager.js";
import { createGitLabAuditLogStore } from "./gitlab-audit-log-store.js";
import { computeFileDiff, setAllowedRootsResolver } from "./file-manager.js";
import { createReviewBridgeStore } from "./review-bridge-store.js";
import { createGitLabApi, isGitLabRequestError } from "./gitlab-api.js";
import { buildGitLabPosition, parseUnifiedDiff, resolveInlineAnchor, type GitLabApiDiffFile } from "./gitlab-anchor.js";
import { deriveApiBaseUrl } from "./gitlab-utils.js";
import { createGitLabInternalMcpApi } from "./internal-mcp/gitlab-mcp-api.js";
import { AutomationEventBus } from "./automations/automation-event-bus.js";
import { gitLabIssuePollScope, pollGitLabIssueActivity } from "./automations/gitlab-issue-polling.js";
import { AUTOMATION_EVENT_KINDS, isRepositoryIssueEventKind } from "../shared/automation-events.js";
import { createGitLabHandlers } from "./runtime-gitlab-handlers.js";
import { createInternalMcpBroker } from "./internal-mcp/internal-mcp-broker.js";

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

  function manager(
    token: string,
    auditLogStore?: ReturnType<typeof createGitLabAuditLogStore>,
    bridgeStore?: Awaited<ReturnType<typeof createReviewBridgeStore>>,
    onReviewActivity?: NonNullable<ConstructorParameters<typeof GitLabManager>[0]>["onReviewActivity"],
  ) {
    return new GitLabManager({
      credentialStore: { getSecret: () => token } as any,
      reviewStore: createReviewStore() as any,
      reviewBridgeStore: bridgeStore ?? ({ syncPullRequest: async () => {} } as any),
      auditLogStore,
      onReviewActivity,
      fetchImpl: ((input: any, init?: any) => globalThis.fetch(input, init)) as typeof fetch,
    } as any) as GitLabManager & Record<string, any>;
  }
  const connectionOf = (user: { id: string; login: string }) => ({
    id: "live",
    label: "Live",
    enabled: true,
    hostUrl: cfg.host,
    tokenRef: "cred:live",
    profileId: "default",
    currentUserId: user.id,
    currentUserLogin: user.login,
    projectFilters: [] as string[],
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
        connections: [connectionOf({ id: String(user.id), login: user.username })],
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

  it("searches by MR title and previews a pinned hosted patch without creating a workspace", async () => {
    const viewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = {
      ...connectionOf({ id: String(viewer.id), login: viewer.username }),
      projectFilters: [cfg.projectPath],
    };
    const m = manager(cfg.reviewer);
    m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
    const handlers = createGitLabHandlers({
      gitlab: m,
      credentialStore: { getSecret: () => cfg.reviewer },
      getState: () => ({ workspaces: [] }),
      getGitLabSettings: () => ({ connections: [connection] }),
      getGitLabConnections: () => [connection],
      getViewerProfileId: () => "default",
    } as unknown as Parameters<typeof createGitLabHandlers>[0]);
    const search = {
      connectionId: connection.id,
      query: "Rename, delete",
      state: "opened",
      draft: false,
      author: "e2e-author",
      head: "feature/rename",
      base: "main",
    };
    const found = await handlers.searchGitLabMergeRequests(search);
    const row = found.items.find((item: { iid: number }) => item.iid === cfg.mr.rename);
    expect(row).toMatchObject({
      projectId: cfg.projectId,
      projectPath: cfg.projectPath,
      title: "Rename, delete, binary and CRLF",
    });
    await expect(handlers.searchGitLabMergeRequests({ ...search, head: "feature/normal" })).resolves.toMatchObject({
      items: [],
    });
    const input = {
      connectionId: connection.id,
      reference: row.webUrl,
      expectedProjectId: cfg.projectId,
      expectedIid: row.iid,
      expectedHeadSha: row.headSha,
    };
    const preview = await handlers.lookupGitLabMergeRequest(input);
    expect(preview).toMatchObject({ prKey: row.prKey, title: row.title, headSha: row.headSha });
    expect(preview.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "new/name.ts", status: "added", patch: expect.stringContaining("+y") }),
        expect.objectContaining({ path: "old/name.ts", status: "removed", patch: expect.stringContaining("-x") }),
        expect.objectContaining({ path: "logo.png", binary: true }),
      ]),
    );
    await expect(handlers.lookupGitLabMergeRequest({ ...input, expectedHeadSha: "0".repeat(40) })).rejects.toThrow(
      /revision changed/,
    );
  });

  it("finds a GitLab issue by text and Work Items URL without a selected project", async () => {
    const viewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = {
      ...connectionOf({ id: String(viewer.id), login: viewer.username }),
      projectFilters: [cfg.projectPath],
    };
    const m = manager(cfg.reviewer);
    m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
    const title = `Workspace header lookup ${Date.now()}`;
    const issue = await gl.createProjectIssue(cfg.conn, cfg.reviewer, cfg.projectId, { title });
    const found = await m.searchGitLabIssues(
      { connectionId: connection.id, search: title, state: "all" },
      { callerProfileId: "default" },
    );
    expect(found.issues).toEqual([expect.objectContaining({ title, projectId: cfg.projectId, iid: issue.iid })]);
    const exact = await m.searchGitLabIssues(
      { connectionId: connection.id, ref: issue.web_url },
      { callerProfileId: "default" },
    );
    expect(exact.issues).toEqual([
      expect.objectContaining({ projectId: cfg.projectId, iid: issue.iid, webUrl: issue.web_url }),
    ]);
  });

  it("uploads a Markdown attachment to the exact project and returns a canonical link without posting a note", async () => {
    const viewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = {
      ...connectionOf({ id: String(viewer.id), login: viewer.username }),
      projectFilters: [cfg.projectPath],
    };
    const m = manager(cfg.reviewer);
    m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
    const title = `Attachment upload verification ${Date.now()}`;
    const issue = await gl.createProjectIssue(cfg.conn, cfg.reviewer, cfg.projectId, { title });
    const current = await gl.getProjectIssue(cfg.conn, cfg.reviewer, cfg.projectId, issue.iid);
    const notesBefore = await gl.listIssueNotes(cfg.conn, cfg.reviewer, cfg.projectId, issue.iid);
    const uploaded = await m.uploadGitLabIssueAttachment(
      {
        connectionId: connection.id,
        projectId: cfg.projectId,
        iid: issue.iid,
        expectedUpdatedAt: current.updated_at,
        fileName: "screen #1 (verified).txt",
        mediaType: "text/plain",
        dataBase64: Buffer.from("GitLab attachment verification").toString("base64"),
      },
      { callerProfileId: "default" },
    );
    const host = new URL(cfg.host);
    const uploadedUrl = new URL(uploaded.url);
    const hostPrefix = host.pathname.replace(/\/+$/u, "");
    expect(uploadedUrl.origin).toBe(host.origin);
    expect(uploadedUrl.pathname.startsWith(`${hostPrefix}/-/project/${cfg.projectId}/uploads/`)).toBe(true);
    expect(uploadedUrl.pathname).toMatch(/\/screen__1__verified_\.txt$/u);
    expect(uploaded.markdown).toContain(uploaded.url);
    const uploadRoute = uploadedUrl.pathname.slice(`${hostPrefix}/-/project/${cfg.projectId}`.length);
    const downloaded = await fetch(`${cfg.conn.apiBaseUrl}/projects/${cfg.projectId}${uploadRoute}`, {
      headers: { "PRIVATE-TOKEN": cfg.reviewer },
      redirect: "error",
    });
    expect(downloaded.ok).toBe(true);
    expect(await downloaded.text()).toBe("GitLab attachment verification");
    const notesAfter = await gl.listIssueNotes(cfg.conn, cfg.reviewer, cfg.projectId, issue.iid);
    expect(notesAfter.items.map((note) => note.id)).toEqual(notesBefore.items.map((note) => note.id));
  });

  it("delivers real GitLab issue events once, including comments that leave the issue timestamp unchanged", async () => {
    const viewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = {
      ...connectionOf({ id: String(viewer.id), login: viewer.username }),
      projectFilters: [cfg.projectPath],
    };
    const target = {
      connectionId: connection.id,
      profileId: "default",
      repositoryName: cfg.projectPath,
      scope: gitLabIssuePollScope(connection),
      kinds: AUTOMATION_EVENT_KINDS.filter(isRepositoryIssueEventKind),
    };
    const first = await pollGitLabIssueActivity(gl, connection, cfg.reviewer, target, undefined, new Date());
    expect(first.events).toEqual([]);
    const issue = await gl.createProjectIssue(cfg.conn, cfg.author, cfg.projectId, {
      title: "Issue automation fixture",
      description: "Fixture issue body",
      confidential: false,
    });
    await gl.createIssueNote(cfg.conn, cfg.author, cfg.projectId, issue.iid, { body: "Fixture comment body" });
    await gl.updateProjectIssue(cfg.conn, cfg.author, cfg.projectId, issue.iid, {
      labels: ["verified"],
      assigneeIds: [viewer.id],
      stateEvent: "close",
    });
    await gl.updateProjectIssue(cfg.conn, cfg.author, cfg.projectId, issue.iid, { stateEvent: "reopen" });

    const read = () => pollGitLabIssueActivity(gl, connection, cfg.reviewer, target, first.cursor, new Date());
    const relevant = (result: Awaited<ReturnType<typeof read>>) =>
      result.events.filter((event) => event.issue?.number === issue.iid);
    await expect
      .poll(async () => relevant(await read()).map(({ kind }) => kind), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(target.kinds));
    const observed = await read();
    const issueEvents = relevant(observed);
    expect(issueEvents).toHaveLength(6);
    expect(issueEvents.every((item) => item.issue?.webUrl === issue.web_url)).toBe(true);
    expect(issueEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "issue-labeled", issue: expect.objectContaining({ label: "verified" }) }),
        expect.objectContaining({
          kind: "issue-assigned",
          issue: expect.objectContaining({ assignee: viewer.username }),
        }),
      ]),
    );
    expect(JSON.stringify(issueEvents)).not.toContain("Fixture comment body");
    expect(JSON.stringify(issueEvents)).not.toContain("Fixture issue body");
    expect(
      relevant(await pollGitLabIssueActivity(gl, connection, cfg.reviewer, target, observed.cursor, new Date())),
    ).toEqual([]);
    const updatedAt = (await gl.getProjectIssue(cfg.conn, cfg.reviewer, cfg.projectId, issue.iid)).updated_at;
    await gl.createIssueNote(cfg.conn, cfg.author, cfg.projectId, issue.iid, { body: "A second fixture comment" });
    expect((await gl.getProjectIssue(cfg.conn, cfg.reviewer, cfg.projectId, issue.iid)).updated_at).toBe(updatedAt);
    await expect
      .poll(async () =>
        relevant(await pollGitLabIssueActivity(gl, connection, cfg.reviewer, target, observed.cursor, new Date())).map(
          ({ kind }) => kind,
        ),
      )
      .toEqual(["issue-new-comment"]);
  }, 30_000);

  it("follows a real merge request without an inbox role and reports its closure once", async () => {
    const viewer = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = connectionOf({ id: String(viewer.id), login: viewer.username });
    const iid = cfg.mr.rename;
    const prKey = `live:${cfg.projectId}:${iid}`;
    const closureEvents: string[] = [];
    const automationEvents: Array<{ kind: string; role?: string; profileId: string; source: string }> = [];
    const automation = new AutomationEventBus();
    automation.subscribe((event) => {
      if (event.pr?.prKey === prKey && (event.kind === "pr-closed" || event.kind === "pr-merged")) {
        automationEvents.push({
          kind: event.kind,
          role: event.pr.role,
          profileId: event.profileId,
          source: event.source,
        });
      }
    });
    const m = manager(cfg.reviewer, undefined, undefined, (events, detectedAt) => {
      for (const event of events) {
        if (event.prKey === prKey && (event.kind === "pr-closed" || event.kind === "pr-merged")) {
          closureEvents.push(event.kind);
        }
      }
      automation.publishReviewActivity(events, detectedAt);
    });
    const sync = () => m.sync({ connections: [connection], workspaces: [], activeProfileId: "default" });
    const reference = `${cfg.projectPath}!${iid}`;
    await sync();
    expect(await m.resolveMergeRequestByReference({ profileId: "default" }, reference)).toMatchObject({
      prKey,
      followed: false,
    });
    expect(await m.setMergeRequestFollow(prKey, true, { callerProfileId: "default" })).toEqual({ followed: true });
    await sync();
    expect(await m.resolveMergeRequestByReference({ profileId: "default" }, reference)).toMatchObject({
      prKey,
      followed: true,
    });
    expect(closureEvents).toEqual([]);

    await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { stateEvent: "close" });
    try {
      await sync();
      await sync();
      expect(closureEvents).toEqual(["pr-closed"]);
      expect(automationEvents).toEqual([
        { kind: "pr-closed", role: "observer", profileId: "default", source: "gitlab" },
      ]);
      expect(await m.setMergeRequestFollow(prKey, false, { callerProfileId: "default" })).toEqual({ followed: false });
    } finally {
      await gl.updateMergeRequest(cfg.conn, cfg.author, cfg.projectId, iid, { stateEvent: "reopen" });
    }
  });

  it("verifies a real fast-forward since review and preserves the unchanged file fingerprint", async () => {
    const branch = `review-checkpoint-${Date.now()}`;
    const commitPath = `/projects/${cfg.projectId}/repository/commits`;
    const { data: reviewedCommit } = await gl.requestJson(cfg.conn, cfg.author, commitPath, {
      method: "POST",
      body: {
        branch,
        start_branch: "main",
        commit_message: "Set up a review checkpoint",
        actions: [{ action: "update", file_path: "src/a.ts", content: "line1\ncheckpoint\nline3\n" }],
      },
    });
    const mr = await gl.createMergeRequest(cfg.conn, cfg.author, cfg.projectId, {
      sourceBranch: branch,
      targetBranch: "main",
      title: "Review checkpoint fixture",
    });
    const iid = mr.iid;
    const latestVersionHead = async () =>
      (await gl.listVersions(cfg.conn, cfg.reviewer, cfg.projectId, iid))[0]?.head_commit_sha;
    await expect.poll(latestVersionHead, { timeout: 15_000 }).toBe((reviewedCommit as { id: string }).id);
    const user = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const m = manager(cfg.reviewer);
    const connection = connectionOf({ id: String(user.id), login: user.username });
    m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
    const prKey = `live:${cfg.projectId}:${iid}`;
    const saved = await m.ensurePullRequestDetail(prKey, { force: true, workspaces: [] });
    const path = `checkpoint-${Date.now()}.txt`;
    const { data: commit } = await gl.requestJson(cfg.conn, cfg.author, commitPath, {
      method: "POST",
      body: {
        branch,
        commit_message: "Add one file after a review checkpoint",
        actions: [{ action: "create", file_path: path, content: "Checkpoint fixture\n" }],
      },
    });
    const headSha = (commit as { id: string }).id;
    await expect.poll(latestVersionHead, { timeout: 15_000 }).toBe(headSha);
    const current = await m.ensurePullRequestDetail(prKey, { force: true, workspaces: [] });
    expect(
      await m.getReviewHistory({
        prKey,
        profileId: "default",
        connectionId: "live",
        projectId: cfg.projectId,
        headSha,
        baseSha: current.diffRefs.startSha,
        previousHeadSha: saved.diffRefs.headSha,
        previousBaseSha: saved.diffRefs.startSha,
        previousMergeBaseSha: saved.diffRefs.baseSha,
      }),
    ).toEqual({ state: "verified", mergeBaseSha: saved.diffRefs.baseSha });
    const fingerprint = saved.changedFiles.find(
      (file: { path: string }) => file.path === "src/a.ts",
    ).reviewFileFingerprint;
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(current.changedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/a.ts", reviewFileFingerprint: fingerprint }),
        expect.objectContaining({ path, reviewFileFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }),
      ]),
    );
  }, 30_000);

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

  it("publishes native multi-line comments through both review draft workflows", async () => {
    const iid = cfg.mr.normal;
    const prKey = `live:${cfg.projectId}:${iid}`;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gitlab-e2e-"));
    scratch.push(dir);
    const bridge = await createReviewBridgeStore(dir);
    try {
      const m = manager(cfg.reviewer, undefined, bridge);
      const user = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
      const verified = await m.verifyConnection({ id: "live", hostUrl: cfg.host, pat: cfg.reviewer });
      m.setSnapshot({
        ...m.snapshot,
        connections: [
          { ...connectionOf({ id: String(user.id), login: user.username }), server: verified.server },
        ] as any,
      });
      await m.ensurePullRequestDetail(prKey);
      const resolved = await m.resolveInlineAnchor(prKey, {
        oldPath: "src/a.ts",
        newPath: "src/a.ts",
        side: "right",
        newLine: 3,
        lineRange: { startLine: 2, endLine: 3 },
      });
      expect(resolved).toMatchObject({ ok: true, anchor: { lineRange: { startLine: 2, endLine: 3 } } });
      if (!resolved.ok) throw new Error(resolved.message);
      for (const action of ["queued", "submit"] as const) {
        const body = `Live range via ${action} ${Date.now()}`;
        await bridge.createDraftComment({
          prKey,
          body,
          filePath: "src/a.ts",
          lineSide: "new",
          lineNumber: 3,
          anchor: resolved.anchor,
          autoQueue: true,
        });
        const result = await m.publishReviewDrafts(
          action === "queued"
            ? { prKey, action }
            : { prKey, action, decision: "none", expectedSha: resolved.anchor.headSha },
        );
        expect(result.failed).toEqual([]);
        expect(result.published).toHaveLength(1);
        const all = await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid);
        const note = all.items.flatMap((discussion) => discussion.notes || []).find((note) => note.body === body);
        expect(note?.position?.line_range).toMatchObject({ start: { new_line: 2 }, end: { new_line: 3 } });
      }
    } finally {
      await bridge.close();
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

  it("lists the jobs and statuses of the MR pipeline", async () => {
    const iid = cfg.mr.normal;
    const pipelines = await gl.listMergeRequestPipelines(cfg.conn, cfg.author, cfg.projectId, iid);
    observe(
      "pipelines",
      pipelines.items.map((p: any) => ({ id: p.id, status: p.status, source: p.source })),
    );
    expect(pipelines.items.length).toBeGreaterThan(0);
    const pipeline = pipelines.items[0];
    const jobs = await gl.listPipelineJobs(cfg.conn, cfg.author, pipeline.project_id ?? cfg.projectId, pipeline.id);
    expect(jobs.items.length).toBeGreaterThan(0);
  });

  it("reads a real pipeline and its jobs from the project catalogue using only its project and pipeline id", async () => {
    const user = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const m = manager(cfg.reviewer);
    m.setSnapshot({
      ...m.snapshot,
      connections: [
        { ...connectionOf({ id: String(user.id), login: user.username }), projectFilters: [cfg.projectPath] },
      ],
    });
    const project = { connectionId: "live", projectId: cfg.projectId };
    const options = { callerProfileId: "default" };
    const runs = await m.listProjectPipelines({ ...project, ref: "feature/normal" }, options);
    const pipelines = await gl.listMergeRequestPipelines(cfg.conn, cfg.reviewer, cfg.projectId, cfg.mr.normal);
    const run = runs.items.find((item) => item.id === pipelines.items[0]?.id);
    expect(run).toMatchObject({ project_id: cfg.projectId });
    if (!run) throw new Error("The pipeline was missing from the project catalogue.");
    const detail = await m.getProjectPipeline({ ...project, pipelineId: run.id }, options);
    expect(detail.pipeline).toMatchObject({ id: run.id, sha: run.sha });
    expect(detail.jobs.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ansi-log" })]));
  });

  it.runIf(process.env.STRIDETERM_GITLAB_E2E_RUNNER === "1")(
    "reads a finished job trace, retries the failed job and cancels another job through the GitLab manager",
    async () => {
      const iid = cfg.mr.normal;
      const prKey = `live:${cfg.projectId}:${iid}`;
      const projectId = cfg.projectId;
      const { head_pipeline: pipeline } = await gl.getMergeRequest(cfg.conn, cfg.author, projectId, iid);
      const jobs = () => gl.listPipelineJobs(cfg.conn, cfg.author, projectId, pipeline.id, { includeRetried: false });
      await expect
        .poll(async () => (await jobs()).items.find((job) => job.name === "ansi-log")?.status, { timeout: 60_000 })
        .toBe("success");
      const currentJobs = (await jobs()).items;
      const user = await gl.getCurrentUser(cfg.conn, cfg.author);
      const m = manager(cfg.author);
      m.setSnapshot({
        ...m.snapshot,
        connections: [connectionOf({ id: String(user.id), login: user.username })] as any,
      });
      const ansiJob = currentJobs.find((job) => job.name === "ansi-log");
      const trace = await m.readJobLog(prKey, { jobId: ansiJob.id, projectId }, { maxBytes: 1024 });
      expect(trace.text).toContain("red plain");
      expect(trace.text).not.toMatch(/\u001b\[/);
      expect(trace.truncated).toBe(true);
      expect(
        await m.readProjectJobLog(
          { connectionId: "live", projectId, pipelineId: pipeline.id, jobId: ansiJob.id, maxBytes: 1024 },
          { callerProfileId: "default" },
        ),
      ).toMatchObject({ text: trace.text, truncated: true });

      const failing = currentJobs.find((job) => job.name === "unit-fail");
      await expect
        .poll(async () => (await gl.getJob(cfg.conn, cfg.author, projectId, failing.id)).status)
        .toBe("failed");
      await m.rerunCheck(prKey, { kind: "job", jobId: failing.id, projectId });
      expect((await jobs()).items.find((job) => job.name === "unit-fail")?.id).not.toBe(failing.id);

      const manual = currentJobs.find((job) => job.name === "cancel-me");
      await gl.requestJson(cfg.conn, cfg.author, `/projects/${projectId}/jobs/${manual.id}/play`, { method: "POST" });
      await m.cancelCheck(prKey, { kind: "job", jobId: manual.id, projectId });
      // GitLab's runner can wait a minute between trace updates before it acknowledges cancellation.
      await expect
        .poll(async () => (await gl.getJob(cfg.conn, cfg.author, projectId, manual.id)).status, { timeout: 80_000 })
        .toBe("canceled");
    },
    160_000,
  );

  it("creates an MR from the fork and fetches refs/merge-requests/<iid>/head with the PAT", async () => {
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

  it("creates managed worktrees, verifies the source baseline and pushes a fork MR to its source project", async () => {
    // macOS places os.tmpdir() under /var, which is intentionally denied by the file manager.
    const root = path.join(process.cwd(), "node_modules", ".tmp");
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, "gitlab-e2e-"));
    scratch.push(dir);
    const user = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = connectionOf({ id: String(user.id), login: user.username });
    const audit = createGitLabAuditLogStore(path.join(dir, "audit.sqlite"));
    setAllowedRootsResolver(() => [dir]);
    try {
      const m = manager(cfg.reviewer, audit);
      m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
      for (const iid of [cfg.mr.normal, cfg.mr.fork]) {
        const mr = await gl.getMergeRequest(cfg.conn, cfg.reviewer, cfg.projectId, iid);
        const summary = await m.ensurePullRequestDetail(`live:${cfg.projectId}:${iid}`);
        const reviewRoot = path.join(dir, String(iid));
        if (iid === cfg.mr.normal) {
          // Reproduce a cache created by earlier releases with blob:none.
          await m.ensureCacheRepoAt({
            connectionId: connection.id,
            repoIdentifier: String(cfg.projectId),
            repoLabel: cfg.projectPath,
            remoteUrl: summary.repository.remoteUrl,
            reviewRoot,
            token: cfg.reviewer,
          });
        }
        const checkout = await m.prepareManagedReviewCheckout({
          summary,
          connection,
          token: cfg.reviewer,
          reviewRoot,
        });
        expect(checkout.mode).toBe("managed-worktree");
        expect(checkout.sourceBranch).toBe(mr.source_branch);
        const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: checkout.rootPath });
        expect(stdout.trim()).toBe(mr.sha);

        const workspace = {
          id: `worktree-${iid}`,
          profileId: "default",
          cwd: checkout.rootPath,
          review: m.buildReviewMetadata(summary, checkout) as any,
        };
        expect(await m.getReviewGitEngine().proveBaseline(m.buildReviewSubject(workspace))).toBe(mr.sha);
        if (iid !== cfg.mr.fork) {
          const preview = await computeFileDiff(checkout.rootPath, "src/a.ts", {
            source: "range",
            baseRef: summary.diffRefs.baseSha,
            targetRef: summary.diffRefs.headSha,
          });
          expect(preview).toMatchObject({
            ok: true,
            leftContent: "line1\nold2\nline3\n",
            rightContent: "line1\nnew1\nadded1\nline3\n",
          });
          continue;
        }

        await execFileAsync(
          "git",
          [
            "-c",
            "user.name=E2E",
            "-c",
            "user.email=e2e@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "Live fork push",
          ],
          { cwd: checkout.rootPath },
        );
        const proposed = await m.pushReviewWorkspace({ workspace, requireProposal: true });
        expect(proposed.status, proposed.message).toBe("confirm-required");
        if (proposed.status !== "confirm-required") throw new Error(proposed.message);
        const pushed = await m.pushReviewWorkspace({
          workspace,
          confirmation: { proposalId: proposed.proposal.proposalId },
          requireProposal: true,
        });
        expect(pushed.status, pushed.message).toBe("pushed");
        const branches = await gl.listBranches(cfg.conn, cfg.reviewer, cfg.forkProjectId, { search: mr.source_branch });
        expect(branches.items.find((branch) => branch.name === mr.source_branch)?.commit?.id).toBe(pushed.headSha);
      }
    } finally {
      setAllowedRootsResolver(() => []);
      audit.close();
    }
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

  it("starts a branch from a GitLab issue, opens a draft MR and publishes the first branch of an empty project", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gitlab-e2e-"));
    scratch.push(dir);
    const audit = createGitLabAuditLogStore(path.join(dir, "audit.sqlite"));
    try {
      const m = manager(cfg.author, audit);
      const user = await gl.getCurrentUser(cfg.conn, cfg.author);
      m.setSnapshot({
        ...m.snapshot,
        connections: [{ ...connectionOf({ id: String(user.id), login: user.username }), reviewRoot: dir }] as any,
      });
      expect(await m.listQuickFixRepositories("live", cfg.projectPath)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: cfg.projectId, fullName: cfg.projectPath })]),
      );
      expect(await m.listQuickFixBranches("live", cfg.projectId)).toContain("main");
      const branch = `quickfix-live-${Date.now()}`;
      const issue = await gl.createProjectIssue(cfg.conn, cfg.author, cfg.projectId, {
        title: "Verify starting development from an issue",
        description: "Use the issue's own GitLab project.",
      });
      const { workspace } = await m.openQuickFixWorkspace({
        state: { workspaces: [] },
        connectionId: "live",
        projectId: cfg.projectId,
        baseBranch: "main",
        newBranchName: branch,
        callerProfileId: "default",
        gitLabIssueRef: {
          connectionId: "live",
          projectId: cfg.projectId,
          iid: issue.iid,
          expectedUpdatedAt: issue.updated_at,
        },
      });
      expect(workspace.quickfix).toMatchObject({ branchName: branch, baseBranch: "main" });
      expect(
        workspace.gitlabIssueSource || (workspace.quickfix as { gitlabIssueSource?: unknown })?.gitlabIssueSource,
      ).toMatchObject({
        projectId: cfg.projectId,
        projectPath: cfg.projectPath,
        iid: issue.iid,
        webUrl: issue.web_url,
      });
      const cwd = String(workspace.cwd);
      await fs.writeFile(path.join(cwd, "quickfix.txt"), "A change from the New Branch wizard.\n");
      await execFileAsync("git", ["add", "quickfix.txt"], { cwd });
      await execFileAsync(
        "git",
        ["-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "commit", "-m", "New branch change"],
        { cwd },
      );
      const pushed = await m.pushReviewWorkspace({ workspace: workspace as any });
      expect(pushed.status, pushed.message).toBe("pushed");
      const result = await m.createPullRequestForWorkspace({
        connectionId: "live",
        projectId: cfg.projectId,
        sourceBranch: branch,
        targetBranch: "main",
        title: "Live New Branch merge request",
        isDraft: true,
        workspaceProfileId: "default",
      });
      const mr = await gl.getMergeRequest(cfg.conn, cfg.author, cfg.projectId, result.iid);
      expect(mr).toMatchObject({ source_branch: branch, target_branch: "main", draft: true, sha: pushed.headSha });

      const empty = await gl.requestJson(cfg.conn, cfg.author, "/projects", {
        method: "POST",
        body: { name: `first-branch-${Date.now()}`, initialize_with_readme: false },
      });
      const emptyId = Number((empty.data as { id: number }).id);
      expect(await m.listQuickFixBranches("live", emptyId)).toEqual([]);
      const first = await m.openQuickFixWorkspace({
        state: { workspaces: [] },
        connectionId: "live",
        projectId: emptyId,
        baseBranch: "main",
        newBranchName: "main",
        callerProfileId: "default",
        initialCommit: true,
      });
      const firstCwd = String(first.workspace.cwd);
      await fs.writeFile(path.join(firstCwd, "README.md"), "# First commit\n");
      await execFileAsync("git", ["add", "README.md"], { cwd: firstCwd });
      await execFileAsync(
        "git",
        ["-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "commit", "-m", "First commit"],
        { cwd: firstCwd },
      );
      const firstPush = await m.pushReviewWorkspace({ workspace: first.workspace as any });
      expect(firstPush.status, firstPush.message).toBe("pushed");
      await expect.poll(() => m.listQuickFixBranches("live", emptyId), { timeout: 15_000 }).toEqual(["main"]);
    } finally {
      audit.close();
    }
  }, 180_000);

  async function withLiveMcp(test: (invoke: (operation: string, input: unknown) => Promise<any>) => Promise<void>) {
    const user = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
    const connection = {
      ...connectionOf({ id: String(user.id), login: user.username }),
      projectFilters: [cfg.projectPath],
    };
    const m = manager(cfg.reviewer);
    m.setSnapshot({ ...m.snapshot, connections: [connection] as any });
    const gitlab = createGitLabInternalMcpApi({ manager: m, connections: () => [connection] });
    const broker = createInternalMcpBroker({ service: {} as never, gitlab, isGrantLive: () => true });
    await broker.start();
    try {
      const { url, capability } = broker.mintGrant({
        profileId: "default",
        workspaceId: "workspace",
        sessionId: "session",
        panelId: "agent",
        command: "codex",
        gitlabEnabled: true,
      });
      const invoke = async (operation: string, input: unknown) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" },
          body: JSON.stringify({ operation, input }),
        });
        const result = await response.json();
        expect(response.status, JSON.stringify(result.error ?? null)).toBe(200);
        return result.result;
      };
      await test(invoke);
    } finally {
      await broker.close();
    }
  }

  it("searches, reads and writes to a real merge request through the internal MCP broker", async () => {
    await withLiveMcp(async (invoke) => {
      const iid = cfg.mr.normal;
      const project = cfg.projectPath;
      const listed = await invoke("gitlab_search_merge_requests", { project });
      expect(listed.mergeRequests).toEqual(
        expect.arrayContaining([expect.objectContaining({ iid, projectId: cfg.projectId })]),
      );
      const detail = await invoke("gitlab_get_merge_request", { project, iid });
      expect(detail).toMatchObject({ iid, pullRequest: { headSha: expect.stringMatching(/^[0-9a-f]{40}$/u) } });
      const pipelines = await invoke("gitlab_list_merge_request_pipelines", { project, iid });
      const pipeline = pipelines.pipelines[0];
      expect(pipeline).toMatchObject({ projectId: cfg.projectId, id: expect.any(Number) });
      const pipelineDetail = await invoke("gitlab_get_pipeline", { project, iid, pipelineId: pipeline.id });
      expect(pipelineDetail.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ansi-log" })]));

      const message = "GitLab internal MCP live test comment";
      const comment = await invoke("gitlab_comment_merge_request", { project, iid, body: message });
      const discussions = await gl.listDiscussions(cfg.conn, cfg.reviewer, cfg.projectId, iid);
      expect(discussions.items.find((item) => item.id === comment.discussionId)?.notes[0].body).toBe(message);
    });
  }, 90_000);

  it("creates, searches, edits, comments on, closes and reopens a real issue through the internal MCP broker", async () => {
    await withLiveMcp(async (invoke) => {
      const project = cfg.projectPath;
      const title = `GitLab issue lifecycle ${Date.now()}`;
      const assignee = await gl.getCurrentUser(cfg.conn, cfg.reviewer);
      const created = await invoke("gitlab_create_issue", {
        project,
        title,
        description: "Test issue description",
        confidential: true,
        assigneeIds: [assignee.id],
      });
      expect(created.issue).toMatchObject({
        projectId: cfg.projectId,
        title,
        state: "opened",
        confidential: true,
        assignees: [expect.objectContaining({ id: assignee.id })],
      });
      const { iid } = created.issue;
      const exact = await invoke("gitlab_list_issues", { project, ref: `${project}#${iid}` });
      expect(exact.issues).toEqual([expect.objectContaining({ iid, title })]);
      const byUrl = await invoke("gitlab_list_issues", { project, ref: created.issue.webUrl });
      expect(byUrl.issues).toEqual([expect.objectContaining({ iid, title })]);
      const updated = await invoke("gitlab_update_issue", {
        project,
        iid,
        expectedUpdatedAt: created.issue.updatedAt,
        title: `${title} updated`,
        labels: ["verified"],
        assigneeIds: [],
      });
      expect(updated.issue).toMatchObject({ iid, title: `${title} updated`, labels: ["verified"], assignees: [] });
      const search = await invoke("gitlab_list_issues", {
        project,
        search: title,
        labels: ["verified"],
        confidential: true,
      });
      expect(search.issues).toEqual(expect.arrayContaining([expect.objectContaining({ iid })]));
      const body = "Test issue note";
      const comment = await invoke("gitlab_comment_issue", { project, iid, body });
      const detail = await invoke("gitlab_get_issue", { project, iid });
      expect(detail.notes).toEqual(expect.arrayContaining([expect.objectContaining({ id: comment.note.id, body })]));
      const closed = await invoke("gitlab_issue_action", {
        project,
        iid,
        expectedUpdatedAt: detail.issue.updatedAt,
        action: "close",
      });
      expect(closed.issue.state).toBe("closed");
      const reopened = await invoke("gitlab_issue_action", {
        project,
        iid,
        expectedUpdatedAt: closed.issue.updatedAt,
        action: "reopen",
      });
      expect(reopened.issue.state).toBe("opened");
    });
  }, 30_000);

  it("starts and lists a real project pipeline through the internal MCP broker", async () => {
    await withLiveMcp(async (invoke) => {
      const project = cfg.projectPath;
      const branch = `mcp-api-pipeline-${Date.now()}`;
      const commit = await gl.requestJson(cfg.conn, cfg.author, `/projects/${cfg.projectId}/repository/commits`, {
        method: "POST",
        body: {
          branch,
          start_branch: "main",
          commit_message: "Set up a disposable API pipeline",
          actions: [{ action: "update", file_path: ".gitlab-ci.yml", content: "verify:\n  script: [echo ready]\n" }],
        },
      });
      const run = await invoke("gitlab_run_project_pipeline", { project, ref: branch });
      expect(run.pipeline).toMatchObject({
        projectId: cfg.projectId,
        ref: branch,
        sha: (commit.data as { id: string }).id,
      });
      const runs = await invoke("gitlab_list_project_pipelines", { project, ref: branch });
      expect(runs.pipelines).toEqual(expect.arrayContaining([expect.objectContaining({ id: run.pipeline.id })]));
      const pipelineId = run.pipeline.id;
      const detail = await invoke("gitlab_get_pipeline", { project, pipelineId });
      expect(detail.pipeline).toMatchObject({ id: pipelineId, projectId: cfg.projectId });
      const job = detail.jobs.find((item: { name: string }) => item.name === "verify");
      expect(job).toMatchObject({ id: expect.any(Number) });
      if (process.env.STRIDETERM_GITLAB_E2E_RUNNER === "1") {
        await expect
          .poll(async () => (await gl.getJob(cfg.conn, cfg.reviewer, cfg.projectId, job.id)).status, {
            // A single disposable runner also drains seeded and retried jobs from earlier cases.
            timeout: 120_000,
          })
          .toBe("success");
        const trace = await invoke("gitlab_get_job_log", { project, pipelineId, jobId: job.id });
        expect(trace).toMatchObject({ projectId: cfg.projectId, pipelineId, jobId: job.id });
        expect(trace.text).toContain("ready");
      }
    });
  }, 150_000);

  it("starts a real project pipeline by tag and refuses an ambiguous branch with the same name", async () => {
    const ref = `project-pipeline-tag-${Date.now()}`;
    const branch = `${ref}-source`;
    const projectPath = `/projects/${cfg.projectId}`;
    const { data: commit } = await gl.requestJson(cfg.conn, cfg.author, `${projectPath}/repository/commits`, {
      method: "POST",
      body: {
        branch,
        start_branch: "main",
        commit_message: "Set up a disposable tag pipeline",
        actions: [{ action: "update", file_path: ".gitlab-ci.yml", content: "verify:\n  script: [echo ready]\n" }],
      },
    });
    await gl.requestJson(cfg.conn, cfg.author, `${projectPath}/repository/tags`, {
      method: "POST",
      query: { tag_name: ref, ref: branch },
    });
    const user = await gl.getCurrentUser(cfg.conn, cfg.author);
    const m = manager(cfg.author);
    m.setSnapshot({ ...m.snapshot, connections: [connectionOf({ id: String(user.id), login: user.username })] as any });
    const target = {
      connectionId: "live",
      projectId: cfg.projectId,
      ref,
      refKind: "tag" as const,
      expectedSha: (commit as { id: string }).id,
    };
    const options = { callerProfileId: "default" };
    expect(await m.runProjectPipeline(target, options)).toMatchObject({
      confirmedSha: true,
      pipeline: { id: expect.any(Number), ref, sha: target.expectedSha },
    });
    await gl.requestJson(cfg.conn, cfg.author, `${projectPath}/repository/branches`, {
      method: "POST",
      query: { branch: ref, ref: "main" },
    });
    await expect(m.runProjectPipeline(target, options)).rejects.toThrow(/branch and tag share this ref name/);
  }, 30_000);
});
