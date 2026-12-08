import { describe, expect, it } from "vitest";
import { HEAD, createHarness, fixture, makeConnection, mrRoutes } from "../../test/helpers/gitlab-manager-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";
const MR_PUT = /\/projects\/3\/merge_requests\/12\/merge$/;

function setup(opts: { mr?: any; routes?: any[]; connection?: any } = {}) {
  const h = createHarness({
    routes: [...(opts.routes ?? []), ...mrRoutes({ mr: opts.mr })],
    connection: opts.connection,
  });
  h.seedConnection();
  return h;
}

const snapshot = (h: ReturnType<typeof setup>) => h.manager.getPullRequestActionSnapshot(KEY, { fresh: true });

describe("GitLabManager PR action snapshot", () => {
  it("builds a GitLab snapshot with readiness, checks and the supported actions for a non-author reviewer", async () => {
    const h = setup();
    const snap = await snapshot(h);
    expect(snap).toMatchObject({
      provider: "gitlab",
      prKey: KEY,
      connectionId: "c1",
      repository: "group/sub/project",
      number: 12,
      state: "open",
      isDraft: false,
      autoMerge: false,
      source: { branch: "feature/x", sha: HEAD },
      target: { branch: "main", sha: "c".repeat(40) },
      mergeReadiness: { state: "ready" },
    });
    expect(snap.supportedActions).toEqual(
      expect.arrayContaining(["approve", "merge", "enable_auto_merge", "set_draft", "close"]),
    );
    expect(snap.supportedActions).not.toContain("reopen");
    expect(snap.checks.total).toBeGreaterThan(0);
  });

  it("does not offer approve to the author", async () => {
    const h = setup({ connection: makeConnection({ currentUserId: "5", currentUserLogin: "john" }) });
    expect((await snapshot(h)).supportedActions).not.toContain("approve");
  });

  it("reports a locked MR as open with a pending readiness and no actions", async () => {
    const h = setup({ mr: { ...fixture<any>("merge-request"), state: "locked" } });
    const snap = await snapshot(h);
    expect(snap.state).toBe("open");
    expect(snap.mergeReadiness.state).toBe("pending");
    expect(snap.supportedActions).toEqual([]);
  });

  it("offers only reopen on a closed MR", async () => {
    const h = setup({ mr: { ...fixture<any>("merge-request"), state: "closed" } });
    expect((await snapshot(h)).supportedActions).toEqual(["reopen"]);
  });

  it("refuses an unknown MR state instead of guessing", async () => {
    const h = setup({ mr: { ...fixture<any>("merge-request"), state: "weird" } });
    await expect(snapshot(h)).rejects.toThrow(/unsupported merge request state/);
  });
});

describe("GitLabManager.executePullRequestAction", () => {
  it("refuses when the MR changed since the preview, before any write", async () => {
    const h = setup();
    const expected = await snapshot(h);
    await expect(
      h.manager.executePullRequestAction({
        prKey: KEY,
        action: "approve",
        expectedSnapshot: { ...expected, title: "Other" },
      }),
    ).rejects.toThrow(/changed since the action was proposed/);
    expect(h.stub.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("approves with the expected SHA and maps 409 to a stale-head message", async () => {
    const ok = setup({ routes: [{ method: "POST", match: /\/approve$/, respond: { status: 201, json: {} } }] });
    const outcome = await ok.manager.executePullRequestAction({
      prKey: KEY,
      action: "approve",
      expectedSnapshot: await snapshot(ok),
    });
    expect(ok.stub.callsTo(/\/approve$/, "POST")[0].body).toEqual({ sha: HEAD });
    expect(outcome).toMatchObject({ provider: "gitlab", action: "approve" });

    const stale = setup({
      routes: [
        { method: "POST", match: /\/approve$/, respond: { status: 409, json: { message: "SHA does not match" } } },
      ],
    });
    await expect(
      stale.manager.executePullRequestAction({
        prKey: KEY,
        action: "approve",
        expectedSnapshot: await snapshot(stale),
      }),
    ).rejects.toThrow(/head moved/);
  });

  it("merges with sha and squash, and is completed only when GitLab says merged", async () => {
    const merged = setup({ routes: [{ method: "PUT", match: MR_PUT, respond: { json: { state: "merged" } } }] });
    const done = await merged.manager.executePullRequestAction({
      prKey: KEY,
      action: "merge",
      options: { mergeMethod: "squash" },
      expectedSnapshot: await snapshot(merged),
    });
    expect(merged.stub.callsTo(MR_PUT, "PUT")[0].body).toMatchObject({ sha: HEAD, squash: true });
    expect(done.status).toBe("completed");

    // GitLab answered but the MR is still open on re-read: accepted, not completed.
    const pending = setup({ routes: [{ method: "PUT", match: MR_PUT, respond: { json: { state: "opened" } } }] });
    const accepted = await pending.manager.executePullRequestAction({
      prKey: KEY,
      action: "merge",
      expectedSnapshot: await snapshot(pending),
    });
    expect(accepted.status).toBe("accepted");
    expect(accepted.message).toMatch(/not confirmed/);
  });

  it("maps 405 to the merge-train hint and 422 to a state message, by status and not by text", async () => {
    const train = setup({
      routes: [{ method: "PUT", match: MR_PUT, respond: { status: 405, json: { message: "Method Not Allowed" } } }],
    });
    await expect(
      train.manager.executePullRequestAction({ prKey: KEY, action: "merge", expectedSnapshot: await snapshot(train) }),
    ).rejects.toThrow(/auto-merge/);
    const bad = setup({ routes: [{ method: "PUT", match: MR_PUT, respond: { status: 422, json: { message: "x" } } }] });
    await expect(
      bad.manager.executePullRequestAction({ prKey: KEY, action: "merge", expectedSnapshot: await snapshot(bad) }),
    ).rejects.toThrow(/cannot perform this action/);
  });

  it("enables auto-merge with the parameter the server version knows", async () => {
    for (const [param, caps] of [
      ["auto_merge", { autoMergeParam: "auto_merge" }],
      ["merge_when_pipeline_succeeds", { autoMergeParam: "merge_when_pipeline_succeeds" }],
    ] as const) {
      const h = setup({
        routes: [
          { method: "PUT", match: MR_PUT, respond: { json: { merge_when_pipeline_succeeds: true, state: "opened" } } },
        ],
        connection: makeConnection({
          capabilities: { requestChanges: "yes", cancelAutoMerge: "legacy", approvalState: "no", ...caps },
        }),
      });
      const out = await h.manager.executePullRequestAction({
        prKey: KEY,
        action: "enable_auto_merge",
        expectedSnapshot: await snapshot(h),
      });
      expect(h.stub.callsTo(MR_PUT, "PUT")[0].body).toMatchObject({ [param]: true, sha: HEAD });
      expect(out.status).toBe("completed");
    }
  });

  it("cancels auto-merge on the endpoint matching the server version", async () => {
    const auto = { ...fixture<any>("merge-request"), merge_when_pipeline_succeeds: true };
    for (const [variant, path] of [
      ["legacy", /cancel_merge_when_pipeline_succeeds$/],
      ["cancel_auto_merge", /\/cancel_auto_merge$/],
    ] as const) {
      const h = setup({
        mr: auto,
        routes: [
          { method: "POST", match: /\/cancel_(auto_merge|merge_when_pipeline_succeeds)$/, respond: { json: {} } },
        ],
        connection: makeConnection({
          capabilities: {
            requestChanges: "yes",
            autoMergeParam: "auto_merge",
            cancelAutoMerge: variant,
            approvalState: "no",
          },
        }),
      });
      const snap = await snapshot(h);
      expect(snap.supportedActions).toContain("disable_auto_merge");
      await h.manager.executePullRequestAction({ prKey: KEY, action: "disable_auto_merge", expectedSnapshot: snap });
      expect(h.stub.callsTo(path, "POST")).toHaveLength(1);
    }
  });

  it("falls back to the legacy parameters when the connection has no capabilities yet", async () => {
    const h = setup({
      routes: [{ method: "PUT", match: MR_PUT, respond: { json: { merge_when_pipeline_succeeds: true } } }],
      connection: makeConnection({ capabilities: undefined }),
    });
    await h.manager.executePullRequestAction({
      prKey: KEY,
      action: "enable_auto_merge",
      expectedSnapshot: await snapshot(h),
    });
    expect(h.stub.callsTo(MR_PUT, "PUT")[0].body).toMatchObject({ merge_when_pipeline_succeeds: true });
  });

  it("toggles draft through the title and confirms by reading draft back", async () => {
    const h = setup({
      routes: [
        {
          method: "PUT",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: { json: { ...fixture<any>("merge-request"), title: "Draft: Add feature", draft: true } },
        },
      ],
    });
    const out = await h.manager.executePullRequestAction({
      prKey: KEY,
      action: "set_draft",
      expectedSnapshot: await snapshot(h),
    });
    expect(h.stub.callsTo(/merge_requests\/12$/, "PUT")[0].body).toMatchObject({ title: "Draft: Add feature" });
    expect(out.status).toBe("completed");
  });

  it("refuses the draft toggle when the title changed between preview and write", async () => {
    let reads = 0;
    const h = setup({
      routes: [
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: () => {
            reads += 1;
            // Preview and the fingerprint check see the original; the re-read right before the write sees a rename.
            return {
              json: { ...fixture<any>("merge-request"), title: reads >= 3 ? "Renamed meanwhile" : "Add feature" },
            };
          },
        },
      ],
    });
    const expected = await snapshot(h);
    await expect(
      h.manager.executePullRequestAction({ prKey: KEY, action: "set_draft", expectedSnapshot: expected }),
    ).rejects.toThrow(/title or draft state changed/);
    expect(h.stub.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("strips every draft prefix when marking ready", async () => {
    const draft = { ...fixture<any>("merge-request"), title: "(Draft) Add feature", draft: true };
    const h = setup({
      mr: draft,
      routes: [
        {
          method: "PUT",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: { json: { ...draft, title: "Add feature", draft: false } },
        },
      ],
    });
    const snap = await snapshot(h);
    expect(snap.supportedActions).toContain("set_ready");
    await h.manager.executePullRequestAction({ prKey: KEY, action: "set_ready", expectedSnapshot: snap });
    expect(h.stub.callsTo(/merge_requests\/12$/, "PUT")[0].body).toMatchObject({ title: "Add feature" });
  });

  it("closes and reopens through state_event", async () => {
    const h = setup({
      routes: [{ method: "PUT", match: /\/projects\/3\/merge_requests\/12$/, respond: { json: { state: "closed" } } }],
    });
    const out = await h.manager.executePullRequestAction({
      prKey: KEY,
      action: "close",
      expectedSnapshot: await snapshot(h),
    });
    expect(h.stub.callsTo(/merge_requests\/12$/, "PUT")[0].body).toMatchObject({ state_event: "close" });
    expect(out.status).toBe("completed");
  });

  it("refuses the rebase merge method up front and an action the snapshot does not offer", async () => {
    const h = setup();
    const expected = await snapshot(h);
    const before = h.stub.calls.length;
    await expect(
      h.manager.executePullRequestAction({
        prKey: KEY,
        action: "merge",
        options: { mergeMethod: "rebase" },
        expectedSnapshot: expected,
      }),
    ).rejects.toThrow(/project's settings/);
    await expect(
      h.manager.executePullRequestAction({ prKey: KEY, action: "reopen", expectedSnapshot: expected }),
    ).rejects.toThrow(/does not support the reopen action/);
    expect(h.stub.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(h.stub.calls.length).toBeGreaterThanOrEqual(before);
  });

  it("refuses a caller from another profile before touching GitLab", async () => {
    const h = setup();
    await expect(
      snapshot(h).then((s) =>
        h.manager.executePullRequestAction({
          prKey: KEY,
          action: "approve",
          expectedSnapshot: s,
          callerProfileId: "other",
        }),
      ),
    ).rejects.toThrow(/Cross-profile refused/);
  });
});
