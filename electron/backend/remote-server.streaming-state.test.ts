import { describe, expect, test } from "vitest";
import {
  createRemoteTelemetry,
  drainTelemetryTransition,
  makeStateCoalescer,
  socketStallDecision,
  terminalBackpressureDecision,
} from "./remote-server.js";
import {
  withServer,
  connectWs,
  waitUntil,
  delay,
  framePayload,
  terminalFrames,
  type WsClient,
} from "../../test/helpers/remote-server-harness.js";

describe("terminal streaming — subscription routing + backpressure", () => {
  test("a large replay burst is exempt from the bound and does not trip a disconnect", async () => {
    await withServer("tok-bp2", async ({ port, runtime }) => {
      const big = "R".repeat(2_300_000);
      runtime._setReplay("ws1:a", big, 3);
      const c = connectWs(port, "tok-bp2", "bp2-aaaa");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"), 2500)).toBe(true);
      await delay(80);
      expect(c.closeCode()).toBeNull();
      const replayMsg = c.messages.find((m) => m.type === "terminal:replay");
      expect(framePayload(replayMsg!).data?.length).toBe(big.length);
      c.ws.close();
    });
  });

  test("subscribe sent immediately on open is not dropped while getInitialState is slow", async () => {
    // Regression (review F2): the message listener used to be attached only
    // AFTER `await runtime.getInitialState()`; a reconnecting client sends its
    // subscribe in the open handler, landing in that window and vanishing.
    await withServer(
      "tok-early",
      async ({ port, runtime }) => {
        runtime._setReplay("ws1:a", "EARLY-REPLAY", 4);
        const c = connectWs(port, "tok-early", "early-aaa");
        await c.opened;
        // Send during the server's 300 ms initial-state await.
        c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
        expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"), 2500)).toBe(true);
        expect(framePayload(c.messages.find((m) => m.type === "terminal:replay")!).data).toBe("EARLY-REPLAY");
        // Filtered mode took effect despite the early send.
        runtime._emit("terminal:data", { sessionId: "ws1:b", data: "other", seq: 1 });
        await delay(80);
        expect(terminalFrames(c).some((m) => framePayload(m).data === "other")).toBe(false);
        c.ws.close();
      },
      { initialStateDelayMs: 300 },
    );
  });

  test("legacy socket is never tripped by the backpressure bound (no heal path)", async () => {
    // Regression (review F5): a pre-rollout page has no subscribe/replay
    // mechanism — a 1013 close would leave a permanent output gap. Legacy
    // sockets keep the old eventually-delivered behaviour.
    await withServer("tok-legbp", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-legbp", "legbp-aaa");
      await c.opened;
      await delay(30);
      const huge = "x".repeat(2_300_000); // > 2 MiB — would trip a filtered socket
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: huge, seq: 1 });
      expect(
        await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data?.length === huge.length), 5000),
      ).toBe(true);
      expect(c.closeCode()).toBeNull();
      c.ws.close();
    });
  });

  test("a queued replay backlog does not make the next live frame trip congestion", async () => {
    // Review F4 end-to-end smoke: 12 MB replay + paused client + live frame →
    // no 1013 and replay→live ordering holds. NOTE: on loopback the kernel
    // absorbs the whole backlog (bufferedAmount stays 0), so the exempt
    // ACCOUNTING itself can't trip here either way — the deterministic proof
    // lives in the terminalBackpressureDecision unit tests below.
    await withServer("tok-bp3", async ({ port, runtime }) => {
      const big = "R".repeat(12_000_000); // far above the bound and loopback kernel buffers
      runtime._setReplay("ws1:a", big, 3);
      const c = connectWs(port, "tok-bp3", "bp3-aaaa");
      await c.opened;
      // Pause BEFORE subscribing: the client must not read a single byte of
      // the replay, otherwise loopback drains it instantly and the test can't
      // distinguish exempt accounting from an empty buffer. Sending still
      // works while paused (pause only stops the receive stream).
      c.ws.pause();
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(150); // let the server process the subscribe + queue the replay
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "LIVE-AFTER-BACKLOG", seq: 4 });
      await delay(150);
      expect(c.closeCode()).toBeNull(); // no 1013 despite the multi-MB backlog
      c.ws.resume();
      expect(
        await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "LIVE-AFTER-BACKLOG"), 5000),
      ).toBe(true);
      const frames = terminalFrames(c);
      const replayIdx = frames.findIndex((m) => m.type === "terminal:replay");
      const liveIdx = frames.findIndex((m) => framePayload(m).data === "LIVE-AFTER-BACKLOG");
      expect(replayIdx).toBeGreaterThanOrEqual(0);
      expect(liveIdx).toBeGreaterThan(replayIdx); // ordering held through the backlog
      c.ws.close();
    });
  });

  describe("terminalBackpressureDecision — memory-safety ceiling on existing backlog", () => {
    const MiB = 1024 * 1024;
    const CEILING = 48 * MiB;

    test("a large one-shot frame does not trip: the decision ignores frame size", () => {
      // Empty socket, nothing queued → live backlog 0 → never trips no matter how
      // big the frame about to be sent is. This is the whole 2.4.11 fix.
      expect(terminalBackpressureDecision(0, 0, CEILING).trip).toBe(false);
      // Even a backlog just under the ceiling passes — the frame's size is not
      // added in.
      expect(terminalBackpressureDecision(0, CEILING, CEILING).trip).toBe(false);
    });

    test("replay backlog alone is exempt and never trips", () => {
      // 12 MB of replay queued, nothing else: live backlog is 0.
      expect(terminalBackpressureDecision(12 * MiB, 12 * MiB, CEILING).trip).toBe(false);
    });

    test("an existing live backlog above the ceiling trips (hard memory bound)", () => {
      // 60 MB buffered of which only 0.5 MB is replay → ~59.5 MB live backlog.
      expect(terminalBackpressureDecision(0.5 * MiB, 60 * MiB, CEILING).trip).toBe(true);
    });

    test("live bytes are never credited as exempt: only queued replay counts", () => {
      // 50 MB buffered with just 1 MB of replay still queued → 49 MB live backlog,
      // over the 48 MB ceiling → trips.
      expect(terminalBackpressureDecision(1 * MiB, 50 * MiB, CEILING).trip).toBe(true);
    });

    test("exempt exceeding buffered (callback/OS skew) clamps to zero, never negative", () => {
      const d = terminalBackpressureDecision(5 * MiB, 1 * MiB, CEILING);
      expect(d.trip).toBe(false);
    });
  });

  describe("socketStallDecision — time-based slow-consumer detection", () => {
    const MiB = 1024 * 1024;
    const THRESHOLD = 2 * MiB;
    const GRACE = 10_000;

    test("a backlog below the watermark is healthy and clears the clock", () => {
      const d = socketStallDecision({
        liveBacklog: MiB,
        prevLiveBacklog: MiB,
        backlogSince: 5_000,
        now: 20_000,
        thresholdBytes: THRESHOLD,
        graceMs: GRACE,
      });
      expect(d).toEqual({ backlogSince: null, trip: false });
    });

    test("first crossing above the watermark starts the clock, does not trip", () => {
      const d = socketStallDecision({
        liveBacklog: 5 * MiB,
        prevLiveBacklog: 0,
        backlogSince: null,
        now: 1_000,
        thresholdBytes: THRESHOLD,
        graceMs: GRACE,
      });
      expect(d).toEqual({ backlogSince: 1_000, trip: false });
    });

    test("a shrinking backlog is draining — the clock resets, no trip", () => {
      const d = socketStallDecision({
        liveBacklog: 3 * MiB,
        prevLiveBacklog: 5 * MiB,
        backlogSince: 1_000,
        now: 30_000, // well past grace, but progress resets it
        thresholdBytes: THRESHOLD,
        graceMs: GRACE,
      });
      expect(d).toEqual({ backlogSince: 30_000, trip: false });
    });

    test("a non-draining backlog trips once the grace window elapses", () => {
      const before = socketStallDecision({
        liveBacklog: 5 * MiB,
        prevLiveBacklog: 5 * MiB,
        backlogSince: 1_000,
        now: 1_000 + GRACE - 1,
        thresholdBytes: THRESHOLD,
        graceMs: GRACE,
      });
      expect(before.trip).toBe(false);
      const after = socketStallDecision({
        liveBacklog: 5 * MiB,
        prevLiveBacklog: 5 * MiB,
        backlogSince: 1_000,
        now: 1_000 + GRACE,
        thresholdBytes: THRESHOLD,
        graceMs: GRACE,
      });
      expect(after).toEqual({ backlogSince: 1_000, trip: true });
    });
  });

  describe("drainTelemetryTransition — total time-to-drain, not just the final step", () => {
    test("first crossing stamps the entry time and records nothing yet", () => {
      const d = drainTelemetryTransition({ backlogEnteredAt: null, backloggedNow: true, now: 1_000 });
      expect(d).toEqual({ backlogEnteredAt: 1_000, drainMs: null });
    });

    test("still-backlogged ticks keep the ORIGINAL entry time (a shrink must not reset it)", () => {
      // This is the whole point of the fix: backlogSince resets on every shrink,
      // but the drain-time anchor must NOT — otherwise a stepwise drain reports
      // only the last step, not the end-to-end time (#16/#51).
      const d = drainTelemetryTransition({ backlogEnteredAt: 1_000, backloggedNow: true, now: 9_000 });
      expect(d).toEqual({ backlogEnteredAt: 1_000, drainMs: null });
    });

    test("clearing records the FULL first-crossing→cleared span and resets the anchor", () => {
      const d = drainTelemetryTransition({ backlogEnteredAt: 1_000, backloggedNow: false, now: 12_000 });
      expect(d).toEqual({ backlogEnteredAt: null, drainMs: 11_000 });
    });

    test("a stepwise drain reports total time, not the final step", () => {
      // Simulate the sweep across ticks: enters backlog at t=1000, shrinks (but
      // stays backlogged) at t=4000 and t=7000, clears at t=10000. The recorded
      // drain must be 9000 (10000-1000), NOT 3000 (the last shrink→clear step
      // that the old backlogSince-based code would have reported).
      let anchor: number | null = null;
      const ticks: { backloggedNow: boolean; now: number }[] = [
        { backloggedNow: true, now: 1_000 },
        { backloggedNow: true, now: 4_000 },
        { backloggedNow: true, now: 7_000 },
        { backloggedNow: false, now: 10_000 },
      ];
      let recorded: number | null = null;
      for (const t of ticks) {
        const d = drainTelemetryTransition({ backlogEnteredAt: anchor, ...t });
        anchor = d.backlogEnteredAt;
        if (d.drainMs !== null) recorded = d.drainMs;
      }
      expect(recorded).toBe(9_000);
      expect(anchor).toBeNull();
    });
  });

  describe("makeStateCoalescer — latest-wins state delivery", () => {
    test("a burst while one send is in flight delivers only the newest follow-up", () => {
      const sent: string[] = [];
      let release: (() => void) | null = null;
      const coalescer = makeStateCoalescer((data, onDrain) => {
        sent.push(data);
        release = onDrain; // hold the drain open to simulate a slow send
      });
      // First enqueue dispatches immediately (nothing in flight).
      expect(coalescer.enqueue("rev1")).toBe("dispatched");
      // While rev1 is "sending", a burst arrives: rev2 is queued, rev3..rev5
      // coalesce over it — none are sent, only the newest is retained.
      expect(coalescer.enqueue("rev2")).toBe("queued");
      expect(coalescer.enqueue("rev3")).toBe("coalesced");
      expect(coalescer.enqueue("rev4")).toBe("coalesced");
      expect(coalescer.enqueue("rev5")).toBe("coalesced");
      expect(sent).toEqual(["rev1"]); // still only the first frame on the wire
      // rev1 drains → the single newest pending (rev5) goes next; rev2..rev4 are
      // discarded, never serialized onto the socket.
      release!();
      expect(sent).toEqual(["rev1", "rev5"]);
      expect(coalescer.hasPending()).toBe(false);
    });

    test("sends made when idle each dispatch immediately", () => {
      const sent: string[] = [];
      const coalescer = makeStateCoalescer((data, onDrain) => {
        sent.push(data);
        onDrain(); // synchronous drain — never in flight
      });
      coalescer.enqueue("a");
      coalescer.enqueue("b");
      coalescer.enqueue("c");
      expect(sent).toEqual(["a", "b", "c"]);
    });
  });

  describe("createRemoteTelemetry", () => {
    test("tracks produced/sent/coalesced counts and frame percentiles", () => {
      const t = createRemoteTelemetry();
      expect(t.hasActivity()).toBe(false);
      t.recordStateProduced();
      t.recordStateProduced();
      t.recordStateSent();
      t.recordStateCoalesced();
      for (const n of [10, 20, 30, 40, 100]) t.recordFrame(n);
      t.recordBacklog(4096);
      t.recordBacklog(1024);
      t.recordDrainMs(50);
      const snap = t.snapshot();
      expect(snap.stateProduced).toBe(2);
      expect(snap.stateSent).toBe(1);
      expect(snap.stateCoalesced).toBe(1);
      expect(snap.maxBacklog).toBe(4096);
      expect(snap.frameP50).toBeGreaterThan(0);
      expect(snap.frameP95).toBeGreaterThanOrEqual(snap.frameP50);
      expect(snap.frameSamples).toBe(5);
      expect(t.hasActivity()).toBe(true);
    });

    test("reports the state send rate per minute over elapsed time (injected clock)", () => {
      let clock = 1_000_000;
      const t = createRemoteTelemetry(() => clock);
      // 6 frames actually sent, then 30s elapse → 12 frames/min.
      for (let i = 0; i < 6; i += 1) t.recordStateSent();
      clock += 30_000;
      expect(t.snapshot().sendRatePerMin).toBe(12);
      // Snapshot is non-mutating: reading it again at the same clock is stable.
      expect(t.snapshot().sendRatePerMin).toBe(12);
    });
  });

  test("terminal:exit is filtered like data — subscribed sockets only, legacy still broadcast", async () => {
    // Review F4: exit was broadcast so a crashed BACKGROUND tab would show its
    // exit notice on switch-to. That reason is gone — the runtime now folds the
    // "[process exited]" notice into replay for an unexpected exit, so a hidden
    // pane sees it when it later subscribes and replays. The live exit event is
    // therefore routed exactly like terminal:data: a filtered socket receives it
    // only for its subscribed sessions; a legacy socket still gets the broadcast.
    await withServer("tok-exit", async ({ port, runtime }) => {
      const filtered = connectWs(port, "tok-exit", "exit-flt", "p1");
      const legacy = connectWs(port, "tok-exit", "exit-leg", "p1");
      await Promise.all([filtered.opened, legacy.opened]);
      filtered.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50); // legacy never subscribes → stays in legacy mode

      // Exit for a session the filtered socket is NOT subscribed to.
      runtime._emit("terminal:exit", { sessionId: "ws1:b", exitCode: 137, intentional: false });
      // Legacy socket receives every exit (full broadcast).
      expect(
        await waitUntil(() =>
          legacy.messages.some((m) => m.type === "terminal:exit" && framePayload(m).sessionId === "ws1:b"),
        ),
      ).toBe(true);
      // Filtered socket, not subscribed to ws1:b, does not receive its exit.
      expect(filtered.messages.some((m) => m.type === "terminal:exit")).toBe(false);

      // Exit for the filtered socket's own subscribed session IS delivered.
      runtime._emit("terminal:exit", { sessionId: "ws1:a", exitCode: 0, intentional: false });
      expect(
        await waitUntil(() =>
          filtered.messages.some((m) => m.type === "terminal:exit" && framePayload(m).sessionId === "ws1:a"),
        ),
      ).toBe(true);
      filtered.ws.close();
      legacy.ws.close();
    });
  });

  describe("slim remote core (protocol 2) — composition, details, interests", () => {
    const initialState = (c: WsClient) => c.messages.find((m) => m.type === "state:updated")?.payload as AnyState;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type AnyState = any;

    async function apiGet(port: number, path: string, auth: string, clientId: string): Promise<Response> {
      return fetch(`http://127.0.0.1:${port}${path}`, {
        headers: {
          Authorization: `Bearer ${auth}`,
          "X-Strideterm-Client-Id": clientId,
          "X-Strideterm-State-Protocol": "2",
        },
      });
    }

    test(
      "GET /api/state slims to the v2 core; a v2 WS delta is also slim; a legacy socket keeps full state",
      { retry: 2, timeout: 20_000 },
      async () => {
        await withServer("tok-v2", async ({ port, runtime }) => {
          // Bootstrap-once: a v2 client bootstraps over HTTP and gets NO initial WS
          // frame; a legacy client still receives the full initial WS payload.
          const v2 = connectWs(port, "tok-v2", "v2-aaaaa", "p1", 2);
          const legacy = connectWs(port, "tok-v2", "leg-aaaa", "p1");
          await Promise.all([v2.opened, legacy.opened]);
          expect(await waitUntil(() => Boolean(initialState(legacy)))).toBe(true);
          await delay(60);
          expect(initialState(v2)).toBeUndefined(); // no redundant WS bootstrap for v2
          expect(JSON.stringify(runtime.getPayload())).not.toContain("mobile");

          // HTTP bootstrap for v2 is the slim core.
          const res = await apiGet(port, "/api/state", "tok-v2", "v2-aaaaa");
          const core = (await res.json()) as AnyState;
          expect(core.stateProtocol).toBe(2);
          expect(core.gitSummaries.ws1).toMatchObject({ available: true, branch: "main" });
          expect(core.git.workspaces).toBeUndefined();
          expect(JSON.stringify(core)).not.toContain("HEAVY-GIT-LOG-ENTRY");
          expect(JSON.stringify(core)).not.toContain("HEAVY-THREAD");
          expect(JSON.stringify(core)).not.toContain("HEAVY-IMAGE");
          expect(core.azureDevops.inbox).toBeUndefined();
          expect(core.docker.counts).toEqual({ containers: 1, running: 1 });
          expect(Object.keys(core.gitSummaries)).toEqual(["ws1"]); // profile-scoped

          // A subsequent state broadcast reaches the v2 socket as a slim delta too.
          runtime._emit("state:updated", runtime.getPayload());
          expect(await waitUntil(() => Boolean(initialState(v2)))).toBe(true);
          expect(initialState(v2).stateProtocol).toBe(2);
          expect(initialState(v2).git.workspaces).toBeUndefined();

          // Legacy socket's initial WS payload is the full desktop shape.
          const full = initialState(legacy);
          expect(full.stateProtocol).toBeUndefined();
          expect(full.git.workspaces.ws1.log).toBeDefined();
          expect(full.gitSummaries).toBeUndefined();

          v2.ws.close();
          legacy.ws.close();
        });
      },
    );

    test("a remote client learns the desktop's distribution from GET /api/state, v2 core and legacy alike", async () => {
      await withServer("tok-dist", async ({ port, runtime }) => {
        // `meta` as runtime.ts getPayload() builds it on a Microsoft Store install (runtime.test.ts
        // pins that shape against a real runtime).
        const storeUrl = "https://apps.microsoft.com/detail/9PBP826FCHF7";
        const meta = {
          appVersion: "3.0.6",
          repositoryUrl: "https://github.com/jstradej/strideterm",
          distribution: "microsoft-store",
          microsoftStoreUrl: storeUrl,
          versionCheck: { updateChannel: "microsoft-store", storeUrl },
          platform: "win32",
          recoveryCandidates: [],
        };
        Object.assign(runtime.getPayload(), { meta });

        const core = (await (await apiGet(port, "/api/state", "tok-dist", "dist-v2-client")).json()) as AnyState;
        expect(core.stateProtocol).toBe(2);
        expect(core.meta).toEqual(meta);

        const legacy = (await (
          await fetch(`http://127.0.0.1:${port}/api/state`, {
            headers: { Authorization: "Bearer tok-dist", "X-Strideterm-Client-Id": "dist-legacy-client" },
          })
        ).json()) as AnyState;
        expect(legacy.stateProtocol).toBeUndefined();
        expect(legacy.meta).toEqual(meta);
      });
    });

    test("git workspace-detail returns {resource,revision,data}; cross-profile is 403", async () => {
      await withServer("tok-det", async ({ port }) => {
        // Bind a token-client session (profile p1) via one authorized call.
        const ok = await apiGet(port, "/api/git/workspace-detail?workspaceId=ws1", "tok-det", "det-aaaa");
        expect(ok.status).toBe(200);
        const body = (await ok.json()) as { resource: string; revision: string; data: { log: unknown[] } };
        expect(body.resource).toBe("git:ws1");
        expect(body.revision).toBe("git-rev-1");
        expect(body.data.log).toHaveLength(1); // full snapshot

        // ws2 belongs to p2 — the p1-bound client must be refused.
        const forbidden = await apiGet(port, "/api/git/workspace-detail?workspaceId=ws2", "tok-det", "det-aaaa");
        expect(forbidden.status).toBe(403);
      });
    });

    test("docker + azure inbox detail endpoints return the heavy data", async () => {
      await withServer("tok-det2", async ({ port }) => {
        const docker = await apiGet(port, "/api/docker/detail", "tok-det2", "det2-aaa");
        expect(docker.status).toBe(200);
        expect(((await docker.json()) as { data: { images: unknown[] } }).data.images).toHaveLength(1);

        const inbox = await apiGet(port, "/api/azure/inbox", "tok-det2", "det2-aaa");
        expect(inbox.status).toBe(200);
        const inboxBody = (await inbox.json()) as { data: { inbox: { needsMyReview: unknown[] } } };
        expect(inboxBody.data.inbox.needsMyReview).toHaveLength(1); // az1 is p1's connection
      });
    });

    test("GitLab mutations are viewer-bound and refused without a bound session", async () => {
      await withServer("tok-glv", async ({ port, runtime }) => {
        const post = (path: string, body: unknown, bound = true) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-glv",
              "Content-Type": "application/json",
              ...(bound ? { "X-Strideterm-Client-Id": "glv-aaaa", "X-Strideterm-State-Protocol": "2" } : {}),
            },
            body: JSON.stringify(body),
          });
        const prKey = "gl1:7:1";
        expect((await post("/api/gitlab/pull-request/seen", { prKey })).status).toBe(200);
        expect((await post("/api/gitlab/pull-request/comment", { kind: "general", prKey, body: "hi" })).status).toBe(
          200,
        );
        expect(
          (await post("/api/gitlab/pull-request/thread-status", { prKey, discussionId: "d1", resolved: true })).status,
        ).toBe(200);
        expect(
          (await post("/api/gitlab/pull-request/review-decision", { prKey, decision: "approve", expectedSha: "abc" }))
            .status,
        ).toBe(200);
        expect((await post("/api/gitlab/rerun-check", { prKey, checkItem: { kind: "job" } })).status).toBe(200);
        expect((await post("/api/gitlab/cancel-check", { prKey, checkItem: { kind: "job" } })).status).toBe(200);
        expect(
          (await post("/api/gitlab/save-connection", { connection: { hostUrl: "https://gitlab.example", pat: "x" } }))
            .status,
        ).toBe(200);
        expect((await post("/api/gitlab/delete-connection", { connectionId: "gl1" })).status).toBe(200);
        const calls = (runtime as unknown as { _prMutationCalls: { method: string; windowId?: string }[] })
          ._prMutationCalls;
        for (const method of [
          "gitlab-seen",
          "gitlab-comment",
          "gitlab-thread",
          "gitlab-decision",
          "gitlab-rerun",
          "gitlab-cancel",
          "gitlab-save-connection",
          "gitlab-delete-connection",
        ]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          expect(String(call!.windowId)).toMatch(/^remote:/);
        }
        // Unbound -> refused, for the connection CRUD as well (profile pinning needs the viewer).
        expect(
          (await post("/api/gitlab/save-connection", { connection: { hostUrl: "https://x" } }, false)).status,
        ).toBe(400);
        expect((await post("/api/gitlab/pull-request/seen", { prKey }, false)).status).toBe(400);
      });
    });

    test("GitLab listings, audit reads and job logs reach the runtime as the caller's viewer, with validated payloads", async () => {
      await withServer("tok-gll", async ({ port, runtime }) => {
        const post = (path: string, body: unknown, bound = true) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-gll",
              "Content-Type": "application/json",
              ...(bound ? { "X-Strideterm-Client-Id": "gll-aaaa", "X-Strideterm-State-Protocol": "2" } : {}),
            },
            body: JSON.stringify(body),
          });
        expect((await post("/api/gitlab/quickfix/list-repos", { connectionId: "gl1" })).status).toBe(200);
        expect((await post("/api/gitlab/quickfix/list-branches", { connectionId: "gl1", projectId: "7" })).status).toBe(
          200,
        );
        expect((await post("/api/gitlab/list-remote-branches", { workspaceId: "ws" })).status).toBe(200);
        expect((await post("/api/gitlab/create-pull-request", { workspaceId: "ws" })).status).toBe(200);
        expect((await post("/api/gitlab/audit-log/query", { connectionId: "gl1" })).status).toBe(200);
        expect((await post("/api/gitlab/audit-log/stats", {})).status).toBe(200);
        const calls = (runtime as unknown as { _prMutationCalls: { method: string; windowId?: string }[] })
          ._prMutationCalls;
        for (const method of [
          "gitlab-quickfix-repos",
          "gitlab-quickfix-branches",
          "gitlab-list-remote-branches",
          "gitlab-create-pull-request",
          "gitlab-audit-query",
          "gitlab-audit-stats",
        ]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          expect(String(call!.windowId), method).toMatch(/^remote:/);
        }
        // A token-reading route without a bound session has no profile to resolve: refused, runtime not reached.
        const before = calls.length;
        expect((await post("/api/gitlab/quickfix/list-repos", { connectionId: "gl1" }, false)).status).toBe(400);
        expect((await post("/api/gitlab/audit-log/query", {}, false)).status).toBe(400);
        expect(calls.length).toBe(before);
      });
    });

    test("GitLab routes validate prKey / projectId / connection ids like IPC: a non-string is a 400, the runtime is not reached", async () => {
      await withServer("tok-glt", async ({ port, runtime }) => {
        const post = (path: string, body: unknown) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-glt",
              "Content-Type": "application/json",
              "X-Strideterm-Client-Id": "glt-aaaa",
              "X-Strideterm-State-Protocol": "2",
            },
            body: JSON.stringify(body),
          });
        const bad: Array<[string, unknown]> = [
          ["/api/gitlab/pull-request/seen", { prKey: 7 }],
          ["/api/gitlab/pull-request/seen", {}],
          ["/api/gitlab/rerun-check", { prKey: { $ne: 1 }, checkItem: { kind: "job" } }],
          ["/api/gitlab/rerun-check", { prKey: "gl1:7:1", checkItem: { kind: "job", jobId: "x" } }],
          ["/api/gitlab/cancel-check", { prKey: ["a"], checkItem: { kind: "job" } }],
          ["/api/gitlab/delete-connection", { connectionId: 5 }],
          ["/api/gitlab/delete-connection", {}],
          ["/api/gitlab/quickfix/list-repos", { connectionId: 1 }],
          ["/api/gitlab/quickfix/list-branches", { connectionId: "gl1", projectId: 7 }],
          ["/api/gitlab/list-remote-branches", { workspaceId: 7 }],
          ["/api/gitlab/create-pull-request", { workspaceId: ["x"] }],
          ["/api/gitlab/audit-log/query", { connectionId: 3 }],
          ["/api/gitlab/audit-log/query", { limit: "many" }],
          ["/api/gitlab/audit-log/stats", { connectionId: {} }],
        ];
        for (const [route, body] of bad) {
          expect((await post(route, body)).status, `${route} ${JSON.stringify(body)}`).toBe(400);
        }
        const calls = (runtime as unknown as { _prMutationCalls: { method: string }[] })._prMutationCalls;
        expect(calls.filter((c) => c.method.startsWith("gitlab"))).toEqual([]);
      });
    });

    test("GitLab payloads are validated here too: a client-sent apiBaseUrl / tokenRef or a malformed comment is a 400", async () => {
      await withServer("tok-glx", async ({ port, runtime }) => {
        const post = (path: string, body: unknown) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-glx",
              "Content-Type": "application/json",
              "X-Strideterm-Client-Id": "glx-aaaa",
              "X-Strideterm-State-Protocol": "2",
            },
            body: JSON.stringify(body),
          });
        for (const extra of [{ apiBaseUrl: "https://evil.example/api/v4" }, { tokenRef: "cred:gl2" }]) {
          expect(
            (await post("/api/gitlab/save-connection", { connection: { hostUrl: "https://gitlab.example", ...extra } }))
              .status,
          ).toBe(400);
          expect(
            (
              await post("/api/gitlab/verify-connection", {
                connection: { hostUrl: "https://gitlab.example", ...extra },
              })
            ).status,
          ).toBe(400);
        }
        expect(
          (await post("/api/gitlab/pull-request/comment", { kind: "inline", prKey: "gl1:7:1", body: "x" })).status,
        ).toBe(400);
        const calls = (runtime as unknown as { _prMutationCalls: { method: string }[] })._prMutationCalls;
        expect(calls.map((c) => c.method)).not.toContain("gitlab-save-connection");
        expect(calls.map((c) => c.method)).not.toContain("gitlab-comment");
      });
    });

    test("GitLab inbox, PR detail and job log are profile-scoped detail routes", async () => {
      await withServer("tok-gld", async ({ port, runtime }) => {
        const inbox = await apiGet(port, "/api/gitlab/inbox", "tok-gld", "gld-aaaa");
        expect(inbox.status).toBe(200);
        const inboxBody = (await inbox.json()) as {
          resource: string;
          data: { inbox: { needsMyReview: unknown[] }; connections: Array<Record<string, unknown>> };
        };
        expect(inboxBody.resource).toBe("gitlab-inbox");
        expect(inboxBody.data.inbox.needsMyReview).toHaveLength(1); // gl1 is p1's connection; gl2 is p2's
        expect(inboxBody.data.connections.map((c) => c.id)).toEqual(["gl1"]);

        const detail = await apiGet(port, "/api/gitlab/pull-request-detail?prKey=gl1%3A7%3A1", "tok-gld", "gld-aaaa");
        expect(detail.status).toBe(200);
        expect(((await detail.json()) as { resource: string }).resource).toBe("gitlab-pr:gl1:7:1");
        expect(
          (await apiGet(port, "/api/gitlab/pull-request-detail?prKey=gl2%3A8%3A2", "tok-gld", "gld-aaaa")).status,
        ).toBe(403);

        const log = await apiGet(port, "/api/gitlab/job-log?prKey=gl1%3A7%3A1&jobId=55", "tok-gld", "gld-aaaa");
        expect(log.status).toBe(200);
        expect(((await log.json()) as { text: string }).text).toBe("build ok\n");
        // Another profile's PR, a bad job id and a missing prKey never reach the runtime.
        const before = (runtime as unknown as { _prMutationCalls: unknown[] })._prMutationCalls.length;
        expect(
          (await apiGet(port, "/api/gitlab/job-log?prKey=gl2%3A8%3A2&jobId=55", "tok-gld", "gld-aaaa")).status,
        ).toBe(403);
        expect(
          (await apiGet(port, "/api/gitlab/job-log?prKey=gl1%3A7%3A1&jobId=abc", "tok-gld", "gld-aaaa")).status,
        ).toBe(400);
        expect((await apiGet(port, "/api/gitlab/job-log?jobId=5", "tok-gld", "gld-aaaa")).status).toBe(400);
        expect((runtime as unknown as { _prMutationCalls: unknown[] })._prMutationCalls.length).toBe(before);
      });
    });

    test("the v2 core carries no GitLab token and drops the heavy per-PR fields", async () => {
      await withServer("tok-glc", async ({ port }) => {
        const core = (await (await apiGet(port, "/api/state", "tok-glc", "glc-aaaa")).json()) as AnyState;
        expect(core.gitlab.connections.map((c: { id: string }) => c.id)).toEqual(["gl1"]);
        expect(Object.keys(core.gitlab.pullRequests)).toEqual(["gl1:7:1"]);
        expect(JSON.stringify(core.gitlab)).not.toContain("HEAVY-THREAD");
        expect(core.revisions["gitlab-inbox"]).toBeDefined();
      });
    });

    test("agent-prompts detail endpoint returns the global prompt list (#6/#37)", async () => {
      await withServer("tok-ap", async ({ port }) => {
        const res = await apiGet(port, "/api/review-bridge/agent-prompts", "tok-ap", "ap-aaaaa");
        expect(res.status).toBe(200);
        const body = (await res.json()) as { resource: string; revision: string; data: { agentPrompts: unknown[] } };
        expect(body.resource).toBe("agent-prompts");
        expect(body.data.agentPrompts).toHaveLength(1);
        // Revision folds the prompt list so a reset/edit bumps it — the WS
        // invalidation then refetches the mounted review pane's prompts.
        expect(body.revision).not.toBe("0");
      });
    });

    test(
      "resource:interest triggers an immediate invalidate, and again when the resource changes",
      { retry: 2, timeout: 20_000 },
      async () => {
        await withServer("tok-int", async ({ port, runtime }) => {
          const c = connectWs(port, "tok-int", "int-aaaa", "p1", 2);
          await c.opened;
          await delay(40);
          c.ws.send(JSON.stringify({ type: "resource:interest", resources: ["git:ws1", "git:ws2"] }));
          // First interest → immediate invalidate so the client fetches once.
          expect(
            await waitUntil(() =>
              c.messages.some(
                (m) => m.type === "resource:invalidate" && (m.payload as AnyState)?.resource === "git:ws1",
              ),
            ),
          ).toBe(true);
          const firstCount = c.messages.filter((m) => m.type === "resource:invalidate").length;

          // A state broadcast with an UNCHANGED git revision must NOT re-invalidate.
          runtime._touchGitTimestamp("ws1", "2026-07-15T11:00:00Z");
          runtime._emit("state:updated", runtime.getPayload());
          await delay(60);
          expect(c.messages.filter((m) => m.type === "resource:invalidate").length).toBe(firstCount);

          // Bumping the git revision → one more invalidate.
          runtime._bumpGit("ws1", "2026-07-15T13:00:00Z");
          runtime._emit("state:updated", runtime.getPayload());
          expect(
            await waitUntil(() => c.messages.filter((m) => m.type === "resource:invalidate").length > firstCount),
          ).toBe(true);
          c.ws.close();
          expect(
            await waitUntil(() =>
              runtime._gitInterestCalls.some((x: AnyState) => String(x.ownerId).startsWith("remote-ws:") && !x.active),
            ),
          ).toBe(true);
          const reconnected = connectWs(port, "tok-int", "int-aaaa", "p1", 2);
          await reconnected.opened;
          await delay(40);
          reconnected.ws.send(JSON.stringify({ type: "resource:interest", resources: ["git:ws1"] }));
          expect(
            await waitUntil(() =>
              reconnected.messages.some(
                (m) => m.type === "resource:invalidate" && (m.payload as AnyState)?.resource === "git:ws1",
              ),
            ),
          ).toBe(true);
          reconnected.ws.close();
        });
      },
    );

    test("HTTP Git interest is profile-authorized and remains owner-bound to its client", async () => {
      await withServer("tok-git-interest", async ({ port, runtime }) => {
        const client = connectWs(port, "tok-git-interest", "gi-aaaa", "p1", 2);
        await client.opened;
        const post = (workspaceId: string, rootPath: string) =>
          fetch(`http://127.0.0.1:${port}/api/git/interest`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-git-interest",
              "X-Strideterm-Client-Id": "gi-aaaaa",
              "X-Strideterm-State-Protocol": "2",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              viewId: "view-a",
              workspaceId,
              rootPath,
              scope: "detail",
              active: true,
              generation: 1,
            }),
          });
        const allowed = await post("ws1", "/repo");
        expect(allowed.status).toBe(200);
        expect(runtime._gitInterestCalls.at(-1)).toMatchObject({ workspaceId: "ws1", rootPath: "/repo", active: true });
        expect((await post("ws1", "/outside")).status).toBe(400);
        expect((await post("ws2", "/repo")).status).toBe(403);
        client.ws.close();
      });
    });

    test("Git WS interests are isolated per socket and removed when only that socket closes", async () => {
      await withServer("tok-ws-git-interest", async ({ port, runtime }) => {
        const first = connectWs(port, "tok-ws-git-interest", "same-client", "p1", 2);
        const second = connectWs(port, "tok-ws-git-interest", "same-client", "p1", 2);
        await Promise.all([first.opened, second.opened]);
        first.ws.send(
          JSON.stringify({
            type: "git:interest",
            viewId: "pane-first",
            workspaceId: "ws1",
            rootPath: "/repo",
            scope: "detail",
            active: true,
            generation: 1,
          }),
        );
        second.ws.send(
          JSON.stringify({
            type: "git:interest",
            viewId: "pane-second",
            workspaceId: "ws1",
            rootPath: "/repo/other",
            scope: "detail",
            active: true,
            generation: 1,
          }),
        );
        const ownersReady = await waitUntil(() => runtime._gitInterestOwners.size === 2);
        expect({
          ownersReady,
          calls: runtime._gitInterestCalls,
          owners: [...runtime._gitInterestOwners.keys()],
        }).toMatchObject({ ownersReady: true });

        const firstOwner = [...runtime._gitInterestOwners.values()].find((x: AnyState) => x.rootPath === "/repo")!;
        const secondOwner = [...runtime._gitInterestOwners.values()].find(
          (x: AnyState) => x.rootPath === "/repo/other",
        )!;
        expect(firstOwner.ownerId).not.toBe(secondOwner.ownerId);
        expect(firstOwner.ownerId).toContain("remote-ws:");
        expect(secondOwner.windowId).toContain("remote:");

        first.ws.close();
        expect(await waitUntil(() => !runtime._gitInterestOwners.has(firstOwner.ownerId))).toBe(true);
        expect(runtime._gitInterestOwners.has(secondOwner.ownerId)).toBe(true);

        // A bad root and a workspace in another profile are both refused before
        // they can become interests owned by this authenticated session.
        second.ws.send(
          JSON.stringify({
            type: "git:interest",
            viewId: "bad-root",
            workspaceId: "ws1",
            rootPath: "/outside",
            active: true,
            generation: 1,
          }),
        );
        second.ws.send(
          JSON.stringify({
            type: "git:interest",
            viewId: "bad-profile",
            workspaceId: "ws2",
            rootPath: "/repo",
            active: true,
            generation: 1,
          }),
        );
        await delay(30);
        expect([...runtime._gitInterestOwners.values()].some((x: AnyState) => x.workspaceId === "ws2")).toBe(false);
        expect(
          [...runtime._gitInterestOwners.keys()].some(
            (ownerId: string) => ownerId.includes("bad-root") || ownerId.includes("bad-profile"),
          ),
        ).toBe(false);

        second.ws.close();
        expect(await waitUntil(() => runtime._gitInterestOwners.size === 0)).toBe(true);
      });
    });

    test("a v2 mutation/refresh returns a small targeted ack, NOT a nested core", async () => {
      await withServer("tok-mut", async ({ port, runtime }) => {
        const unscoped = await fetch(`http://127.0.0.1:${port}/api/git/refresh`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-mut",
            "X-Strideterm-Client-Id": "mut-aaaa",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ projectId: null }),
        });
        expect(unscoped.status).toBe(400);
        // A WebView receives the verified result via its Git subscription.
        const res = await fetch(`http://127.0.0.1:${port}/api/git/refresh`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-mut",
            "X-Strideterm-Client-Id": "mut-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ projectId: "ws1" }),
        });
        expect(res.status).toBe(200);
        expect(runtime.refreshGitState).toHaveBeenCalledWith(
          "ws1",
          expect.objectContaining({ ackOnly: true }),
          expect.any(String),
        );
        const body = (await res.json()) as {
          ok: boolean;
          payload?: unknown;
          revision: number;
          changedResources: unknown[];
        };
        expect(body.ok).toBe(true);
        // No core in the response — neither a nested payload nor a slim core.
        expect(body.payload).toBeUndefined();
        expect(typeof body.revision).toBe("number");
        expect(body.changedResources).toEqual(["git:ws1"]);
        expect(JSON.stringify(body)).not.toContain("HEAVY-GIT-LOG-ENTRY");
        expect(JSON.stringify(body)).not.toContain("gitSummaries");
      });
    });

    test("a profile-p2 client can refresh its own workspace while the desktop is active in p1", async () => {
      await withServer("tok-git-p2", async ({ port }) => {
        const client = connectWs(port, "tok-git-p2", "git-p2-client", "p2", 2);
        await client.opened;
        const response = await fetch(`http://127.0.0.1:${port}/api/git/refresh`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-git-p2",
            "X-Strideterm-Client-Id": "git-p2-client",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ projectId: "ws2" }),
        });
        expect(response.status).toBe(200);
        client.ws.close();
      });
    });

    test("a v2 NAVIGATION mutation the renderer adopts still delivers the slim core", async () => {
      await withServer("tok-nav", async ({ port }) => {
        // /api/workspace/save is adopted synchronously by the renderer (some of
        // it inside a suppressed-broadcast window), so it must return the slim
        // core — NOT an ack that would wipe the client's state.
        const res = await fetch(`http://127.0.0.1:${port}/api/workspace/save`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-nav",
            "X-Strideterm-Client-Id": "nav-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ workspace: { id: "ws1", name: "WS1", profileId: "p1" } }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as AnyState;
        expect(body.stateProtocol).toBe(2); // a slim core, not an ack
        expect(body.gitSummaries).toBeDefined();
        expect(body.git.workspaces).toBeUndefined();
      });
    });

    test("a legacy (v1) mutation/refresh still returns the full composed payload", async () => {
      await withServer("tok-mut1", async ({ port }) => {
        // Same route, but a protocol-1 client — the slim contract does not apply,
        // so its old renderer keeps receiving the full nested payload it expects.
        const res = await fetch(`http://127.0.0.1:${port}/api/git/refresh`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-mut1",
            "X-Strideterm-Client-Id": "mut1-aaa",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ projectId: "ws1" }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; payload: AnyState };
        expect(body.ok).toBe(true);
        expect(body.payload.git.workspaces).toBeDefined(); // full desktop shape
        expect(body.payload.stateProtocol).toBeUndefined();
        // The nested state payload must STILL be token-stripped. Top-level-only
        // stripping missed a `{ ok, payload: <state> }` envelope, so a v1 nested
        // mutation response could ship the master token (#7/#29/#67). It is a
        // legacy full payload, but the master token is never allowed out.
        expect(body.payload.appState.settings.remoteAccess.token).toBe("");
        expect(JSON.stringify(body)).not.toContain("tok-mut1");
      });
    });

    test("mark-seen (azure + github) is viewer-bound, not viewerless global (#32/#63)", async () => {
      await withServer("tok-seen", async ({ port, runtime }) => {
        const post = (path: string, bound: boolean) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-seen",
              "Content-Type": "application/json",
              ...(bound ? { "X-Strideterm-Client-Id": "seen-aaa", "X-Strideterm-State-Protocol": "2" } : {}),
            },
            body: JSON.stringify({ prKey: "azure:pr1" }),
          });
        expect((await post("/api/azure/pull-request/seen", true)).status).toBe(200);
        expect((await post("/api/github/pull-request/seen", true)).status).toBe(200);
        const calls = (runtime as unknown as { _prMutationCalls: { method: string; windowId?: string }[] })
          ._prMutationCalls;
        for (const method of ["azure-seen", "github-seen"]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          expect(String(call!.windowId)).toMatch(/^remote:/);
        }
        // Unbound → refused (no viewerless fallback that would silence another
        // profile's PR badge).
        expect((await post("/api/azure/pull-request/seen", false)).status).toBe(400);
      });
    });

    test("github comment/review + review-bridge sync are viewer-bound (#32/#58/#63)", async () => {
      await withServer("tok-ghv", async ({ port, runtime }) => {
        const post = (path: string, body: unknown, bound = true) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-ghv",
              "Content-Type": "application/json",
              ...(bound ? { "X-Strideterm-Client-Id": "ghv-aaaa", "X-Strideterm-State-Protocol": "2" } : {}),
            },
            body: JSON.stringify(body),
          });
        expect((await post("/api/github/pull-request/comment", { prKey: "gh:pr1", body: "hi" })).status).toBe(200);
        expect((await post("/api/github/pull-request/review", { prKey: "gh:pr1", event: "APPROVE" })).status).toBe(200);
        expect((await post("/api/review-bridge/pull-request/sync", { prKey: "azure:pr1" })).status).toBe(200);
        // rerun-check (both providers) is the same class of PR mutation.
        expect((await post("/api/azure/rerun-check", { prKey: "azure:pr1", checkItem: {} })).status).toBe(200);
        expect((await post("/api/github/rerun-check", { prKey: "gh:pr1", checkItem: {} })).status).toBe(200);
        const resolution = { prKey: "gh:pr1", rootCommentId: 7, resolved: true };
        expect((await post("/api/github/review-thread-resolution", resolution)).status).toBe(200);
        expect((await post("/api/github/review-thread-resolution", resolution, false)).status).toBe(400);
        const calls = (runtime as unknown as { _prMutationCalls: { method: string; windowId?: string }[] })
          ._prMutationCalls;
        for (const method of [
          "github-comment",
          "github-review",
          "review-sync",
          "azure-rerun",
          "github-rerun",
          "github-thread-resolution",
        ]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          expect(String(call!.windowId)).toMatch(/^remote:/);
        }
        // Unbound sync → refused before publishing a comment to the PR provider.
        expect((await post("/api/review-bridge/pull-request/sync", { prKey: "azure:pr1" }, false)).status).toBe(400);
      });
    });

    test("agent-prompt reset ack NAMES the agent-prompts resource so the review pane refetches (#6/#30/#38)", async () => {
      await withServer("tok-apr", async ({ port }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/review-bridge/agent-prompt/reset`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-apr",
            "X-Strideterm-Client-Id": "apr-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; changedResources: string[]; payload?: unknown };
        expect(body.ok).toBe(true);
        expect(body.payload).toBeUndefined(); // ack, not a core
        expect(body.changedResources).toEqual(["agent-prompts"]);
      });
    });

    test("review Git operations answer at once with an operation id, bound to the caller's viewer", async () => {
      await withServer("tok-rgit", async ({ port }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/review-git/start`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-rgit",
            "X-Strideterm-Client-Id": "rgit-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ kind: "push-and-publish", workspaceId: "ws1" }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { started?: boolean; operationId?: string; payload?: unknown };
        expect(body.started).toBe(true);
        expect(body.operationId).toContain("op-push-and-publish-ws1-");
        expect(body.operationId).not.toContain("-none");
        expect(body.payload).toBeUndefined();
      });
    });

    test("GitHub PR action preparation requires a bound remote viewer and validates the input", async () => {
      await withServer("tok-pr-prepare", async ({ port, runtime }) => {
        const input = { workspaceId: "ws1", prKey: "gh:pr1", action: "enqueue_merge" };
        const post = (body: unknown, authenticated: boolean, bound: boolean, capabilities?: string) =>
          fetch(`http://127.0.0.1:${port}/api/review-pr-action/prepare`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(capabilities && { "X-Strideterm-Capabilities": capabilities }),
              ...(authenticated && { Authorization: "Bearer tok-pr-prepare" }),
              ...(bound && { "X-Strideterm-Client-Id": "prprep-aaaa", "X-Strideterm-State-Protocol": "2" }),
            },
            body: JSON.stringify(body),
          });

        expect((await post(input, false, false)).status).toBe(401);
        expect((await post(input, true, false)).status).toBe(400);
        expect((await post({ ...input, action: "unknown" }, true, true)).ok).toBe(false);
        expect(runtime.prepareReviewPrAction).not.toHaveBeenCalled();

        const result = await post(input, true, true);
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ proposed: true });
        expect(runtime.prepareReviewPrAction).toHaveBeenCalledExactlyOnceWith(input, expect.stringMatching(/^remote:/));

        const inspect = { workspaceId: input.workspaceId, prKey: input.prKey };
        const legacy = await post(inspect, true, true);
        expect(await legacy.json()).toEqual({ snapshot: { prKey: input.prKey, supportedActions: ["approve"] } });
        const capable = await post(inspect, true, true, "review-pr-merge-methods-v1,review-pr-reviewer-actions-v1");
        expect(await capable.json()).toMatchObject({
          snapshot: {
            prKey: input.prKey,
            supportedActions: ["approve", "request_review", "rerequest_review"],
            mergeMethods: { allowed: ["squash"], viewerDefault: "squash" },
          },
        });
        const teamCapable = await post(
          inspect,
          true,
          true,
          "review-pr-reviewer-actions-v1,review-pr-team-reviewers-v1",
        );
        expect(await teamCapable.json()).toMatchObject({ snapshot: { teamReviewers: true } });
      });
    });

    test("review Git start refuses a payload the schema rejects", async () => {
      await withServer("tok-rgit2", async ({ port }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/review-git/start`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-rgit2",
            "X-Strideterm-Client-Id": "rgit-bbbb",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ kind: "stage", workspaceId: "ws1", paths: ["a"] }),
        });
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    });

    test("basic PR review start is viewer-bound and returns the accepted operation immediately", async () => {
      await withServer("tok-pr-review", async ({ port, runtime }) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/review/start`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-pr-review",
            "X-Strideterm-Client-Id": "prrv-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "github", prKey: "gh:pr1", idempotencyKey: "request-1" }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ started: true, operationId: "review-op-http", replayed: false });
        const calls = (
          runtime as unknown as { _reviewStartCalls: { provider: string; prKey: string; windowId?: string }[] }
        )._reviewStartCalls;
        expect(calls).toEqual([{ provider: "github", prKey: "gh:pr1", windowId: expect.stringMatching(/^remote:/) }]);
      });
    });

    test("basic PR review start rejects caller-supplied profile assertions", async () => {
      await withServer("tok-pr-review-schema", async ({ port, runtime }) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/review/start`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-pr-review-schema",
            "X-Strideterm-Client-Id": "prrv-bbbb",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "github",
            prKey: "gh:pr1",
            idempotencyKey: "request-2",
            internalProfileId: "other",
          }),
        });
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect((runtime as unknown as { _reviewStartCalls: unknown[] })._reviewStartCalls).toEqual([]);
      });
    });

    test("per-PR review mutations (comment/thread/vote) are viewer-bound, not global (#62)", async () => {
      await withServer("tok-azc", async ({ port, runtime }) => {
        // Bound request (clientId → session): routed through the slot-aware viewer
        // path, so the runtime method receives the caller's remote viewer id and
        // can reject a cross-profile PR. Previously these ran globally, viewerless.
        const post = (path: string, body: unknown) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-azc",
              "X-Strideterm-Client-Id": "azc-aaaa",
              "X-Strideterm-State-Protocol": "2",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          });
        expect((await post("/api/azure/pull-request/comment", { prKey: "azure:pr1", content: "hi" })).status).toBe(200);
        expect((await post("/api/azure/pull-request/vote", { prKey: "azure:pr1", vote: "approve" })).status).toBe(200);
        expect(
          (await post("/api/azure/pull-request/thread-status", { prKey: "azure:pr1", threadId: "t", status: "fixed" }))
            .status,
        ).toBe(200);
        const calls = (runtime as unknown as { _azureMutationCalls: { method: string; windowId?: string }[] })
          ._azureMutationCalls;
        for (const method of ["comment", "vote", "thread"]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          // The runtime got a remote viewer id — the profile-scoped guard runs.
          expect(String(call!.windowId)).toMatch(/^remote:/);
        }

        // Unbound request (no clientId, no cookie) → the slot-aware guard refuses
        // it; there is no longer a global fallback that would run viewerless.
        const unbound = await fetch(`http://127.0.0.1:${port}/api/azure/pull-request/vote`, {
          method: "POST",
          headers: { Authorization: "Bearer tok-azc", "Content-Type": "application/json" },
          body: JSON.stringify({ prKey: "azure:pr1", vote: "approve" }),
        });
        expect(unbound.status).toBe(400);
      });
    });

    test("a v2 mutation ack NAMES the resources it changed (not an empty list) (#28/#36)", async () => {
      await withServer("tok-chg", async ({ port }) => {
        const post = (path: string, body: unknown) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-chg",
              "X-Strideterm-Client-Id": "chg-aaaa",
              "X-Strideterm-State-Protocol": "2",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          });

        // A per-PR review mutation names both the PR detail and its review-bridge context.
        const comment = (await (
          await post("/api/azure/pull-request/comment", { prKey: "azure:pr1", content: "x" })
        ).json()) as {
          ok: boolean;
          changedResources: string[];
          payload?: unknown;
        };
        expect(comment.ok).toBe(true);
        expect(comment.payload).toBeUndefined(); // ack, not a core
        expect(comment.changedResources).toEqual(
          expect.arrayContaining(["azure-pr:azure:pr1", "review-bridge:azure:pr1"]),
        );

        // A scoped git refresh names the exact workspace resource.
        const gitRefresh = (await (await post("/api/git/refresh", { projectId: "ws1" })).json()) as {
          changedResources: string[];
        };
        expect(gitRefresh.changedResources).toEqual(["git:ws1"]);
      });
    });

    test("Docker mutations return a targeted ack (docker), never a whole core (#28/#36)", async () => {
      await withServer("tok-dck", async ({ port }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/docker/refresh`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-dck",
            "X-Strideterm-Client-Id": "dck-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; changedResources: string[]; payload?: unknown };
        expect(body.ok).toBe(true);
        expect(body.payload).toBeUndefined(); // no whole core after a docker action
        expect(body.changedResources).toEqual(["docker"]);
        // The heavy docker lists must not have been serialized into the ack.
        expect(JSON.stringify(body)).not.toContain("HEAVY-IMAGE");
      });
    });

    // Docker interactive shell (`docker exec -it`). Open/close are infrequent
    // HTTP POSTs, same shape as the docker/logs/open|close routes; write/resize
    // are per-keystroke frequent and instead ride the WS socket exactly like
    // terminal:input/terminal:resize do for a regular terminal session.
    test("POST /api/docker/shell/open opens a session; the runtime's data/close callbacks broadcast over the WS", async () => {
      await withServer("tok-shell", async ({ port, runtime }) => {
        const c = connectWs(port, "tok-shell", "shell-aaa");
        await c.opened;

        const res = await fetch(`http://127.0.0.1:${port}/api/docker/shell/open`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-shell",
            "X-Strideterm-Client-Id": "shell-aaa",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            sessionId: "shell-1",
            containerId: "c1",
            backendId: "host",
            contextName: "default",
            cols: 80,
            rows: 24,
          }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });

        expect(runtime._dockerShellCalls).toContainEqual({
          method: "open",
          sessionId: "shell-1",
          containerId: "c1",
          backendId: "host",
          contextName: "default",
          cols: 80,
          rows: 24,
        });

        // The PTY emits data, then exits — the server must broadcast both as
        // WS push messages so every connected client sees the live stream.
        runtime._emitDockerShellData("shell-1", "hello$ ");
        expect(await waitUntil(() => c.messages.some((m) => m.type === "docker:shell:data"))).toBe(true);
        expect(c.messages.find((m) => m.type === "docker:shell:data")?.payload).toEqual({
          sessionId: "shell-1",
          data: "hello$ ",
        });

        runtime._emitDockerShellClose("shell-1", 0);
        expect(await waitUntil(() => c.messages.some((m) => m.type === "docker:shell:close"))).toBe(true);
        expect(c.messages.find((m) => m.type === "docker:shell:close")?.payload).toEqual({
          sessionId: "shell-1",
          code: 0,
        });

        c.ws.close();
      });
    });

    test("POST /api/docker/shell/open defaults cols/rows to 80x24 when omitted", async () => {
      await withServer("tok-shell-def", async ({ port, runtime }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/docker/shell/open`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-shell-def",
            "X-Strideterm-Client-Id": "shldef01",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            sessionId: "shell-def",
            containerId: "c1",
            backendId: "host",
            contextName: "default",
          }),
        });
        expect(res.status).toBe(200);
        expect(runtime._dockerShellCalls).toContainEqual(
          expect.objectContaining({ method: "open", sessionId: "shell-def", cols: 80, rows: 24 }),
        );
      });
    });

    test("POST /api/docker/shell/close closes the shell session", async () => {
      await withServer("tok-shell-close", async ({ port, runtime }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/docker/shell/close`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-shell-close",
            "X-Strideterm-Client-Id": "shlclose1",
            "X-Strideterm-State-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ sessionId: "shell-2" }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(runtime._dockerShellCalls).toContainEqual({ method: "close", sessionId: "shell-2" });
      });
    });

    test("WS docker:shell:write and docker:shell:resize route keystrokes/resizes to the runtime", async () => {
      await withServer("tok-shell-io", async ({ port, runtime }) => {
        const c = connectWs(port, "tok-shell-io", "shellioaa");
        await c.opened;
        c.ws.send(JSON.stringify({ type: "docker:shell:write", sessionId: "shell-3", data: "ls\n" }));
        c.ws.send(JSON.stringify({ type: "docker:shell:resize", sessionId: "shell-3", cols: 120, rows: 40 }));
        await delay(80);
        expect(runtime._dockerShellCalls).toContainEqual({ method: "write", sessionId: "shell-3", data: "ls\n" });
        expect(runtime._dockerShellCalls).toContainEqual({
          method: "resize",
          sessionId: "shell-3",
          cols: 120,
          rows: 40,
        });
        c.ws.close();
      });
    });

    test("WS docker:shell:write with an invalid payload is dropped, not forwarded to the runtime", async () => {
      await withServer("tok-shell-bad", async ({ port, runtime }) => {
        const c = connectWs(port, "tok-shell-bad", "shellbadaa");
        await c.opened;
        // Missing required `data` field.
        c.ws.send(JSON.stringify({ type: "docker:shell:write", sessionId: "shell-4" }));
        await delay(80);
        expect(runtime._dockerShellCalls.some((call) => call.method === "write")).toBe(false);
        c.ws.close();
      });
    });

    test("git conflict-resolution routes are viewer-bound, not viewerless global (#57/#62)", async () => {
      await withServer("tok-cfl", async ({ port, runtime }) => {
        const post = (path: string, body: unknown, bound: boolean) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-cfl",
              "Content-Type": "application/json",
              ...(bound ? { "X-Strideterm-Client-Id": "cfl-aaaa", "X-Strideterm-State-Protocol": "2" } : {}),
            },
            body: JSON.stringify(body),
          });

        // Bound → slot-aware viewer path: the runtime receives a remote viewer id
        // so the profile-scoped guard runs.
        expect(
          (await post("/api/git/resolve-conflict", { workspaceId: "ws1", filePath: "a", mode: "ours" }, true)).status,
        ).toBe(200);
        expect((await post("/api/git/skip", { workspaceId: "ws1" }, true)).status).toBe(200);
        const calls = (runtime as unknown as { _gitConflictCalls: { method: string; windowId?: string }[] })
          ._gitConflictCalls;
        for (const method of ["resolve", "skip"]) {
          const call = calls.find((c) => c.method === method);
          expect(call, method).toBeDefined();
          expect(String(call!.windowId)).toMatch(/^remote:/);
        }

        // Unbound → refused (no viewerless global fallback remains).
        const unbound = await post(
          "/api/git/resolve-conflict",
          { workspaceId: "ws1", filePath: "a", mode: "ours" },
          false,
        );
        expect(unbound.status).toBe(400);
      });
    });

    test(
      "state:sync closes the first-connect [bootstrap, open] window: a stale rev gets one catch-up",
      { retry: 2, timeout: 20_000 },
      async () => {
        await withServer("tok-sync", async ({ port, runtime }) => {
          // Simulate the real client's first socket: its URL was frozen before the
          // HTTP bootstrap recorded a revision, so it carries NO ?rev= and the
          // server holds bootstrap-once (no initial frame).
          const c = connectWs(port, "tok-sync", "sync-aaa", "p1", 2);
          await c.opened;
          await delay(60);
          expect(initialState(c)).toBeUndefined(); // bootstrap-once: nothing yet

          // State moves while the client was mid-bootstrap.
          runtime._bumpGit("ws1", "2026-07-15T13:30:00Z");
          runtime._emit("state:updated", runtime.getPayload());
          await delay(40);
          const before = c.messages.filter((m) => m.type === "state:updated").length;

          // The client now hands off its (stale) bootstrap revision. Because the
          // server's coreRevision advanced past it, exactly one catch-up core is
          // sent — closing the missed-update window.
          c.ws.send(JSON.stringify({ type: "state:sync", rev: 0 }));
          expect(await waitUntil(() => c.messages.filter((m) => m.type === "state:updated").length > before)).toBe(
            true,
          );
          const synced = c.messages.filter((m) => m.type === "state:updated").pop()!.payload as AnyState;
          expect(synced.stateProtocol).toBe(2);

          // A current rev (>= server's) triggers no catch-up.
          const after = c.messages.filter((m) => m.type === "state:updated").length;
          c.ws.send(JSON.stringify({ type: "state:sync", rev: 999 }));
          await delay(80);
          expect(c.messages.filter((m) => m.type === "state:updated").length).toBe(after);
          c.ws.close();
        });
      },
    );

    test("interest for a cross-profile resource is silently ignored (no invalidate)", async () => {
      await withServer("tok-int2", async ({ port }) => {
        const c = connectWs(port, "tok-int2", "int2-aaa", "p1", 2);
        await c.opened;
        await delay(40);
        // git:ws2 belongs to p2 — a p1 client's interest must not be honored.
        c.ws.send(JSON.stringify({ type: "resource:interest", resources: ["git:ws2"] }));
        await delay(80);
        expect(c.messages.some((m) => m.type === "resource:invalidate")).toBe(false);
        c.ws.close();
      });
    });

    test("the v2 core is profile-filtered and secret-stripped, echoing the negotiated caps", async () => {
      await withServer("tok-core", async ({ port }) => {
        const res = await apiGet(port, "/api/state", "tok-core", "core-aaa");
        const core = (await res.json()) as AnyState;
        // Bare sp=2 (no explicit caps) implies the full supported capability set.
        expect(core.capabilities).toEqual(["remote-core-v2", "resource-details-v1"]);
        // appState workspaces filtered to the client's profile (p1); legacy alias gone.
        expect(core.appState.workspaces.map((w: AnyState) => w.id)).toEqual(["ws1"]);
        expect(core.appState.projects).toBeUndefined();
        // settings.remoteAccess is reduced to just { enabled } — the tunnel
        // token, host and port are all desktop-only management data and gone.
        expect(core.appState.settings.remoteAccess).toEqual({ enabled: true });
        expect(core.appState.settings.remoteAccess.token).toBeUndefined();
        expect(core.appState.settings.remoteAccess.host).toBeUndefined();
        // A per-broadcast revision is present for the bootstrap→WS handoff.
        expect(typeof core.coreRevision).toBe("number");
      });
    });

    test("explicit caps narrow the contract: without remote-core-v2 the client is NOT slimmed", async () => {
      await withServer("tok-cap", async ({ port }) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
          headers: {
            Authorization: "Bearer tok-cap",
            "X-Strideterm-Client-Id": "cap-aaaa",
            "X-Strideterm-State-Protocol": "2",
            "X-Strideterm-Capabilities": "resource-details-v1",
          },
        });
        const body = (await res.json()) as AnyState;
        // No remote-core-v2 → full composed desktop payload, not the slim core.
        expect(body.stateProtocol).toBeUndefined();
        expect(body.git.workspaces).toBeDefined();
        expect(body.gitSummaries).toBeUndefined();
      });
    });

    test(
      "a v2 socket echoing a STALE bootstrap rev gets one catch-up; a current rev gets none",
      { retry: 2, timeout: 20_000 },
      async () => {
        await withServer("tok-rev", async ({ port }) => {
          // Read the current coreRevision from the HTTP bootstrap.
          const boot = await apiGet(port, "/api/state", "tok-rev", "rev-boot");
          const rev = ((await boot.json()) as AnyState).coreRevision as number;

          // Stale client (rev < current) → server sends ONE catch-up state frame
          // so it never misses a change that landed between bootstrap and connect.
          const stale = connectWs(port, "tok-rev", "rev-stale", "p1", 2, { rev: rev - 1 });
          await stale.opened;
          expect(await waitUntil(() => Boolean(initialState(stale)))).toBe(true);
          expect(initialState(stale).stateProtocol).toBe(2);
          // Deterministic single-transfer: the stale reconnect resyncs with
          // EXACTLY one catch-up core over the WS, never a duplicate frame — and
          // since the client no longer re-fetches /api/state on reconnect, this
          // WS body is the ONLY state transfer of the resync.
          await delay(80);
          expect(stale.messages.filter((m) => m.type === "state:updated").length).toBe(1);

          // Current client (rev == current) → no catch-up (bootstrap-once holds).
          const current = connectWs(port, "tok-rev", "rev-curr", "p1", 2, { rev });
          await current.opened;
          await delay(80);
          expect(initialState(current)).toBeUndefined();

          stale.ws.close();
          current.ws.close();
        });
      },
    );

    test(
      "server-restart recovery: a v2 socket whose rev is AHEAD of coreRevision still gets exactly one catch-up",
      { retry: 2, timeout: 20_000 },
      async () => {
        await withServer("tok-restart", async ({ port }) => {
          // After a server restart the monotonic coreRevision resets low, but a
          // reconnecting client still advertises the (higher) rev it cached from
          // the dead process. A `rev < coreRevision` gate would send nothing and
          // strand that client on state from the dead process; the `!==` gate
          // resyncs it with exactly one fresh core so it always recovers.
          const c = connectWs(port, "tok-restart", "restart-aaa", "p1", 2, { rev: 999_999 });
          await c.opened;
          expect(await waitUntil(() => c.messages.filter((m) => m.type === "state:updated").length === 1)).toBe(true);
          await delay(80);
          // Exactly one catch-up — a resync, not a broadcast loop.
          expect(c.messages.filter((m) => m.type === "state:updated").length).toBe(1);
          expect(initialState(c).stateProtocol).toBe(2);
          c.ws.close();
        });
      },
    );
  });

  describe("notification:target-removed routing", () => {
    test("reaches only clients bound to the event's profile", async () => {
      // Notification history is per-viewer. A client bound to another profile
      // never saw the removed workspace, so purging its history would delete
      // threads that are still perfectly valid for it.
      await withServer("tok-notif", async ({ port, runtime }) => {
        const inProfile = connectWs(port, "tok-notif", "notif-p1", "p1");
        const otherProfile = connectWs(port, "tok-notif", "notif-p2", "p2");
        await inProfile.opened;
        await otherProfile.opened;

        runtime._emit("notification:target-removed", {
          target: "workspace",
          workspaceId: "ws1",
          profileId: "p1",
        });

        expect(
          await waitUntil(() =>
            inProfile.messages.some(
              (m) =>
                m.type === "notification:target-removed" &&
                (m.payload as { workspaceId?: string })?.workspaceId === "ws1",
            ),
          ),
        ).toBe(true);
        await delay(50);
        expect(otherProfile.messages.some((m) => m.type === "notification:target-removed")).toBe(false);
        inProfile.ws.close();
        otherProfile.ws.close();
      });
    });

    test("an event with no profileId is dropped rather than broadcast", async () => {
      await withServer("tok-notif-noprofile", async ({ port, runtime }) => {
        const c = connectWs(port, "tok-notif-noprofile", "notif-np1", "p1");
        await c.opened;

        runtime._emit("notification:target-removed", { target: "workspace", workspaceId: "ws1", profileId: "" });

        await delay(80);
        expect(c.messages.some((m) => m.type === "notification:target-removed")).toBe(false);
        c.ws.close();
      });
    });
  });
});
