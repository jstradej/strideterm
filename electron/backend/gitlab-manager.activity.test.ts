import { describe, expect, it } from "vitest";
import { createHarness, fixture, makeConnection, mrRoutes } from "../../test/helpers/gitlab-manager-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";
const LATER = "2026-12-07T09:45:00.000Z";

function listItem(overrides: Record<string, unknown> = {}) {
  return { ...fixture<any[]>("merge-request-list")[0], ...overrides };
}

const note = (id: number, userId: number, username: string, at: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "DiscussionNote",
  body: `note ${id}`,
  author: { id: userId, username, name: username },
  created_at: at,
  updated_at: at,
  system: false,
  resolvable: false,
  resolved: false,
  ...extra,
});

const discussionOf = (id: string, ...notes: any[]) => ({ id, individual_note: false, notes });

/** A harness whose events are collected, with a baseline sync already done. */
async function baselined(opts: { connection?: any; mr?: any; list?: any } = {}) {
  const events: any[] = [];
  const h = createHarness({
    connection: opts.connection,
    onReviewActivity: (batch) => events.push(...batch),
    routes: mrRoutes({ mr: opts.mr, list: opts.list }),
  });
  await h.sync();
  const kinds = () => events.map((e) => e.kind);
  /** Changes what GitLab returns, bumps the list stamp (so the MR is re-hydrated) and runs a cycle. */
  const change = async (
    patch: { mr?: any; discussions?: any[]; reviewers?: any[]; approvals?: any; pipeline?: any; list?: any } = {},
  ) => {
    const mr = { ...fixture<any>("merge-request"), ...(patch.mr || {}) };
    const item = listItem({ updated_at: LATER, user_notes_count: 99, ...(patch.list || {}), ...(patch.mr || {}) });
    const author = opts.connection?.currentUserId === "5";
    const list = [item];
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?.*reviewer_id=42/,
      respond: { json: author ? [] : list },
    });
    h.stub.prepend({
      method: "GET",
      match: /\/merge_requests\?.*scope=created_by_me/,
      respond: { json: author ? list : [] },
    });
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12(\?|$)/,
      respond: { json: { ...mr, updated_at: LATER } },
    });
    if (patch.discussions)
      h.stub.prepend({
        method: "GET",
        match: /\/merge_requests\/12\/discussions/,
        respond: { json: patch.discussions },
      });
    if (patch.reviewers)
      h.stub.prepend({ method: "GET", match: /\/merge_requests\/12\/reviewers/, respond: { json: patch.reviewers } });
    if (patch.approvals)
      h.stub.prepend({ method: "GET", match: /\/merge_requests\/12\/approvals/, respond: { json: patch.approvals } });
    if (patch.pipeline)
      h.stub.prepend({ method: "GET", match: /\/projects\/3\/pipelines\/77(\?|$)/, respond: { json: patch.pipeline } });
    await h.sync();
  };
  return { h, events, kinds, change };
}

describe("GitLabManager review activity", () => {
  it("baselines silently: the first poll of a connection emits nothing, a second identical poll neither", async () => {
    const { h, events } = await baselined();
    expect(events).toEqual([]);
    expect(h.store.state.trackedPullRequests[KEY]).toMatchObject({ lastHeadSha: "a".repeat(40), lastState: "open" });
    await h.sync();
    expect(events).toEqual([]);
  });

  it("emits a comment event for a new note by somebody else, with a jump target", async () => {
    const { events, change } = await baselined();
    await change({
      discussions: [...fixture<any[]>("discussions"), discussionOf("d-new", note(900, 8, "alice", LATER))],
    });
    const comment = events.find((e) => e.kind === "pr-new-comment");
    // A note without a diff position is an overview note.
    expect(comment).toMatchObject({
      provider: "gitlab",
      prKey: KEY,
      actor: { login: "alice" },
      commentTarget: { kind: "gitlab-overview-note", discussionId: "d-new", noteId: "900" },
    });
  });

  it("targets an inline note as a discussion note", async () => {
    const { events, change } = await baselined();
    const position = {
      position_type: "text",
      new_path: "src/a.ts",
      old_path: "src/a.ts",
      new_line: 2,
      head_sha: "a".repeat(40),
    };
    await change({
      discussions: [
        ...fixture<any[]>("discussions"),
        discussionOf("d-inline", note(904, 8, "alice", LATER, { position, resolvable: true })),
      ],
    });
    expect(events.find((e) => e.kind === "pr-new-comment")).toMatchObject({
      commentTarget: { kind: "gitlab-discussion-note", discussionId: "d-inline", noteId: "904" },
    });
  });

  it("does not notify about the user's own notes or system notes", async () => {
    const { kinds, change } = await baselined();
    await change({
      discussions: [
        ...fixture<any[]>("discussions"),
        discussionOf("mine", note(901, 42, "jane.doe", LATER)),
        discussionOf("sys", note(902, 8, "alice", LATER, { system: true })),
      ],
    });
    expect(kinds()).not.toContain("pr-new-comment");
  });

  it("deduplicates by note id: an edited note does not fire again, a later note does", async () => {
    const { events, change } = await baselined();
    const first = discussionOf("d-new", note(900, 8, "alice", LATER));
    await change({ discussions: [...fixture<any[]>("discussions"), first] });
    expect(events.filter((e) => e.kind === "pr-new-comment")).toHaveLength(1);
    // Same note, edited later: a new timestamp must not make it a new comment.
    const edited = discussionOf("d-new", {
      ...note(900, 8, "alice", LATER),
      updated_at: "2026-12-07T09:50:00.000Z",
      body: "edited",
    });
    await change({
      discussions: [...fixture<any[]>("discussions"), edited],
      list: { updated_at: "2026-12-07T09:50:00.000Z" },
    });
    expect(events.filter((e) => e.kind === "pr-new-comment")).toHaveLength(1);
    // Notes after the first event are compared with the time that event was emitted (the injected clock: 10:00).
    const second = discussionOf("d-2", note(903, 8, "alice", "2026-12-07T10:05:00.000Z"));
    await change({
      discussions: [...fixture<any[]>("discussions"), edited, second],
      list: { updated_at: "2026-12-07T10:05:00.000Z" },
    });
    expect(events.filter((e) => e.kind === "pr-new-comment")).toHaveLength(2);
  });

  it("emits pr-source-updated for a new head SHA pushed by somebody else", async () => {
    const { kinds, change } = await baselined();
    await change({
      mr: {
        sha: "b".repeat(40),
        diff_refs: { base_sha: "c".repeat(40), start_sha: "c".repeat(40), head_sha: "b".repeat(40) },
      },
    });
    expect(kinds()).toContain("pr-source-updated");
  });

  it("does not notify about the user's own push, and names a collaborator who pushed", async () => {
    const push = (userId: number, username: string) =>
      discussionOf("sys-push", note(950, userId, username, LATER, { system: true, body: "added 1 commit\n\n* abc" }));
    const sha = {
      sha: "b".repeat(40),
      diff_refs: { base_sha: "c".repeat(40), start_sha: "c".repeat(40), head_sha: "b".repeat(40) },
    };
    const own = await baselined();
    await own.change({ mr: sha, discussions: [...fixture<any[]>("discussions"), push(42, "jane.doe")] });
    expect(own.kinds()).not.toContain("pr-source-updated");
    const other = await baselined();
    await other.change({ mr: sha, discussions: [...fixture<any[]>("discussions"), push(8, "alice")] });
    expect(other.events.find((e) => e.kind === "pr-source-updated")).toMatchObject({ actor: { login: "alice" } });
  });

  describe("role-dependent notifications (direct delta detection)", () => {
    async function detect(adjust: (summary: any, internals: any, tracked: any) => void) {
      const h = createHarness();
      const snapshot: any = await h.sync();
      const summary = structuredClone(snapshot.pullRequests[KEY]);
      const internals: any = {
        hydrated: true,
        activityNotes: [],
        reviewStateSignature: "",
        headSha: summary.headSha,
        checksSignature: "x",
        checksFailedCount: 0,
        reviewerMap: new Map(),
        myLogin: "jane.doe",
        mergeStatus: "",
      };
      const tracked: any = {
        lastNotifiedActivityAt: "2026-12-07T08:00:00.000Z",
        lastState: "open",
        lastRole: summary.role,
        lastDraftState: "ready",
        lastHeadSha: summary.headSha,
        lastReviewStateSignature: "",
        lastChecksSignature: "x",
        knownNoteIds: [],
      };
      adjust(summary, internals, tracked);
      return (h.manager as any)
        ._detectGitLabReviewActivityDeltas({
          tracked,
          summary,
          internals,
          seedingConnection: false,
        })
        .events.map((e: any) => e.kind);
    }

    it("pr-ready is only for a reviewer", async () => {
      const draftToReady = (role: string) => (summary: any, _i: any, tracked: any) => {
        summary.role = role;
        summary.draft = false;
        tracked.lastDraftState = "draft";
        tracked.lastRole = role;
      };
      expect(await detect(draftToReady("author"))).not.toContain("pr-ready");
      expect(await detect(draftToReady("reviewer"))).toContain("pr-ready");
    });

    it("does not notify the user that they merged or closed an MR themselves", async () => {
      const merged = (byMe: boolean) => (summary: any, internals: any) => {
        summary.pullRequest.state = "merged";
        internals.closedByMe = byMe;
      };
      expect(await detect(merged(true))).not.toContain("pr-merged");
      expect(await detect(merged(false))).toContain("pr-merged");
    });

    it("raises 'review requested' when a tracked MR becomes the user's, or the user is re-requested", async () => {
      expect(
        await detect((summary, _i, tracked) => {
          summary.role = "reviewer";
          tracked.lastRole = "observer";
        }),
      ).toContain("pr-new");
      expect(
        await detect((summary, internals, tracked) => {
          summary.role = "reviewer";
          tracked.lastRole = "reviewer";
          tracked.lastReviewStateSignature = "jane.doe:approved";
          internals.reviewStateSignature = "jane.doe:pending";
        }),
      ).toContain("pr-new");
      // Already a reviewer and still pending: nothing new.
      expect(
        await detect((summary, internals, tracked) => {
          summary.role = "reviewer";
          tracked.lastRole = "reviewer";
          tracked.lastReviewStateSignature = "jane.doe:pending";
          internals.reviewStateSignature = "jane.doe:pending";
        }),
      ).not.toContain("pr-new");
    });

    it("tells the author about a collaborator's push but not about their own", async () => {
      const pushed = (mine: boolean) => (summary: any, internals: any, tracked: any) => {
        summary.role = "author";
        tracked.lastRole = "author";
        tracked.lastHeadSha = "old";
        internals.headSha = "new";
        internals.lastPush = { login: "alice", displayName: "alice", mine, at: Date.now() + 1e9 };
      };
      expect(await detect(pushed(false))).toContain("pr-source-updated");
      expect(await detect(pushed(true))).not.toContain("pr-source-updated");
    });
  });

  it("emits pr-vote-changed when somebody else changes their review, with the reviewer as the actor", async () => {
    const { events, change } = await baselined();
    const reviewers = fixture<any[]>("reviewers").map((r) =>
      r.user.id === 8 ? { ...r, state: "requested_changes" } : r,
    );
    await change({ reviewers, approvals: { ...fixture<any>("approvals"), approved: false, approved_by: [] } });
    const vote = events.find((e) => e.kind === "pr-vote-changed");
    expect(vote).toMatchObject({ actor: { login: "alice" }, urgency: "urgent" });
    expect(vote.body).toMatch(/requested changes/);
  });

  it("emits pr-merged for an MR that merged and left the poll, and pr-ready when a draft becomes ready", async () => {
    const events: any[] = [];
    const h = createHarness({
      onReviewActivity: (batch) => events.push(...batch),
      routes: mrRoutes({
        mr: { ...fixture<any>("merge-request"), draft: true, title: "Draft: Add feature" },
        list: [listItem({ draft: true, title: "Draft: Add feature" })],
        reviewerList: [listItem({ draft: true, title: "Draft: Add feature" })],
      }),
    });
    await h.sync();
    h.stub.prepend({ method: "GET", match: /\/merge_requests\?.*scope=created_by_me/, respond: { json: [] } });
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?.*reviewer_id=42/,
      respond: { json: [listItem({ updated_at: LATER })] },
    });
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12(\?|$)/,
      respond: { json: { ...fixture<any>("merge-request"), updated_at: LATER } },
    });
    await h.sync();
    expect(events.map((e) => e.kind)).toContain("pr-ready");

    // Gone from the list; asking GitLab says merged.
    const workspace = {
      id: "w1",
      profileId: "p1",
      cwd: "/tmp/ws",
      review: {
        provider: "gitlab",
        prKey: KEY,
        connectionId: "c1",
        repository: { fullName: "group/sub/project" },
        pullRequest: { number: 12, state: "open" },
      },
    };
    h.stub.prepend({ method: "GET", match: /\/merge_requests\?/, respond: { json: [] } });
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12(\?|$)/,
      respond: { json: { ...fixture<any>("merge-request"), state: "merged", merged_at: "2026-12-07T09:58:00.000Z" } },
    });
    await h.sync({ workspaces: [workspace] });
    expect(events.map((e) => e.kind)).toContain("pr-merged");
  });

  it("emits pr-closed (not pr-merged) for an MR closed without merging that left the poll", async () => {
    const events: any[] = [];
    const h = createHarness({ onReviewActivity: (batch) => events.push(...batch) });
    await h.sync();
    const workspace = {
      id: "w1",
      profileId: "p1",
      cwd: "/tmp/ws",
      review: {
        provider: "gitlab",
        prKey: KEY,
        connectionId: "c1",
        repository: { fullName: "group/sub/project" },
        pullRequest: { number: 12, state: "open" },
      },
    };
    h.stub.prepend({ method: "GET", match: /\/merge_requests\?/, respond: { json: [] } });
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12(\?|$)/,
      respond: { json: { ...fixture<any>("merge-request"), state: "closed", closed_at: "2026-12-07T09:58:00.000Z" } },
    });
    await h.sync({ workspaces: [workspace] });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("pr-closed");
    expect(kinds).not.toContain("pr-merged");
  });

  it("stops re-checking an MR that left the inbox but is still open, and keeps rotating through the rest", async () => {
    const h = createHarness();
    await h.sync();
    h.stub.prepend({ method: "GET", match: /\/merge_requests\?/, respond: { json: [] } });
    await h.sync();
    const mrReads = () => h.stub.callsTo(/\/projects\/3\/merge_requests\/12(\?|$)/).length;
    const afterFirst = mrReads();
    expect(afterFirst).toBeGreaterThan(0);
    expect(h.store.state.trackedPullRequests[KEY]).toMatchObject({ lastRole: "observer", lastState: "open" });
    await h.sync();
    expect(mrReads()).toBe(afterFirst);
  });

  it("tells the author about a newly failing pipeline and a new merge conflict", async () => {
    const author = makeConnection({ currentUserId: "5", currentUserLogin: "john" });
    const events: any[] = [];
    const base = listItem();
    const h = createHarness({
      connection: author,
      onReviewActivity: (batch) => events.push(...batch),
      routes: [
        { method: "GET", match: /\/merge_requests\?.*reviewer_id=5/, respond: { json: [] } },
        ...mrRoutes({ list: [base], reviewerList: [] }),
      ],
    });
    await h.sync();
    expect(events).toEqual([]);
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12(\?|$)/,
      respond: {
        json: {
          ...fixture<any>("merge-request"),
          updated_at: LATER,
          detailed_merge_status: "conflict",
          has_conflicts: true,
          head_pipeline: { ...fixture<any>("merge-request").head_pipeline, status: "failed" },
        },
      },
    });
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/pipelines\/77(\?|$)/,
      respond: { json: { ...fixture<any>("pipeline"), status: "failed" } },
    });
    const jobs = fixture<any[]>("pipeline-jobs");
    h.stub.prepend({
      method: "GET",
      match: /\/projects\/3\/pipelines\/77\/jobs/,
      respond: { json: [...jobs, { ...jobs[1], id: 106, name: "lint" }] },
    });
    h.stub.prepend({
      method: "GET",
      match: /\/merge_requests\?.*scope=created_by_me/,
      respond: { json: [{ ...base, updated_at: LATER, detailed_merge_status: "conflict", has_conflicts: true }] },
    });
    await h.sync();
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("pr-merge-status-changed");
    expect(kinds).toContain("pr-checks-failed");
    expect(events.find((e) => e.kind === "pr-checks-failed")?.urgency).toBe("urgent");
  });

  it("persists note ids for dedupe, never note bodies", async () => {
    const { h, events, change } = await baselined();
    await change({
      discussions: [...fixture<any[]>("discussions"), discussionOf("d-new", note(900, 8, "alice", LATER))],
    });
    expect(events.length).toBeGreaterThan(0);
    const tracked = JSON.stringify(h.store.state);
    expect(tracked).toContain("900");
    expect(tracked).not.toContain("note 900");
  });
});
