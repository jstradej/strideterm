import { afterEach, describe, expect, it, vi } from "vitest";
import { TOKEN, createHarness, fixture, mrRoutes } from "../../test/helpers/gitlab-manager-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";
const TRACE = /\/projects\/3\/jobs\/102\/trace$/;
const SECRET_LINE = "export DEPLOY_PASSWORD=hunter2-not-a-real-secret";

function setup(routes: any[] = []) {
  const h = createHarness({
    routes: [
      ...routes,
      { method: "GET", match: /\/projects\/3\/jobs\/102$/, respond: { json: fixture("job") } },
      ...mrRoutes(),
    ],
  });
  h.seedConnection();
  const logged: unknown[][] = [];
  const capture = (...args: unknown[]) => void logged.push(args);
  (h.manager as any)._log = {
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
    child: () => (h.manager as any)._log,
  };
  return { ...h, logged };
}

describe("GitLabManager.readJobLog", () => {
  it("returns the cleaned tail of a verified job and nothing else leaves the manager", async () => {
    const text = `\u001b[0Ksection_start:1:step\r\u001b[32;1mRunning\u001b[0;m\n${SECRET_LINE}\nline 3\n`;
    const h = setup([
      { method: "GET", match: TRACE, respond: { body: text, headers: { "content-type": "text/plain" } } },
    ]);
    const result = await h.manager.readJobLog(KEY, { jobId: 102 });
    expect(result).toMatchObject({ prKey: KEY, jobId: 102, projectId: 3, truncated: false });
    expect(result.text).toContain("Running");
    expect(result.text).not.toContain("\u001b");
    expect(result.text).not.toContain("section_start");
    expect(result.webUrl).toContain("/-/jobs/102");
    // Not in the snapshot, not in the logger.
    expect(JSON.stringify(h.manager.getSnapshot())).not.toContain("hunter2");
    expect(JSON.stringify(h.logged)).not.toContain("hunter2");
    expect(JSON.stringify(h.logged)).not.toContain(TOKEN);
    expect(h.stub.callsTo(TRACE)[0].headers["private-token"]).toBe(TOKEN);
  });

  it("caps what is read and keeps the tail", async () => {
    const lines = Array.from({ length: 800 }, (_, i) => `log line ${String(i).padStart(4, "0")}`).join("\n");
    const h = setup([{ method: "GET", match: TRACE, respond: { body: lines } }]);
    const result = await h.manager.readJobLog(KEY, { jobId: 102 }, { maxBytes: 2048 });
    expect(result.truncated).toBe(true);
    expect(result.totalBytes).toBe(Buffer.byteLength(lines));
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(2048);
    expect(result.text).toContain("log line 0799");
    expect(result.text).not.toContain("log line 0000");
  });

  it("reports an expired log (404 on the trace) without failing", async () => {
    const h = setup([{ method: "GET", match: TRACE, respond: { status: 404, json: { message: "404 Not Found" } } }]);
    expect(await h.manager.readJobLog(KEY, { jobId: 102 })).toMatchObject({
      expired: true,
      text: "",
      truncated: false,
    });
  });

  it("stops on an aborted signal before any request is made", async () => {
    const h = setup([{ method: "GET", match: TRACE, respond: { body: "x" } }]);
    const controller = new AbortController();
    controller.abort();
    await expect(h.manager.readJobLog(KEY, { jobId: 102 }, { signal: controller.signal })).rejects.toBeTruthy();
    expect(h.stub.callsTo(TRACE)).toHaveLength(0);
  });

  it("follows a redirect to object storage without the token, and refuses an https to http downgrade", async () => {
    const storage = "https://storage.example.net/artifacts/log.txt";
    const ok = setup([
      { method: "GET", match: TRACE, respond: { status: 302, headers: { location: storage } } },
      { method: "GET", match: /storage\.example\.net/, respond: { body: "from storage\n" } },
    ]);
    expect((await ok.manager.readJobLog(KEY, { jobId: 102 })).text).toBe("from storage\n");
    const hop = ok.stub.callsTo(/storage\.example\.net/)[0];
    expect(hop.headers["private-token"]).toBeUndefined();
    expect(hop.redirect).toBe("manual");

    const downgrade = setup([
      {
        method: "GET",
        match: TRACE,
        respond: { status: 302, headers: { location: "http://storage.example.net/log" } },
      },
    ]);
    await expect(downgrade.manager.readJobLog(KEY, { jobId: 102 })).rejects.toThrow(/downgrades to http/);
    expect(downgrade.stub.callsTo(/storage\.example\.net/)).toHaveLength(0);
  });

  it("refuses a job that is not in one of the MR's pipelines, before the token reaches its trace", async () => {
    const otherPipeline = { ...fixture<any>("job"), pipeline: { ...fixture<any>("job").pipeline, id: 999 } };
    const foreign = setup([
      { method: "GET", match: /\/projects\/3\/jobs\/102$/, respond: { json: otherPipeline } },
      { method: "GET", match: TRACE, respond: { body: "secret" } },
    ]);
    await expect(foreign.manager.readJobLog(KEY, { jobId: 102 })).rejects.toThrow(/does not belong/);
    expect(foreign.stub.callsTo(/\/trace$/)).toHaveLength(0);

    // A project the MR has no pipeline in.
    const project = setup([{ method: "GET", match: /\/trace$/, respond: { body: "secret" } }]);
    await expect(project.manager.readJobLog(KEY, { jobId: 102, projectId: 99 })).rejects.toThrow(
      /not one of this merge request/,
    );
    expect(project.stub.callsTo(/\/trace$/)).toHaveLength(0);

    // A job GitLab does not know.
    const unknown = setup([
      { method: "GET", match: /\/jobs\/555$/, respond: { status: 404, json: { message: "404 Not found" } } },
    ]);
    await expect(unknown.manager.readJobLog(KEY, { jobId: 555 })).rejects.toThrow();
    expect(unknown.stub.callsTo(/\/trace$/)).toHaveLength(0);
  });

  it("strips ANSI colours, cursor movement, OSC hyperlinks, BEL and GitLab section markers from the text", async () => {
    const raw =
      "\u001b[0Ksection_start:1700000000:build[collapsed=true]\r\u001b[0K\u001b[36;1mBuilding\u001b[0;m\n" +
      "\u001b[1A\u001b[2K\u001b]8;;https://evil.example/x\u0007link text\u001b]8;;\u0007 done\u0007\n" +
      "\u001b]0;window title\u0007plain tail\n";
    const h = setup([{ method: "GET", match: TRACE, respond: { body: raw } }]);
    const { text } = await h.manager.readJobLog(KEY, { jobId: 102 });
    expect(text).not.toMatch(/[\u001b\u0007]/);
    expect(text).not.toContain("section_start");
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("window title");
    expect(text).toContain("Building");
    expect(text).toContain("link text done");
    expect(text).toContain("plain tail");
  });

  describe("deadline (the mobile relay cancels a request that has not answered after 30 s)", () => {
    afterEach(() => vi.useRealTimers());

    it("answers within the budget with the tail read so far when the trace stalls", async () => {
      vi.useFakeTimers();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("\u001b[32mfirst line\u001b[0m\nsecond line\n"));
          // never closes: a stalled server
        },
      });
      const h = setup([{ method: "GET", match: TRACE, respond: { body } }]);
      const pending = h.manager.readJobLog(KEY, { jobId: 102 });
      await vi.advanceTimersByTimeAsync(15_100);
      const result = await pending;
      expect(result).toMatchObject({ truncated: true, timedOut: true, jobId: 102 });
      expect(result.text).toContain("second line");
      expect(result.text).not.toContain("\u001b");
    });

    it("fails fast (not after 30 s) when verifying the job itself stalls", async () => {
      vi.useFakeTimers();
      const h = setup([
        { method: "GET", match: /\/projects\/3\/jobs\/102$/, respond: () => new Promise(() => {}) as never },
        { method: "GET", match: TRACE, respond: { body: "never reached" } },
      ]);
      const pending = h.manager.readJobLog(KEY, { jobId: 102 });
      const assertion = expect(pending).rejects.toThrow(/took too long/);
      await vi.advanceTimersByTimeAsync(15_100);
      await assertion;
      expect(h.stub.callsTo(TRACE)).toHaveLength(0);
    });
  });

  it("refuses a caller from another profile", async () => {
    const h = setup();
    await expect(h.manager.readJobLog(KEY, { jobId: 102 }, { callerProfileId: "other" })).rejects.toThrow(
      /Cross-profile refused/,
    );
    expect(h.stub.calls).toHaveLength(0);
  });
});

describe("GitLabManager.rerunCheck / cancelCheck", () => {
  const retry = (path: RegExp) => ({ method: "POST", match: path, respond: { status: 201, json: {} } });

  it("retries a job of the current pipeline and a whole pipeline, then reloads the detail", async () => {
    const h = setup([retry(/\/jobs\/102\/retry$/), retry(/\/pipelines\/77\/retry$/)]);
    const detail = await h.manager.rerunCheck(KEY, { kind: "job", jobId: 102, projectId: 3 });
    expect(h.stub.callsTo(/\/jobs\/102\/retry$/, "POST")).toHaveLength(1);
    expect(detail.checks).toBeTruthy();
    await h.manager.rerunCheck(KEY, { kind: "pipeline", pipelineId: 77, projectId: 3 });
    expect(h.stub.callsTo(/\/pipelines\/77\/retry$/, "POST")).toHaveLength(1);
  });

  it("refuses to rerun a pipeline that is not for the MR's current commit", async () => {
    const stale = [{ ...fixture<any[]>("pipelines-mr")[0], id: 70, sha: "d".repeat(40) }];
    const h = setup([
      { method: "GET", match: /\/merge_requests\/12\/pipelines/, respond: { json: stale } },
      retry(/\/pipelines\/70\/retry$/),
    ]);
    await expect(h.manager.rerunCheck(KEY, { kind: "pipeline", pipelineId: 70 })).rejects.toThrow(
      /not for the merge request's current commit/,
    );
    expect(h.stub.callsTo(/\/retry$/)).toHaveLength(0);
    // An id that is no pipeline of this MR at all.
    await expect(h.manager.rerunCheck(KEY, { kind: "pipeline", pipelineId: 12345 })).rejects.toThrow(/does not belong/);
  });

  it("cancels a job and a pipeline through their own endpoints, and refuses external statuses", async () => {
    const h = setup([retry(/\/jobs\/102\/cancel$/), retry(/\/pipelines\/77\/cancel$/)]);
    await h.manager.cancelCheck(KEY, { kind: "job", jobId: 102 });
    expect(h.stub.callsTo(/\/jobs\/102\/cancel$/, "POST")).toHaveLength(1);
    await h.manager.cancelCheck(KEY, { kind: "pipeline", pipelineId: 77 });
    expect(h.stub.callsTo(/\/pipelines\/77\/cancel$/, "POST")).toHaveLength(1);
    await expect(h.manager.cancelCheck(KEY, { kind: "status" as any })).rejects.toThrow(/Only a pipeline or a job/);
  });

  it("does not write anything for a cross-profile caller", async () => {
    const h = setup([retry(/\/retry$/)]);
    await expect(h.manager.rerunCheck(KEY, { kind: "job", jobId: 102 }, { callerProfileId: "other" })).rejects.toThrow(
      /Cross-profile refused/,
    );
    expect(h.stub.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });
});
