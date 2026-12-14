import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, fixture, makeConnection, mrRoutes } from "../../test/helpers/gitlab-manager-harness.js";
import { createReviewBridgeStore } from "./review-bridge-store.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";
const MR = /\/projects\/3\/merge_requests\/12/;
const DRAFT_NOTES = new RegExp(`${MR.source}/draft_notes(\\?.*)?$`);
const BULK = new RegExp(`${MR.source}/draft_notes/bulk_publish$`);
const DISCUSSIONS_POST = new RegExp(`${MR.source}/discussions$`);
const APPROVE = new RegExp(`${MR.source}/approve$`);
const HEAD = "a".repeat(40);
const BASE = "c".repeat(40);

const anchorAt = (line: number, overrides: Record<string, unknown> = {}) => ({
  v: 2,
  provider: "gitlab",
  baseSha: BASE,
  startSha: BASE,
  headSha: HEAD,
  oldPath: "src/a.ts",
  newPath: "src/a.ts",
  newLine: line,
  side: "right",
  ...overrides,
});

const roots: string[] = [];
const stores: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function openStore(root?: string) {
  const dir = root ?? (await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gitlab-publish-")));
  if (!root) roots.push(dir);
  const store = await createReviewBridgeStore(dir);
  stores.push(store);
  return { store, dir };
}

async function setup(
  opts: { routes?: any[]; store?: Awaited<ReturnType<typeof openStore>>["store"]; serverVersion?: string } = {},
) {
  const h = createHarness({
    routes: [...(opts.routes ?? []), ...mrRoutes()],
    ...(opts.serverVersion ? { connection: makeConnection({ server: { version: opts.serverVersion } }) } : {}),
  });
  h.seedConnection();
  const { store, dir } = opts.store ? { store: opts.store, dir: "" } : await openStore();
  (h.manager as any).reviewBridgeStore = store;
  await store.syncPullRequest({
    provider: "gitlab",
    prKey: KEY,
    connectionId: "c1",
    repository: { id: "3", name: "group/sub/project" },
    pullRequest: {
      id: 12,
      title: "MR",
      status: "opened",
      sourceRefName: "refs/heads/f",
      targetRefName: "refs/heads/main",
    },
    role: "reviewer",
    threads: [],
  } as never);
  h.stub.prepend({ method: "GET", match: /\/api\/v4\/user$/, respond: { json: fixture("user") } });
  return { h, store, dir };
}

async function queue(store: any, body: string, extra: Record<string, unknown> = {}) {
  await store.createDraftComment({ prKey: KEY, body, autoQueue: true, ...extra });
}
const queueInline = (store: any, body: string, line: number, anchor: unknown = anchorAt(line)) =>
  queue(store, body, { filePath: "src/a.ts", lineNumber: line, lineSide: "new", anchor });

const queued = async (store: any) => (store.getPullRequestContext(KEY).syncQueue as any[]).length;
const journal = (store: any) => store.listPublishOperations(KEY) as any[];
const publish = (h: any) => h.manager.publishReviewDrafts({ action: "queued", prKey: KEY, callerProfileId: "p1" });
const submit = (h: any, over: Record<string, unknown> = {}) =>
  h.manager.publishReviewDrafts({
    action: "submit",
    prKey: KEY,
    callerProfileId: "p1",
    decision: "none",
    expectedSha: HEAD,
    ...over,
  });

describe("Publish only / Push & publish (per-item receipts)", () => {
  it("keeps an uncertain review draft blocked across repeated Publish only retries", async () => {
    const body = "A review draft with an unknown send result";
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DRAFT_NOTES,
          respond: () => {
            throw new Error("connection closed after sending");
          },
        },
        { method: "GET", match: DRAFT_NOTES, respond: { json: [{ id: 8, note: body }] } },
      ],
    });
    await queue(store, body);
    const first = await submit(h);
    expect(first.items[0].state).toBe("verify-on-gitlab");
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = await publish(h);
      expect(retry.items[0]).toMatchObject({
        state: "verify-on-gitlab",
        message: expect.stringContaining("matching draft note"),
      });
    }
    expect(h.stub.callsTo(DRAFT_NOTES, "POST")).toHaveLength(1);
    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(0);
    expect(await queued(store)).toBe(1);
  });

  it("keeps a claim interrupted after journalling the send when GitLab returns a partial discussion list", async () => {
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DISCUSSIONS_POST,
          respond: () => {
            throw new Error("lost answer");
          },
        },
      ],
    });
    await queue(store, "Could have reached GitLab");
    await publish(h);
    const record = journal(store)[0];
    await store.savePublishOperation({
      ...record,
      state: "running",
      items: [{ ...record.items[0], state: "pending" }],
    });
    h.stub.prepend({
      method: "GET",
      match: new RegExp(`${MR.source}/discussions`),
      respond: { headers: { "x-next-page": "2" }, json: [] },
    });
    const retry = await publish(h);
    expect(retry.items[0]).toMatchObject({
      state: "verify-on-gitlab",
      message: expect.stringContaining("did not return every discussion"),
    });
    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(1);
  });

  it("sends every queued draft separately and journals a receipt with the remote ids", async () => {
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DISCUSSIONS_POST,
          respond: (call: any) => ({
            status: 201,
            json: {
              id: `disc-${(call.body as any).body.length}`,
              notes: [{ id: 500 + (call.body as any).body.length }],
            },
          }),
        },
      ],
    });
    await queue(store, "General remark");
    await queueInline(store, "Inline remark", 5);

    const result = await publish(h);

    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(2);
    expect(result.published).toHaveLength(2);
    expect(result.failed).toEqual([]);
    const items = journal(store)[0].items;
    expect(items.map((i: any) => [i.kind, i.state])).toEqual([
      ["general", "published"],
      ["inline", "published"],
    ]);
    expect(items[0]).toMatchObject({ discussionId: "disc-14", noteId: "514" });
    expect(items[0].url).toBe("https://gitlab.example.com/group/sub/project/-/merge_requests/12#note_514");
    // The inline one carries a position pinned to the current diff refs.
    const inlineBody = h.stub.callsTo(DISCUSSIONS_POST, "POST")[1].body as any;
    expect(inlineBody.position).toMatchObject({ base_sha: BASE, head_sha: HEAD, new_path: "src/a.ts", new_line: 5 });
    // Sent and journalled: nothing stays queued.
    expect(await queued(store)).toBe(0);
  });

  it("does not send an inline draft whose pinned diff is no longer the current one", async () => {
    const { h, store } = await setup();
    await queueInline(store, "Stale anchor", 5, anchorAt(5, { headSha: "b".repeat(40) }));

    const result = await publish(h);

    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(0);
    expect(result.failed[0]).toMatchObject({ state: "needs-anchor" });
    expect(journal(store)[0].items[0].state).toBe("needs-anchor");
    // It stays queued, untouched: never silently re-anchored.
    expect(await queued(store)).toBe(1);
  });

  it("does not send an inline draft that has no GitLab anchor at all", async () => {
    const { h, store } = await setup();
    await queue(store, "Legacy inline", { filePath: "src/a.ts", lineNumber: 5, lineSide: "new" } as never);
    const result = await publish(h);
    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(0);
    expect(result.failed[0].state).toBe("needs-anchor");
  });

  it("a lost answer is never retried: verify-on-gitlab with a link, and the retry only looks for the note first", async () => {
    let attempts = 0;
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DISCUSSIONS_POST,
          respond: () => {
            attempts += 1;
            throw new Error("socket hang up");
          },
        },
      ],
    });
    await queue(store, "Maybe delivered");

    const first = await publish(h);
    expect(attempts).toBe(1);
    expect(first.failed[0]).toMatchObject({
      state: "verify-on-gitlab",
      url: expect.stringContaining("/merge_requests/12"),
    });
    expect(journal(store)[0].items[0].sentAt).toBeTruthy();

    // Retry: GitLab has a note of ours with the same body, posted after the send time → a hint, nothing is sent.
    h.stub.prepend({
      method: "GET",
      match: new RegExp(`${MR.source}/discussions`),
      respond: {
        json: [
          {
            id: "found-1",
            notes: [
              {
                id: 777,
                body: "Maybe delivered",
                system: false,
                author: { id: 42 },
                created_at: "2026-12-07T10:00:05.000Z",
              },
            ],
          },
        ],
      },
    });
    const second = await publish(h);
    expect(attempts).toBe(1);
    expect(second.failed[0]).toMatchObject({ state: "verify-on-gitlab", url: expect.stringContaining("#note_777") });
    expect(await queued(store)).toBe(1);
  });

  it("a retry that finds nothing on GitLab sends the comment", async () => {
    let fail = true;
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DISCUSSIONS_POST,
          respond: () => {
            if (fail) throw new Error("ETIMEDOUT");
            return { status: 201, json: { id: "d9", notes: [{ id: 9 }] } };
          },
        },
      ],
    });
    await queue(store, "Not delivered");
    await publish(h);
    fail = false;
    h.stub.prepend({ method: "GET", match: new RegExp(`${MR.source}/discussions`), respond: { json: [] } });
    const retry = await publish(h);
    expect(retry.published).toHaveLength(1);
    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(2);
  });

  it("a definite refusal (4xx) is a failure, not 'verify on GitLab'", async () => {
    const { h, store } = await setup({
      routes: [
        { method: "POST", match: DISCUSSIONS_POST, respond: { status: 400, json: { message: "400 Bad request" } } },
      ],
    });
    await queue(store, "Refused");
    const result = await publish(h);
    expect(result.failed[0].state).toBe("failed");
  });

  it("refuses a connection of another profile before reading anything", async () => {
    const { h } = await setup();
    await expect(
      h.manager.publishReviewDrafts({ action: "queued", prKey: KEY, callerProfileId: "other" }),
    ).rejects.toThrow(/Cross-profile/);
    expect(h.stub.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });
});

describe("Send as review", () => {
  const draftNoteRoutes = (state: { next: number; pending: any[]; bulk?: any }) => [
    {
      method: "POST",
      match: DRAFT_NOTES,
      respond: (call: any) => {
        const id = state.next++;
        state.pending.push({ id, note: (call.body as any).note });
        return { status: 201, json: { id } };
      },
    },
    { method: "GET", match: DRAFT_NOTES, respond: () => ({ json: state.pending }) },
    {
      method: "POST",
      match: BULK,
      respond: (call: any) => {
        if (state.bulk) return state.bulk(call);
        state.pending = state.pending.filter((d) => !(call.body as any).ids.includes(d.id));
        return { status: 204 };
      },
    },
  ];

  it("creates draft notes, publishes exactly our ids (foreign pending drafts stay), and journals every step", async () => {
    const state = { next: 901, pending: [{ id: 77, note: "typed on the web" }] as any[] };
    // 19.7+ is the version that is known to honour `ids`; older servers refuse (next tests).
    const { h, store } = await setup({ routes: draftNoteRoutes(state), serverVersion: "19.7.0" });
    await queue(store, "First");
    await queueInline(store, "Second", 5);

    const result = await submit(h, { note: "Summary" });

    const bulk = h.stub.callsTo(BULK, "POST");
    expect(bulk).toHaveLength(1);
    expect(bulk[0].body).toEqual({ ids: [901, 902], note: "Summary" });
    // Inline draft notes carry the head commit the position was made on (docs: `commit_id`).
    const inlineDraft = h.stub.callsTo(DRAFT_NOTES, "POST")[1].body as any;
    expect(inlineDraft.commit_id).toBe(HEAD);
    expect((h.stub.callsTo(DRAFT_NOTES, "POST")[0].body as any).commit_id).toBeUndefined();
    expect(state.pending.map((d) => d.id)).toEqual([77]); // the foreign draft note was not published
    expect(result).toMatchObject({ kind: "send-as-review", state: "done", bulk: { state: "published" } });
    expect(result.items.map((i: any) => [i.state, i.draftNoteId])).toEqual([
      ["published", 901],
      ["published", 902],
    ]);
    expect(h.stub.callsTo(APPROVE)).toHaveLength(0);
    expect(await queued(store)).toBe(0);
    expect(journal(store)[0]).toMatchObject({ decision: "none", expectedSha: HEAD, state: "done" });
  });

  it("refuses to publish when one of our draft notes is gone from GitLab", async () => {
    const state = { next: 901, pending: [] as any[] };
    const { h, store } = await setup({ routes: draftNoteRoutes(state) });
    await queue(store, "First");
    h.stub.prepend({ method: "GET", match: DRAFT_NOTES, respond: { json: [] } }); // deleted on the web meanwhile

    const result = await submit(h);
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
    expect(result).toMatchObject({ state: "needs-attention", bulk: { state: "failed" } });
  });

  it("publishes nothing on top of a comment that could not become a draft note, and offers the rest for discard", async () => {
    const state = { next: 901, pending: [] as any[] };
    let creates = 0;
    const routes = draftNoteRoutes(state);
    routes[0].respond = (call: any) => {
      creates += 1;
      if (creates === 2) return { status: 422, json: { message: "invalid" } };
      const id = state.next++;
      state.pending.push({ id, note: call.body.note });
      return { status: 201, json: { id } };
    };
    const { h, store } = await setup({ routes });
    await queue(store, "First");
    await queue(store, "Second");

    const result = await submit(h);
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
    expect(result.state).toBe("needs-attention");
    expect(result.items.map((i: any) => i.state).sort()).toEqual(["draft-created", "failed"]);

    // A second review is refused while draft notes of the first one still exist.
    await expect(submit(h)).rejects.toThrow(/Finish or discard/);

    // Discard deletes OUR draft note only.
    state.pending.push({ id: 77, note: "foreign" });
    h.stub.on({
      method: "DELETE",
      match: new RegExp(`${MR.source}/draft_notes/\\d+$`),
      respond: (call: any) => {
        const id = Number(call.url.split("/").pop());
        state.pending = state.pending.filter((d) => d.id !== id);
        return { status: 204 };
      },
    });
    const opId = journal(store)[0].operationId;
    const discarded = await h.manager.publishReviewDrafts({ action: "discard", prKey: KEY, operationId: opId });
    expect(discarded.state).toBe("done");
    expect(h.stub.callsTo(/\/draft_notes\/\d+$/, "DELETE")).toHaveLength(1);
    expect(state.pending.map((d) => d.id)).toEqual([77]);
  });

  describe("with one comment that could not become a draft note", () => {
    async function partiallyFailed() {
      const state = { next: 901, pending: [] as any[] };
      let creates = 0;
      const routes = draftNoteRoutes(state);
      routes[0].respond = (call: any) => {
        creates += 1;
        if (creates === 2) return { status: 422, json: { message: "invalid" } };
        const id = state.next++;
        state.pending.push({ id, note: call.body.note });
        return { status: 201, json: { id } };
      };
      const ctx = await setup({ routes, serverVersion: "19.7.0" });
      await queueInline(ctx.store, "First inline", 5);
      await queue(ctx.store, "Second");
      const first = await submit(ctx.h);
      expect(first.state).toBe("needs-attention");
      return { ...ctx, state, opId: journal(ctx.store)[0].operationId as string };
    }

    it("finish goes on without the failed comment: it publishes the draft notes that exist", async () => {
      const { h, store, state, opId } = await partiallyFailed();
      const result = await h.manager.publishReviewDrafts({ action: "finish", prKey: KEY, operationId: opId });
      expect(h.stub.callsTo(BULK, "POST")).toHaveLength(1);
      expect(h.stub.callsTo(BULK, "POST")[0].body).toEqual({ ids: [901] });
      expect(state.pending).toEqual([]);
      expect(result).toMatchObject({ state: "done", bulk: { state: "published" } });
      // The comment that failed is reported and is still a local draft, never lost.
      expect(result.failed.map((f: any) => f.commentKey)).toHaveLength(1);
      expect(store.getPullRequestContext(KEY)!.drafts.map((d: any) => d.body)).toEqual(["Second"]);
    });

    it("discard puts the comments of the deleted draft notes back as local drafts first", async () => {
      const { h, store, state, opId } = await partiallyFailed();
      h.stub.on({
        method: "DELETE",
        match: new RegExp(`${MR.source}/draft_notes/\\d+$`),
        respond: (call: any) => {
          const id = Number(call.url.split("/").pop());
          state.pending = state.pending.filter((d) => d.id !== id);
          return { status: 204 };
        },
      });
      const result = await h.manager.publishReviewDrafts({ action: "discard", prKey: KEY, operationId: opId });
      expect(result.state).toBe("done");
      expect(state.pending).toEqual([]);
      const drafts = store.getPullRequestContext(KEY)!.drafts;
      expect(drafts.map((d: any) => d.body).sort()).toEqual(["First inline", "Second"]);
      // The inline one is restored with its location and anchor, ready to be queued again.
      const inline = store.getPullRequestContext(KEY)!.comments.find((c: any) => c.payload?.filePath === "src/a.ts");
      expect(inline!.payload).toMatchObject({ filePath: "src/a.ts", lineNumber: 5, anchor: { v: 2, newLine: 5 } });
    });

    it("discard keeps the draft note on GitLab when the comment could not be restored", async () => {
      const { h, store, opId } = await partiallyFailed();
      (store as any).createDraftComment = async () => {
        throw new Error("boom");
      };
      await expect(h.manager.publishReviewDrafts({ action: "discard", prKey: KEY, operationId: opId })).rejects.toThrow(
        /could not be deleted|could not restore/,
      );
      expect(h.stub.callsTo(/\/draft_notes\/\d+$/, "DELETE")).toHaveLength(0);
    });
  });

  it("a crash after the draft notes were created is recoverable after a restart: finish publishes them, nothing is deleted automatically", async () => {
    const state = {
      next: 901,
      pending: [] as any[],
      bulk: () => {
        throw new Error("socket hang up");
      },
    };
    const first = await setup({ routes: draftNoteRoutes(state) });
    await queue(first.store, "First");

    const result = await submit(first.h);
    expect(result).toMatchObject({ state: "needs-attention", bulk: { state: "verify-on-gitlab" } });
    const dir = first.dir;
    await first.store.close();

    // App restart: the journalled operation is still there with the draft note ids and the chosen decision.
    const reopened = await openStore(dir);
    expect(await reopened.store.recoverInterruptedPublishes()).toBe(0);
    const [op] = journal(reopened.store);
    expect(op).toMatchObject({ kind: "send-as-review", state: "needs-attention", expectedSha: HEAD });
    expect(op.items[0]).toMatchObject({ state: "draft-created", draftNoteId: 901 });

    state.bulk = undefined as never; // GitLab never published: the draft note is still pending
    const second = await setup({ routes: draftNoteRoutes(state), store: reopened.store });
    const finished = await second.h.manager.publishReviewDrafts({
      action: "finish",
      prKey: KEY,
      operationId: op.operationId,
    });
    expect(second.h.stub.callsTo(BULK, "POST")[0].body).toEqual({ ids: [901] });
    expect(finished.state).toBe("done");
    expect(second.h.stub.callsTo(/\/draft_notes\/\d+$/, "DELETE")).toHaveLength(0);
  });

  it("finish refuses to guess when our draft notes vanished after a lost bulk answer", async () => {
    const state = {
      next: 901,
      pending: [] as any[],
      bulk: () => {
        throw new Error("socket hang up");
      },
    };
    const { h, store } = await setup({ routes: draftNoteRoutes(state) });
    await queue(store, "First");
    await submit(h);
    state.pending = []; // GitLab did publish them
    const [op] = journal(store);
    await expect(
      h.manager.publishReviewDrafts({ action: "finish", prKey: KEY, operationId: op.operationId }),
    ).rejects.toThrow(/probably published/);
    expect(h.stub.callsTo(BULK, "POST")).toHaveLength(1);
  });

  it("approve is a separate step: its failure keeps the published comments and is retried without repeating the publication", async () => {
    const state = { next: 901, pending: [] as any[] };
    let approveStatus = 409;
    const { h, store } = await setup({
      routes: [
        ...draftNoteRoutes(state),
        {
          method: "POST",
          match: APPROVE,
          respond: () =>
            approveStatus === 409
              ? { status: 409, json: { message: "SHA does not match HEAD of source branch" } }
              : { status: 201, json: {} },
        },
      ],
    });
    await queue(store, "First");

    const result = await submit(h, { decision: "approve" });
    expect(result.bulk).toMatchObject({ state: "published" });
    expect(result.approve).toMatchObject({ state: "failed" });
    expect(result.approve!.message).toMatch(/changed since you reviewed/);
    expect(h.stub.callsTo(APPROVE, "POST")[0].body).toEqual({ sha: HEAD });

    approveStatus = 201;
    const [op] = journal(store);
    const retried = await h.manager.publishReviewDrafts({ action: "finish", prKey: KEY, operationId: op.operationId });
    expect(retried).toMatchObject({ state: "done", approve: { state: "done" } });
    expect(h.stub.callsTo(BULK, "POST")).toHaveLength(1); // the publication was not repeated
  });

  it("refuses a decision for a head that moved, before creating anything", async () => {
    const state = { next: 901, pending: [] as any[] };
    const { h, store } = await setup({ routes: draftNoteRoutes(state) });
    await queue(store, "First");
    await expect(submit(h, { decision: "approve", expectedSha: "d".repeat(40) })).rejects.toThrow(
      /changed since you reviewed/,
    );
    expect(h.stub.callsTo(DRAFT_NOTES, "POST")).toHaveLength(0);
    expect(await queued(store)).toBe(1);
  });

  it("request changes without comments refuses while the user has other pending draft notes", async () => {
    const state = { next: 901, pending: [{ id: 77, note: "foreign" }] as any[] };
    const { h } = await setup({ routes: draftNoteRoutes(state) });
    const result = await submit(h, { decision: "request_changes" });
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
    expect(result.bulk).toMatchObject({ state: "failed" });
  });

  it("a note-only review never calls bulk_publish without ids while the user has web drafts pending", async () => {
    const state = { next: 901, pending: [{ id: 77, note: "typed on the web" }] as any[] };
    const { h } = await setup({ routes: draftNoteRoutes(state), serverVersion: "19.7.0" });
    const result = await submit(h, { decision: "approve", note: "Looks good" });
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
    expect(h.stub.callsTo(APPROVE)).toHaveLength(0);
    expect(result).toMatchObject({ state: "needs-attention", bulk: { state: "failed" } });
    expect(state.pending.map((d) => d.id)).toEqual([77]);
  });

  it("a note-only review with no foreign drafts still publishes its summary", async () => {
    const state = { next: 901, pending: [] as any[], bulk: () => ({ status: 204 }) };
    const { h } = await setup({ routes: draftNoteRoutes(state) });
    const result = await submit(h, { decision: "none", note: "Summary only" });
    expect(h.stub.callsTo(BULK, "POST")[0].body).toEqual({ note: "Summary only" });
    expect(result).toMatchObject({ state: "done", bulk: { state: "published" } });
  });

  it("refuses to publish on a server not known to honour ids while a foreign draft is pending; our draft notes stay for finish/discard", async () => {
    const state = { next: 901, pending: [{ id: 77, note: "typed on the web" }] as any[] };
    const { h, store } = await setup({ routes: draftNoteRoutes(state), serverVersion: "18.1.1" });
    await queue(store, "First");
    const result = await submit(h);
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
    expect(result).toMatchObject({ state: "needs-attention", bulk: { state: "failed" } });
    expect(result.items[0]).toMatchObject({ state: "draft-created", draftNoteId: 901 });
    expect(state.pending.map((d) => d.id)).toEqual([77, 901]);
  });

  it("an unknown server version is treated like an old one", async () => {
    const state = { next: 901, pending: [{ id: 77, note: "typed on the web" }] as any[] };
    const { h, store } = await setup({ routes: draftNoteRoutes(state), serverVersion: "unknown" });
    await queue(store, "First");
    await submit(h);
    expect(h.stub.callsTo(BULK)).toHaveLength(0);
  });

  it("an approve refused with 401 is worded neutrally (token or not-allowed), not 'you are the author'", async () => {
    const state = { next: 901, pending: [] as any[] };
    const { h, store } = await setup({
      routes: [
        ...draftNoteRoutes(state),
        { method: "POST", match: APPROVE, respond: { status: 401, json: { message: "401 Unauthorized" } } },
      ],
    });
    await queue(store, "First");
    const result = await submit(h, { decision: "approve" });
    expect(result.approve!.message).toMatch(/token may be invalid or expired/);
    expect(result.approve!.message).toMatch(/or GitLab does not allow/);
  });

  it("an inline draft anchored to the version GitLab has not yet replaced is not sent while mr.sha is already newer", async () => {
    const newSha = "f".repeat(40);
    const mr = { ...fixture("merge-request"), sha: newSha }; // versions[0].head_commit_sha is still HEAD
    const { h, store } = await setup({
      routes: [{ method: "GET", match: /\/projects\/3\/merge_requests\/12(\?|$)/, respond: { json: mr } }],
    });
    await queueInline(store, "Stale-but-matching", 5);
    const result = await publish(h);
    expect(h.stub.callsTo(DISCUSSIONS_POST, "POST")).toHaveLength(0);
    expect(result.failed[0]).toMatchObject({ state: "needs-anchor" });
    expect(result.failed[0].error).toMatch(/not finished preparing/);
  });

  it("a request that is aborted by the timeout (AbortError) is verify-on-gitlab, never retried", async () => {
    let attempts = 0;
    const { h, store } = await setup({
      routes: [
        {
          method: "POST",
          match: DISCUSSIONS_POST,
          respond: () => {
            attempts += 1;
            const error = new Error("This operation was aborted");
            error.name = "AbortError";
            throw error;
          },
        },
      ],
    });
    await queue(store, "Maybe delivered");
    const first = await publish(h);
    expect(first.failed[0]).toMatchObject({ state: "verify-on-gitlab" });
    h.stub.prepend({ method: "GET", match: new RegExp(`${MR.source}/discussions`), respond: { json: [] } });
    await publish(h);
    expect(attempts).toBe(2); // the retry looked first, found nothing and only then re-sent
  });
});
