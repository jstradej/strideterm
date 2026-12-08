import { describe, expect, it } from "vitest";
import { loadGitLabFixture } from "../../test/helpers/provider-fetch-stub.js";
import {
  buildCheckItems,
  buildCheckSummary,
  buildPullRequestSummary,
  deriveMissingReviewerStates,
  findWorkspaceForPullRequest,
  normalizeApprovals,
  normalizeDiscussions,
  normalizeReviewers,
} from "./gitlab-pr-summary.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const mrFixture = () => structuredClone(loadGitLabFixture<any>("merge-request"));
const reviewers = loadGitLabFixture<any[]>("reviewers");
const approvals = loadGitLabFixture<any>("approvals");
const discussions = loadGitLabFixture<any[]>("discussions");
const jobs = loadGitLabFixture<any[]>("pipeline-jobs");
const statuses = loadGitLabFixture<any[]>("commit-statuses");
const pipeline = loadGitLabFixture<any>("pipeline");
const project = loadGitLabFixture<any>("project");

const me = {
  id: "c1",
  label: "Work GitLab",
  hostUrl: "https://gitlab.example.com",
  currentUserId: "42",
  currentUserLogin: "jane.doe",
  profileId: "p1",
};
const HEAD = "a".repeat(40);

describe("buildPullRequestSummary", () => {
  it("builds the GitHub-shaped outer summary with the GitLab fields flat", () => {
    const { summary } = buildPullRequestSummary(me, mrFixture(), {
      reviewers,
      approvals,
      discussions,
      headPipeline: pipeline,
      pipelineJobs: jobs,
      commitStatuses: statuses,
      project,
    });
    expect(summary).toMatchObject({
      provider: "gitlab",
      prKey: "c1:3:12",
      connectionId: "c1",
      profileId: "p1",
      connectionLabel: "Work GitLab",
      hostUrl: "https://gitlab.example.com",
      repository: {
        id: "3",
        owner: "group/sub",
        name: "project",
        fullName: "group/sub/project",
        remoteUrl: "https://gitlab.example.com/group/sub/project.git",
      },
      pullRequest: {
        id: 12,
        iid: 12,
        title: "Add feature",
        state: "open",
        sourceRefName: "feature/x",
        targetRefName: "main",
        headSha: HEAD,
        webUrl: "https://gitlab.example.com/group/sub/project/-/merge_requests/12",
        mergeable: true,
        mergeableState: "mergeable",
      },
      author: { login: "john", displayName: "John Smith" },
      // GitLab fields
      iid: 12,
      projectId: 3,
      projectPath: "group/sub/project",
      state: "opened",
      draft: false,
      sourceBranch: "feature/x",
      targetBranch: "main",
      sourceProjectId: 3,
      targetProjectId: 3,
      headSha: HEAD,
      diffRefs: { baseSha: "c".repeat(40), startSha: "c".repeat(40), headSha: HEAD },
      diffRefsPending: false,
      detailedMergeStatus: "mergeable",
      mergeReadiness: { state: "ready" },
      hasConflicts: false,
      blockingDiscussionsResolved: true,
      userNotesCount: 3,
      autoMerge: false,
      mergedAt: null,
      closedAt: null,
    });
    expect(summary.sourceRepository).toMatchObject({
      id: "3",
      fullName: "group/sub/project",
      name: "project",
      sameAsTarget: true,
      remoteUrl: "https://gitlab.example.com/group/sub/project.git",
    });
  });

  it("derives the clone URL and project path without the project object (relative-URL prefix kept)", () => {
    const mr = mrFixture();
    mr.web_url = "https://host.example/gitlab/group/sub/project/-/merge_requests/12";
    const { summary } = buildPullRequestSummary({ ...me, hostUrl: "https://host.example/gitlab" }, mr);
    expect(summary.repository.remoteUrl).toBe("https://host.example/gitlab/group/sub/project.git");
    expect(summary.projectPath).toBe("group/sub/project");
  });

  it("marks diff_refs pending while GitLab has not computed them, and not for a merged MR", () => {
    const fresh = mrFixture();
    fresh.diff_refs = null;
    expect(buildPullRequestSummary(me, fresh).summary).toMatchObject({ diffRefs: null, diffRefsPending: true });
    const merged = { ...fresh, state: "merged" };
    expect(buildPullRequestSummary(me, merged).summary).toMatchObject({
      diffRefsPending: false,
      pullRequest: { state: "merged" },
    });
    expect(buildPullRequestSummary(me, { ...fresh, state: "locked" }).summary.pullRequest.state).toBe("open");
  });

  it("recognises fork MRs and keeps the target project as the repository", () => {
    const mr = mrFixture();
    mr.source_project_id = 99;
    const { summary } = buildPullRequestSummary(me, mr);
    expect(summary.sourceRepository).toBeNull(); // no fork project object: nothing to verify a push against
    const fork = {
      ...project,
      id: 99,
      path: "project",
      path_with_namespace: "jane/project",
      http_url_to_repo: "https://gitlab.example.com/jane/project.git",
      permissions: { project_access: { access_level: 40 }, group_access: null },
    };
    expect(buildPullRequestSummary(me, mr, { sourceProject: fork }).summary.sourceRepository).toEqual({
      id: "99",
      name: "project",
      fullName: "jane/project",
      remoteUrl: "https://gitlab.example.com/jane/project.git",
      sameAsTarget: false,
      canPush: true,
    });
    expect(summary).toMatchObject({ sourceProjectId: 99, targetProjectId: 3, projectId: 3 });
  });

  it("roles: reviewer from /reviewers, author by id or username, otherwise observer", () => {
    expect(buildPullRequestSummary(me, mrFixture(), { reviewers }).summary.role).toBe("reviewer");
    expect(
      buildPullRequestSummary({ ...me, currentUserId: "5", currentUserLogin: "john" }, mrFixture(), { reviewers })
        .summary.role,
    ).toBe("author");
    expect(
      buildPullRequestSummary({ ...me, currentUserId: "", currentUserLogin: "JOHN" }, mrFixture()).summary.role,
    ).toBe("author");
    expect(
      buildPullRequestSummary({ ...me, currentUserId: "777", currentUserLogin: "nobody" }, mrFixture(), { reviewers })
        .summary.role,
    ).toBe("observer");
  });

  it("uses the MR's own reviewers (account state is not a review state) when /reviewers was not fetched; the state is derived", () => {
    const { summary } = buildPullRequestSummary(me, mrFixture());
    expect(summary.reviewers).toEqual([
      { id: 42, username: "jane.doe", name: "Jane Doe", avatarUrl: undefined, reviewState: "unreviewed" },
    ]);
  });

  it("reviewerSummary and the review state come from /reviewers, approvers who are not reviewers are added", () => {
    const { summary } = buildPullRequestSummary(me, mrFixture(), { reviewers, approvals });
    expect(summary.reviewers).toMatchObject([
      { username: "jane.doe", reviewState: "unreviewed" },
      { username: "alice", reviewState: "reviewed" },
    ]);
    expect(summary.reviewerSummary).toMatchObject({
      myState: "pending",
      myIsRequested: true,
      approvedCount: 1,
      pendingCount: 1,
      totalCount: 2,
    });
    expect(summary.reviewerSummary.reviewers.find((r: any) => r.login === "alice").state).toBe("approved");
    expect(summary.approvals).toEqual({
      approvedBy: [{ id: 8, username: "alice", name: "Alice", avatarUrl: undefined }],
      approved: false,
      required: null,
    });
  });

  it("attention: needs-review for an unreviewed reviewer who has not approved", () => {
    const { summary } = buildPullRequestSummary(me, mrFixture(), { reviewers });
    expect(summary).toMatchObject({
      hasAttention: true,
      attentionKind: "needs-review",
      attentionReason: "needs your review",
    });
    const approvedByMe = { ...approvals, approved_by: [{ user: { id: 42, username: "jane.doe" } }] };
    expect(buildPullRequestSummary(me, mrFixture(), { reviewers, approvals: approvedByMe }).summary.hasAttention).toBe(
      false,
    );
  });

  it("attention for the author: changes requested, conflict, failed pipeline, ready to merge", () => {
    const author = { ...me, currentUserId: "5", currentUserLogin: "john" };
    const requested = [{ user: { id: 42, username: "jane.doe" }, state: "requested_changes" }];
    expect(buildPullRequestSummary(author, mrFixture(), { reviewers: requested }).summary.attentionKind).toBe(
      "changes-requested",
    );
    const conflict = { ...mrFixture(), detailed_merge_status: "conflict", has_conflicts: true };
    expect(buildPullRequestSummary(author, conflict).summary).toMatchObject({
      attentionKind: "conflict",
      hasConflicts: true,
    });
    const failed = {
      ...mrFixture(),
      detailed_merge_status: "ci_must_pass",
      head_pipeline: { ...mrFixture().head_pipeline, status: "failed" },
    };
    expect(buildPullRequestSummary(author, failed).summary.attentionKind).toBe("pipeline-failed");
    expect(buildPullRequestSummary(author, mrFixture()).summary).toMatchObject({
      attentionKind: "ready-to-merge",
      mergeReadiness: { state: "ready" },
    });
  });

  it("an assignee who is not the author gets no author-only attention (plan §5.6: ready-to-merge needs the author)", () => {
    const mr = { ...mrFixture(), assignees: [{ id: 42, username: "jane.doe" }], reviewers: [] };
    expect(buildPullRequestSummary(me, mr).summary).toMatchObject({ role: "observer", attentionKind: "" });
  });

  it("without a reviewer state from /reviewers, the state is derived from approvals and notes so needs-review can fire", () => {
    const stateless = reviewers.map(({ state: _state, ...rest }: any) => rest);
    expect(buildPullRequestSummary(me, mrFixture(), { reviewers: stateless }).summary).toMatchObject({
      attentionKind: "needs-review",
    });
    const approvedByMe = { ...approvals, approved_by: [{ user: { id: 42, username: "jane.doe" } }] };
    expect(
      buildPullRequestSummary(me, mrFixture(), { reviewers: stateless, approvals: approvedByMe }).summary.hasAttention,
    ).toBe(false);
    const derived = deriveMissingReviewerStates(
      [
        { id: 1, username: "a", name: "A" },
        { id: 2, username: "b", name: "B" },
        { id: 3, username: "c", name: "C", reviewState: "requested_changes" },
      ] as any,
      [{ id: 1, username: "a", name: "A" }] as any,
      [
        {
          notes: [
            { system: false, author: { username: "b" } },
            { system: true, author: { username: "c" } },
          ],
        },
      ],
    );
    expect(derived.map((r) => r.reviewState)).toEqual(["approved", "reviewed", "requested_changes"]);
  });

  it("no attention on a closed or merged MR", () => {
    const merged = { ...mrFixture(), state: "merged" };
    expect(buildPullRequestSummary({ ...me, currentUserId: "5" }, merged).summary).toMatchObject({
      hasAttention: false,
      attentionReason: "",
    });
  });

  it("draft, auto-merge and blocked readiness are carried", () => {
    const mr = {
      ...mrFixture(),
      draft: true,
      detailed_merge_status: "draft_status",
      merge_when_pipeline_succeeds: true,
    };
    expect(buildPullRequestSummary(me, mr).summary).toMatchObject({
      draft: true,
      autoMerge: true,
      mergeReadiness: { state: "blocked" },
      pullRequest: { draft: true, mergeable: false },
    });
    expect(
      buildPullRequestSummary(me, { ...mrFixture(), detailed_merge_status: "brand_new" }).summary.pullRequest.mergeable,
    ).toBeNull();
  });

  it("counts new notes from others and replies in discussions where the user has a note, since last seen", () => {
    const own = (id: number, body: string, when: string) => ({
      id,
      body,
      system: false,
      author: { id: 42, username: "jane.doe" },
      created_at: when,
      updated_at: when,
      resolvable: true,
      resolved: false,
    });
    const other = (id: number, body: string, when: string) => ({
      id,
      body,
      system: false,
      author: { id: 8, username: "alice" },
      created_at: when,
      updated_at: when,
      resolvable: true,
      resolved: false,
    });
    const data = [
      {
        id: "d1",
        individual_note: false,
        notes: [own(1, "mine", "2026-12-01T10:00:00Z"), other(2, "reply", "2026-12-05T10:00:00Z")],
      },
      { id: "d2", individual_note: false, notes: [other(3, "elsewhere", "2026-12-05T11:00:00Z")] },
      { id: "d3", individual_note: false, notes: [other(4, "old", "2026-11-01T11:00:00Z")] },
    ];
    const { summary, internals } = buildPullRequestSummary(me, mrFixture(), {
      discussions: data,
      tracked: { lastSeenActivityAt: "2026-12-02T00:00:00Z" },
    });
    expect(summary.newCommentsCount).toBe(2);
    expect(internals.newRepliesToMe).toBe(1);
    expect(summary.attentionKind).toBe("replies-to-me");
    expect(summary.commentCount).toBe(4);
    expect(summary.unresolvedDiscussions).toBe(3);
  });

  describe("replies and attention parity", () => {
    const note = (id: number, userId: number, username: string, body: string, when: string, extra: any = {}) => ({
      id,
      body,
      system: false,
      author: { id: userId, username },
      created_at: when,
      updated_at: when,
      resolvable: true,
      resolved: false,
      ...extra,
    });
    const authorMe = { ...me, currentUserId: "5", currentUserLogin: "john" };
    const count = (conn: any, data: any[], tracked: any = {}) =>
      buildPullRequestSummary(conn, mrFixture(), { reviewers, approvals, discussions: data, tracked }).internals
        .newRepliesToMe;

    it("the author is involved in every unresolved discussion, and resolved ones are skipped", () => {
      const open = { id: "d1", notes: [note(1, 8, "alice", "please fix", "2026-12-05T10:00:00Z")] };
      const resolved = {
        id: "d2",
        notes: [note(2, 8, "alice", "done", "2026-12-05T10:00:00Z", { resolved: true })],
      };
      expect(count(authorMe, [open, resolved])).toBe(1);
      // A reviewer without a note of their own in it is not involved...
      expect(count(me, [open])).toBe(0);
      // ...unless mentioned.
      const mentioned = { id: "d3", notes: [note(3, 8, "alice", "cc @jane.doe thoughts?", "2026-12-05T10:00:00Z")] };
      const lookalike = { id: "d4", notes: [note(4, 8, "alice", "cc @jane.doe2", "2026-12-05T10:00:00Z")] };
      expect(count(me, [mentioned, lookalike])).toBe(1);
    });

    it("counts only notes after the user's own last note in the discussion", () => {
      const thread = {
        id: "d1",
        notes: [
          note(1, 8, "alice", "q", "2026-12-04T10:00:00Z"),
          note(2, 42, "jane.doe", "a", "2026-12-05T10:00:00Z"),
          note(3, 8, "alice", "ack", "2026-12-06T10:00:00Z"),
        ],
      };
      expect(count(me, [thread])).toBe(1);
    });

    it("does not ask for a review of a draft and notices a push after the user's approval", () => {
      const draft = { ...mrFixture(), draft: true };
      const reviewerRows = reviewers.map((r) => (r.user.id === 42 ? { ...r, state: "unreviewed" } : r));
      expect(
        buildPullRequestSummary(me, draft, { reviewers: reviewerRows, approvals: { approved_by: [] } }).summary
          .attentionKind,
      ).toBe("");
      expect(
        buildPullRequestSummary(me, mrFixture(), { reviewers: reviewerRows, approvals: { approved_by: [] } }).summary
          .attentionKind,
      ).toBe("needs-review");
      const sys = (id: number, userId: number, username: string, body: string, when: string) => ({
        id,
        body,
        system: true,
        author: { id: userId, username },
        created_at: when,
      });
      const data = [
        { id: "s1", notes: [sys(10, 42, "jane.doe", "approved this merge request", "2026-12-04T10:00:00Z")] },
        { id: "s2", notes: [sys(11, 8, "alice", "added 1 commit\n\n* x", "2026-12-05T10:00:00Z")] },
      ];
      const approvedRows = reviewers.map((r) => (r.user.id === 42 ? { ...r, state: "approved" } : r));
      const mine = { approved_by: [{ user: { id: 42, username: "jane.doe" } }] };
      expect(
        buildPullRequestSummary(me, mrFixture(), { reviewers: approvedRows, approvals: mine, discussions: data })
          .summary.attentionKind,
      ).toBe("push-after-approval");
      // Seen since: acknowledged.
      expect(
        buildPullRequestSummary(me, mrFixture(), {
          reviewers: approvedRows,
          approvals: mine,
          discussions: data,
          tracked: { lastSeenActivityAt: "2026-12-06T00:00:00Z" },
        }).summary.attentionKind,
      ).toBe("");
    });
  });

  it("finds the review workspace within the connection's profile only", () => {
    const workspaces = [
      { id: "ws-a", profileId: "p1", review: { provider: "gitlab", prKey: "c1:3:12" } },
      { id: "ws-b", profileId: "p2", review: { provider: "gitlab", prKey: "c1:3:12" } },
      { id: "ws-c", profileId: "p1", review: { provider: "github", prKey: "c1:3:12" } },
    ];
    expect(buildPullRequestSummary(me, mrFixture(), { workspaces }).summary.reviewWorkspaceId).toBe("ws-a");
    expect(
      buildPullRequestSummary({ ...me, profileId: "p3" }, mrFixture(), { workspaces }).summary.reviewWorkspaceId,
    ).toBe("");
    expect(findWorkspaceForPullRequest(workspaces, "c1:3:12")?.id).toBe("ws-a");
  });

  it("matches an existing checkout by remote and branch", () => {
    const workspaces = [{ id: "ws-1", profileId: "p1", cwd: "/work/p", kind: "terminal" }];
    const gitSnapshots = {
      "ws-1": { branch: "feature/x", remotes: { origin: "https://gitlab.example.com/group/sub/project.git" } },
    };
    const authorMe = { ...me, currentUserId: "5", currentUserLogin: "john" };
    expect(
      buildPullRequestSummary(authorMe, mrFixture(), { workspaces, gitSnapshots }).summary.existingWorkspaceId,
    ).toBe("ws-1");
  });

  it("the checks signature changes with the head pipeline although the counts stay the same", () => {
    const input = { reviewers, approvals, pipelineJobs: jobs };
    const first = buildPullRequestSummary(me, mrFixture(), { ...input, headPipeline: pipeline }).internals;
    const second = buildPullRequestSummary(me, mrFixture(), {
      ...input,
      headPipeline: { ...pipeline, id: pipeline.id + 1, sha: "e".repeat(40) },
    }).internals;
    expect(second.checksFailedCount).toBe(first.checksFailedCount);
    expect(second.checksSignature).not.toBe(first.checksSignature);
  });

  it("exposes change-detection signals and never a token", () => {
    const { summary, internals } = buildPullRequestSummary(me, mrFixture(), {
      reviewers,
      approvals,
      headPipeline: pipeline,
      pipelineJobs: jobs,
    });
    expect(internals).toMatchObject({
      headSha: HEAD,
      detailedMergeStatus: "mergeable",
      headPipelineStatus: "running",
      myLogin: "jane.doe",
    });
    expect(internals.reviewStateSignature).toBe("alice:approved|jane.doe:pending");
    expect(internals.checksSignature).toMatch(/^\d+:\d+:\d+:\d+:[0-9a-f]*$/);
    expect(JSON.stringify(summary)).not.toMatch(/token/i);
  });
});

describe("normalizeDiscussions", () => {
  const refs = { baseSha: "c".repeat(40), startSha: "c".repeat(40), headSha: HEAD };

  it("builds threads in the ReviewCommentsTab shape and moves system notes to the timeline", () => {
    const { threads, timeline } = normalizeDiscussions(discussions, refs);
    expect(threads.map((t) => [t.id.slice(0, 6), t.status, t.commentKind, t.resolvable, t.individualNote])).toEqual([
      ["6a9c17", "active", "gitlab-overview", true, false],
      ["d1e2f3", "n/a", "gitlab-overview", false, true],
      ["0f0e0d", "active", "gitlab-discussion", true, false],
    ]);
    expect(timeline).toEqual([expect.objectContaining({ id: "5", body: "added 1 commit" })]);
    const inline = threads[2];
    expect(inline).toMatchObject({ filePath: "src/a.ts", side: "right", line: 2, isOutdated: false });
    expect(inline.comments).toHaveLength(2);
    expect(inline.comments[0]).toMatchObject({
      id: "3",
      author: "Jane Doe",
      authorUsername: "jane.doe",
      system: false,
    });
    expect(inline.position).toMatchObject({ headSha: HEAD, newPath: "src/a.ts", newLine: 2, oldLine: null });
  });

  it("resolved only when every resolvable note is resolved; side/line for removed lines and ranges", () => {
    const note = (resolved: boolean, position?: any) => ({
      id: Math.random(),
      body: "x",
      system: false,
      author: { username: "a" },
      created_at: "2026-12-01T00:00:00Z",
      resolvable: true,
      resolved,
      ...(position ? { position } : {}),
    });
    const removed = {
      base_sha: "b",
      start_sha: "s",
      head_sha: HEAD,
      old_path: "o.ts",
      new_path: "o.ts",
      old_line: 7,
      new_line: null,
      line_range: { start: { old_line: 5, new_line: null }, end: { old_line: 7, new_line: null } },
    };
    const { threads } = normalizeDiscussions(
      [
        { id: "r", notes: [note(true), note(true)] },
        { id: "p", notes: [note(true), note(false)] },
        { id: "x", notes: [note(false, removed)] },
      ],
      refs,
    );
    expect(threads.map((t) => t.status)).toEqual(["resolved", "active", "active"]);
    expect(threads[2]).toMatchObject({ side: "left", line: 7, lineRange: { startLine: 5, endLine: 7 } });
  });

  it("isOutdated when the position names another head than the newest version", () => {
    const old = structuredClone(discussions);
    old[2].notes[0].position.head_sha = "e".repeat(40);
    expect(normalizeDiscussions(old, refs).threads[2].isOutdated).toBe(true);
    expect(normalizeDiscussions(old, null).threads[2].isOutdated).toBe(false);
  });

  it("a discussion made only of system notes is no thread", () => {
    const { threads, timeline } = normalizeDiscussions(
      [
        {
          id: "s",
          notes: [
            { id: 1, body: "merged", system: true, author: { username: "a" }, created_at: "2026-12-01T00:00:00Z" },
          ],
        },
      ],
      refs,
    );
    expect(threads).toEqual([]);
    expect(timeline).toHaveLength(1);
  });
});

describe("checks", () => {
  it("builds pipeline, job and status rows with the pipeline's project and keeps raw statuses", () => {
    const items = buildCheckItems({ pipeline: { ...pipeline, project_id: 55 }, jobs, statuses, statusProjectId: 3 });
    const kinds = items.map((i) => i.kind);
    expect(kinds.filter((k) => k === "pipeline")).toHaveLength(1);
    expect(kinds.filter((k) => k === "job")).toHaveLength(5);
    expect(kinds.filter((k) => k === "status")).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "pipeline",
      projectId: 55,
      pipelineId: 77,
      rawStatus: "running",
      state: "pending",
      source: "merge_request_event",
      sha: HEAD,
    });
    const rspec = items.filter((i) => i.name === "rspec");
    expect(rspec.map((i) => [i.jobId, i.retried, i.state])).toEqual([
      [102, true, "failure"],
      [105, false, "success"],
    ]);
    const lint = items.find((i) => i.name === "lint")!;
    expect(lint).toMatchObject({
      rawStatus: "failed",
      state: "unknown",
      allowFailure: true,
      projectId: 3,
      pipelineId: 77,
    });
    expect(items.find((i) => i.name === "deploy")).toMatchObject({ rawStatus: "manual", state: "unknown" });
    expect(items.find((i) => i.name === "bundler:audit")).toMatchObject({
      kind: "status",
      state: "pending",
      allowFailure: true,
      projectId: 3,
    });
  });

  it("counts the current job attempts and statuses; manual and allowed failures count as nothing", () => {
    const summary = buildCheckSummary(buildCheckItems({ pipeline, jobs, statuses }));
    // jobs: build ok, rspec(105) ok, lint allowed-fail, deploy manual; statuses: 1 pending, 1 success
    expect(summary).toMatchObject({ failedCount: 0, passedCount: 3, pendingCount: 1, state: "pending" });
    const failing = buildCheckSummary(buildCheckItems({ pipeline, jobs: jobs.filter((j) => j.id !== 105) }));
    expect(failing.failedCount).toBe(1); // rspec 102 is now the current attempt
    expect(failing.state).toBe("failure");
    expect(failing.items[0].state).toBe("failure"); // failures sort first
  });

  it("counts the pipeline row only while no jobs are known, and is unknown with nothing at all", () => {
    expect(buildCheckSummary(buildCheckItems({ pipeline: { ...pipeline, status: "failed" } }))).toMatchObject({
      failedCount: 1,
      state: "failure",
    });
    expect(buildCheckSummary([])).toMatchObject({ state: "unknown", failedCount: 0, passedCount: 0, pendingCount: 0 });
  });
});

describe("normalizers", () => {
  it("normalizeReviewers ignores entries without a user", () => {
    expect(
      normalizeReviewers({}, [{ state: "reviewed" }, { user: { id: 1, username: "u" }, state: "approved" }]),
    ).toEqual([{ id: 1, username: "u", name: undefined, avatarUrl: undefined, reviewState: "approved" }]);
    expect(normalizeReviewers({}, undefined)).toEqual([]);
  });

  it("normalizeApprovals reads approvals_required (EE) or sums approval_state rules", () => {
    expect(normalizeApprovals({ approved: true, approvals_required: 2, approved_by: [] }, null)).toMatchObject({
      approved: true,
      required: 2,
    });
    const state = loadGitLabFixture<any>("approval-state");
    expect(normalizeApprovals({ approved: false }, state).required).toBe(1);
    expect(normalizeApprovals(null, null)).toEqual({ approvedBy: [], approved: false, required: null });
  });

  it("normalizeApprovals keeps the approval_state rules (name, required, approved, approvers) and only then", () => {
    const state = loadGitLabFixture<any>("approval-state");
    expect(normalizeApprovals({ approved: false }, state).rules).toEqual([
      { id: 1, name: "All Members", type: "any_approver", approvalsRequired: 1, approved: false, approvedBy: [] },
    ]);
    const withApprover = normalizeApprovals(
      { approved: false },
      {
        rules: [
          {
            id: 7,
            name: "Security",
            rule_type: "regular",
            approvals_required: 2,
            approved: false,
            approved_by: [{ id: 3, username: "bob", name: "Bob" }],
            eligible_approvers: [{ id: 4, username: "carol" }],
          },
        ],
      },
    );
    expect(withApprover.rules?.[0]).toMatchObject({
      approvalsRequired: 2,
      approvedBy: [{ id: 3, username: "bob", name: "Bob" }],
      eligibleApprovers: [{ id: 4, username: "carol" }],
    });
    expect(normalizeApprovals({ approved: true }, { rules: [] })).not.toHaveProperty("rules");
    expect(normalizeApprovals({ approved: true }, null)).not.toHaveProperty("rules");
  });
});
