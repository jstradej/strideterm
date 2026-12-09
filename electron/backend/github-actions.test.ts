import { describe, expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-http-error.js";
import {
  prepareGitHubActionsCommand,
  readGitHubActionsCatalog,
  readGitHubActionsJobLog,
  readGitHubCheckDetail,
} from "./github-actions.js";

const headSha = "a".repeat(40);
const root = "/repos/acme/widgets";
const apiBase = "https://api.github.com";
const location = "https://productionresultssa01.blob.core.windows.net/results/log?signature=signed";
const token = "github_pat_mock_secret";

function fixture({
  checkSha = headSha,
  jobId = 56,
  runAttempt = 2 as number | null,
  suite = 45,
  source = "github-actions",
  detailsUrl = "https://github.com/acme/widgets/actions/runs/50/job/56",
  pullUrl = `${apiBase}${root}/pulls/42`,
  redirect = location,
  logText = "step \u001b[0moutput",
} = {}) {
  const read = vi.fn(async (path: string): Promise<unknown> => {
    switch (path) {
      case `${root}/check-runs/13`:
        return {
          id: 13,
          head_sha: checkSha,
          check_suite: { id: 45 },
          app: { slug: source },
          details_url: detailsUrl,
          output: { title: "Test", summary: null, text: null },
        };
      case `${root}/actions/jobs/56`:
        return {
          id: jobId,
          head_sha: headSha,
          run_id: 50,
          run_attempt: runAttempt ?? undefined,
          check_run_url: `${apiBase}${root}/check-runs/13`,
          name: "test",
          status: "completed",
          conclusion: "failure",
        };
      case `${root}/actions/runs/50`:
      case `${root}/actions/runs/50/attempts/2`:
        return {
          id: 50,
          run_attempt: 2,
          status: "completed",
          conclusion: "failure",
          check_suite_id: suite,
          head_sha: headSha,
          event: "pull_request",
          pull_requests: [{ number: 42, url: pullUrl }],
        };
      case `${root}/actions/runs/50/attempts/1`:
        return {
          id: 50,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          check_suite_id: 45,
          head_sha: headSha,
          event: "pull_request",
          pull_requests: [{ number: 42, url: pullUrl }],
        };
      case `${root}/actions/runs/50/attempts/1/jobs?per_page=100&page=1`:
        return {
          total_count: 2,
          jobs: [
            { id: 55, run_id: 50, head_sha: headSha, name: "test", status: "completed", conclusion: "success" },
            { id: 99, run_id: 99, head_sha: headSha, name: "foreign", status: "completed", conclusion: "failure" },
          ],
        };
      case `${root}/actions/runs/50/attempts/2/jobs?per_page=100&page=1`:
        return {
          total_count: 1,
          jobs: [{ id: 56, run_id: 50, head_sha: headSha, name: "test", status: "completed", conclusion: "failure" }],
        };
      default:
        throw new Error(`Unexpected API call ${path}`);
    }
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: redirect } }))
    .mockResolvedValueOnce(new Response(logText, { headers: { "content-type": "text/plain" } }));
  const controller = new AbortController();
  const run = (includeLog = true, comparePrevious = false, annotationPage?: { page: number; total: number }) =>
    readGitHubCheckDetail({
      fetchImpl,
      read,
      apiBase,
      hostUrl: "https://github.com",
      token,
      repository: { owner: "acme", repo: "widgets" },
      checkRunId: 13,
      pullNumber: 42,
      headSha,
      includeLog,
      comparePrevious,
      annotationPage,
      signal: controller.signal,
    });
  return { run, read, fetchImpl, controller };
}

describe("GitHub Actions check detail", () => {
  test("compares the adjacent verified attempts only when requested, without downloading logs", async () => {
    const { run, read, fetchImpl } = fixture();
    expect((await run(false)).comparison).toBeUndefined();
    expect(read.mock.calls.some(([path]) => path.includes("/attempts/1"))).toBe(false);

    await expect(run(false, true)).resolves.toMatchObject({
      comparison: {
        state: "available",
        previous: {
          attempt: 1,
          url: "https://github.com/acme/widgets/actions/runs/50/attempts/1",
          sha: headSha,
          outcome: "success",
          partial: true,
          jobs: [{ id: 55, conclusion: "success" }],
        },
        current: {
          attempt: 2,
          url: "https://github.com/acme/widgets/actions/runs/50/attempts/2",
          sha: headSha,
          outcome: "failure",
          partial: false,
          jobs: [{ id: 56, conclusion: "failure" }],
        },
      },
    });
    expect((await run(false, true)).comparison).not.toHaveProperty("jobChanges");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("reads the current and previous attempt together", async () => {
    const { run, read } = fixture();
    const answer = read.getMockImplementation()!;
    const started: string[] = [];
    const gates: Array<() => void> = [];
    read.mockImplementation(async (path: string) => {
      if (/\/attempts\/[12]$/.test(path)) {
        started.push(path);
        await new Promise<void>((resolve) => gates.push(resolve));
      }
      return answer(path);
    });
    const comparison = run(false, true);
    // Both attempts are requested before either answered.
    await vi.waitFor(() => expect(started).toHaveLength(2));
    for (const gate of gates) gate();
    await expect(comparison).resolves.toMatchObject({ comparison: { state: "available" } });
  });

  test("a failing previous-attempt read does not surface when the current attempt is rejected first", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { run, read } = fixture({ suite: 99 });
      const answer = read.getMockImplementation()!;
      read.mockImplementation(async (path: string) => {
        if (path.endsWith("/attempts/1")) throw new Error("previous attempt unavailable");
        return answer(path);
      });
      await expect(run(false, true)).rejects.toThrow(/did not confirm the workflow attempt/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("omits a repeated job identity from an attempt comparison", async () => {
    const { run, read } = fixture();
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (path) => {
      if (!path.includes("/attempts/1/jobs?")) return original(path);
      const job = { id: 55, run_id: 50, head_sha: headSha, name: "test", status: "completed", conclusion: "success" };
      return { total_count: 2, jobs: [job, { ...job, conclusion: "failure" }] };
    });
    const result = await run(false, true);
    expect(result.comparison).toMatchObject({
      state: "available",
      previous: { partial: true, jobs: [] },
      current: { jobs: [{ id: 56 }] },
    });
    expect(result.comparison).not.toHaveProperty("jobChanges");
  });

  test("reports verified job and selected step transitions while keeping ambiguous names separate", async () => {
    const { run, read } = fixture();
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (path) => {
      if (!path.includes("/jobs?")) return original(path);
      const current = path.includes("/attempts/2/");
      const job = (id: number, name: string) => ({
        id,
        run_id: 50,
        head_sha: headSha,
        name,
        status: "completed",
        conclusion: current ? "failure" : "success",
        steps: [
          { number: 1, name: "Run tests", status: "completed", conclusion: current ? "success" : "failure" },
          { number: 2, name: "Repeated step", status: "completed", conclusion: "success" },
          { number: 3, name: "Repeated step", status: "completed", conclusion: "failure" },
        ],
      });
      return {
        total_count: current ? 2 : 3,
        jobs: current ? [job(56, "test"), job(57, "matrix")] : [job(55, "test"), job(53, "matrix"), job(54, "matrix")],
      };
    });

    const { comparison } = await run(false, true);
    expect(comparison?.state).toBe("available");
    if (comparison?.state !== "available") throw new Error("Missing attempt comparison");
    expect(comparison.previous.jobs.map(({ id, unmatched }) => [id, unmatched])).toEqual([
      [55, undefined],
      [53, true],
      [54, true],
    ]);
    expect(comparison.current.jobs).toContainEqual(expect.objectContaining({ id: 57, unmatched: true }));
    expect(comparison.previous.jobs.filter((job) => job.supersededByAttempt).map((job) => job.id)).toEqual([55]);
    expect(comparison.previous.jobs.find((job) => job.id === 55)?.supersededByAttempt).toBe(2);
    expect(comparison.selectedJob).toEqual({
      runId: 50,
      previous: { attempt: 1, jobId: 55, outcome: "success" },
      current: { attempt: 2, jobId: 56, outcome: "failure" },
    });
    expect(comparison.jobChanges).toEqual([{ name: "test", previous: "success", current: "failure" }]);
    expect(comparison.unmatchedSelectedJobSteps).toEqual([
      { attempt: 1, number: 2, name: "Repeated step", outcome: "success" },
      { attempt: 1, number: 3, name: "Repeated step", outcome: "failure" },
      { attempt: 2, number: 2, name: "Repeated step", outcome: "success" },
      { attempt: 2, number: 3, name: "Repeated step", outcome: "failure" },
    ]);
    expect(comparison.selectedJobStepChanges).toEqual([{ name: "Run tests", previous: "failure", current: "success" }]);
  });

  test("keeps the job comparison without comparing contradictory step numbers", async () => {
    const { run, read } = fixture();
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (path) => {
      if (!path.includes("/jobs?")) return original(path);
      const current = path.includes("/attempts/2/");
      const steps = [{ number: 1, name: "Run tests", status: "completed", conclusion: "success" }];
      if (current) steps.push({ ...steps[0], name: "Different step" });
      return {
        total_count: 1,
        jobs: [
          {
            id: current ? 56 : 55,
            run_id: 50,
            head_sha: headSha,
            name: "test",
            status: "completed",
            conclusion: "success",
            steps,
          },
        ],
      };
    });
    const { comparison } = await run(false, true);
    expect(comparison).toMatchObject({ state: "available", selectedJob: { runId: 50 } });
    expect(comparison).not.toHaveProperty("selectedJobStepChanges");
    expect(comparison).not.toHaveProperty("unmatchedSelectedJobSteps");
  });

  test("propagates credential rejection from an optional attempt comparison", async () => {
    const { run, read } = fixture();
    const original = read.getMockImplementation()!;
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    read.mockImplementation(async (path) => {
      if (path.endsWith("/attempts/1")) throw denied;
      return original(path);
    });
    await expect(run(false, true)).rejects.toBe(denied);
  });

  test("opens the confirmed attempt and only sends credentials to GitHub API", async () => {
    const { run, fetchImpl } = fixture({ logText: `\u001b[31mred\u001b[0m ${token}` });
    await expect(run()).resolves.toMatchObject({
      job: { id: 56, runId: 50, attempt: 2, sha: headSha },
      log: { text: "red [redacted]", truncated: false, capped: false },
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      new URL(`${apiBase}${root}/actions/jobs/56/logs`),
      expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(2, new URL(location), {
      redirect: "error",
      credentials: "omit",
      signal: expect.any(AbortSignal),
    });
  });

  test("confirms job membership through the attempt job list when the job has no attempt", async () => {
    const { run, read } = fixture({ runAttempt: null });
    await expect(run(false)).resolves.toMatchObject({ job: { id: 56, attempt: 2 } });
    expect(read).toHaveBeenCalledWith(
      `${root}/actions/runs/50/attempts/2/jobs?per_page=100&page=1`,
      expect.any(AbortSignal),
    );
  });

  test("returns external check output without fetching an Actions job", async () => {
    const { run, fetchImpl, read } = fixture({ source: "external-ci" });
    await expect(run()).resolves.toEqual({
      output: { title: "Test", summary: undefined, text: undefined, source: "external-ci" },
      job: null,
      log: null,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([
    { checkSha: "different" },
    { jobId: 57 },
    { suite: 46 },
    { pullUrl: `${apiBase}/repos/acme/other/pulls/42` },
  ])("refuses mismatched metadata (%j) before downloading logs", async (overrides) => {
    const { run, fetchImpl } = fixture(overrides);
    await expect(run()).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([{ run_id: 99 }, { head_sha: "foreign-head" }, { run_attempt: 1 }])(
    "rejects fallback job membership with inconsistent identity (%o)",
    async (change) => {
      const { run, read, fetchImpl } = fixture({ runAttempt: null });
      const original = read.getMockImplementation()!;
      read.mockImplementation(async (path) => {
        if (!path.includes("/attempts/2/jobs?")) return original(path);
        return {
          total_count: 1,
          jobs: [
            {
              id: 56,
              run_id: 50,
              head_sha: headSha,
              name: "test",
              status: "completed",
              conclusion: "failure",
              ...change,
            },
          ],
        };
      });
      await expect(run()).rejects.toThrow("did not confirm the attempt");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  test("rejects fallback attempt discovery before listing jobs for an unverified run", async () => {
    const { run, read, fetchImpl } = fixture({ runAttempt: null, suite: 46 });
    await expect(run()).rejects.toThrow("did not confirm the workflow run");
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      `${root}/check-runs/13`,
      `${root}/actions/jobs/56`,
      `${root}/actions/runs/50`,
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each(["not a URL", "https://user@github.com/acme/widgets/actions/runs/50/job/56"])(
    "preserves check output when its Actions link cannot be used (%s)",
    async (detailsUrl) => {
      const { run, read, fetchImpl } = fixture({ detailsUrl });
      await expect(run()).resolves.toMatchObject({ output: { title: "Test" }, job: null, log: null });
      expect(read).toHaveBeenCalledOnce();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  test("an authenticated job-log request can report a rejected GitHub token", async () => {
    const { run, fetchImpl } = fixture();
    fetchImpl.mockReset().mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(run()).rejects.toBeInstanceOf(GitHubHttpError);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test("a signed log download failure is scoped to the download", async () => {
    const { run, fetchImpl } = fixture();
    fetchImpl
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(run()).rejects.not.toBeInstanceOf(GitHubHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("keeps the transport exception out of log request errors", async () => {
    const { run, fetchImpl } = fixture();
    fetchImpl.mockReset().mockRejectedValueOnce(new Error(`Request failed with ${token}`));
    await expect(run()).rejects.toThrow(/^GitHub job log request failed\.$/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test("refuses unsupported redirected hosts", async () => {
    const { run, fetchImpl } = fixture({ redirect: "https://internal.example/log" });
    await expect(run()).rejects.toThrow("unsupported");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("does not fetch log data until requested and caps the transferred excerpt", async () => {
    const { run, fetchImpl } = fixture({ logText: "a".repeat(2 * 1024 * 1024 + 30) });
    await expect(run(false)).resolves.toMatchObject({ log: null });
    expect(fetchImpl).not.toHaveBeenCalled();
    const detail = await run(true);
    expect(detail.log).toMatchObject({ capped: true, truncated: true });
    expect(detail.log?.text.length).toBe(64 * 1024);
  });

  test("passes cancellation to the log request", async () => {
    const { run, fetchImpl, controller } = fixture();
    fetchImpl.mockReset().mockImplementationOnce(async (_url, init) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      throw new Error("unreachable");
    });
    await expect(run()).rejects.toHaveProperty("name", "AbortError");
  });
});

test.each([1, 2])("rejects Actions metadata from a different repository on attempt %s", async (attempt) => {
  const { read, run, fetchImpl } = fixture();
  const original = read.getMockImplementation()!;
  read.mockImplementation(async (path) => {
    const result = await original(path);
    if (path === `${root}/actions/runs/50/attempts/${attempt}`) {
      return { ...(result as object), repository: { full_name: "someone/fork" } };
    }
    return result;
  });
  if (attempt === 2) {
    await expect(run(true)).rejects.toThrow("did not confirm the workflow attempt");
  } else {
    await expect(run(false, true)).resolves.toMatchObject({ comparison: { state: "unavailable" } });
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("discards a late check response after cancellation before making more reads", async () => {
  const { read, run, controller, fetchImpl } = fixture();
  const original = read.getMockImplementation()!;
  read.mockImplementationOnce(async (path) => {
    const check = await original(path);
    controller.abort();
    return check;
  });
  await expect(run()).rejects.toHaveProperty("name", "AbortError");
  expect(read).toHaveBeenCalledOnce();
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("loads a requested annotation page without fetching a job or log", async () => {
  const { read, run, fetchImpl } = fixture();
  const original = read.getMockImplementation()!;
  const annotationPath = `${root}/check-runs/13/annotations?per_page=50&page=3`;
  read.mockImplementation(async (path) => {
    if (path === annotationPath) {
      return [
        { path: "src/widgets.ts", start_line: 7, end_line: 7, annotation_level: "notice", message: "Later annotation" },
      ];
    }
    const check = (await original(path)) as { output: Record<string, unknown> };
    return { ...check, output: { ...check.output, annotations_count: 101 } };
  });
  await expect(run(false, false, { page: 3, total: 101 })).resolves.toMatchObject({
    annotations: { total: 101, state: "complete", items: [{ message: "Later annotation" }] },
    job: null,
    log: null,
  });
  expect(read.mock.calls.map(([path]) => path)).toEqual([
    `${root}/check-runs/13`,
    annotationPath,
    `${root}/check-runs/13`,
  ]);
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(run(false, false, { page: 3, total: 102 })).rejects.toThrow("annotations changed");
});

test("rejects a job when the check changes during Actions lookup", async () => {
  const { read, run, fetchImpl } = fixture();
  const original = read.getMockImplementation()!;
  let attemptRead = false;
  read.mockImplementation(async (path) => {
    const result = await original(path);
    if (path === `${root}/actions/runs/50/attempts/2`) attemptRead = true;
    if (path === `${root}/check-runs/13` && attemptRead) {
      return {
        ...(result as Record<string, unknown>),
        details_url: "https://github.com/acme/widgets/actions/runs/50/job/57",
      };
    }
    return result;
  });
  await expect(run()).rejects.toThrow("check changed while loading the job");
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([
  { change: { check_suite: { id: 99 } }, page: undefined },
  { change: { check_suite: { id: 99 } }, page: { page: 3, total: 101 } },
  { change: { app: { slug: "external-ci" } }, page: { page: 3, total: 101 } },
  { change: { details_url: "https://github.com/acme/widgets/actions/runs/99/job/100" }, page: { page: 3, total: 101 } },
])("rejects annotations if check identity changes during the page read (%o)", async ({ change, page }) => {
  const { read, run } = fixture();
  const original = read.getMockImplementation()!;
  let pageRead = false;
  read.mockImplementation(async (path) => {
    if (path.includes("/annotations?")) {
      pageRead = true;
      return [{ path: "src/widgets.ts", start_line: 7, end_line: 7, annotation_level: "notice", message: "Later" }];
    }
    const check = (await original(path)) as { output: Record<string, unknown> };
    return { ...check, ...(pageRead && change), output: { ...check.output, annotations_count: 101 } };
  });
  await expect(run(false, false, page)).rejects.toThrow("annotations changed");
  expect(pageRead).toBe(true);
});

test.each([false, true])(
  "loads scoped annotations and preserves the check if the annotation endpoint fails (%s)",
  async (fail) => {
    const { read, run } = fixture({ source: "external-ci" });
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (path) => {
      if (path === `${root}/check-runs/13/annotations?per_page=50&page=1`) {
        if (fail) throw new Error("Permission denied");
        return [
          { path: "src/widgets.ts", start_line: 7, end_line: 9, annotation_level: "failure", message: "Invalid type" },
        ];
      }
      const result = await original(path);
      if (path === `${root}/check-runs/13`) {
        const check = result as { output: Record<string, unknown> };
        return { ...check, output: { ...check.output, annotations_count: 2 } };
      }
      return result;
    });
    await expect(run(false)).resolves.toMatchObject({
      output: { title: "Test" },
      annotations: {
        total: 2,
        state: fail ? "unavailable" : "partial",
        items: fail
          ? []
          : [{ path: "src/widgets.ts", startLine: 7, endLine: 9, level: "failure", message: "Invalid type" }],
      },
    });
  },
);

describe("GitHub Actions catalog", () => {
  const scope = { connectionId: "gh", repository: "acme/widgets" };
  const hostUrl = "https://github.com";
  const run = {
    id: 50,
    workflow_id: 16,
    check_suite_id: 45,
    head_sha: headSha,
    head_branch: "feature/x",
    head_repository: { full_name: "someone/fork" },
    repository: { full_name: "acme/widgets" },
    run_attempt: 2,
    display_title: "Build",
    status: "completed",
    conclusion: "failure",
    created_at: "2026-03-17T10:00:00Z",
    event: "pull_request",
    pull_requests: [{ number: 42, base: { repo: { url: `${apiBase}${root}` } } }, { number: 91 }],
  };

  const rerunTarget = { ...scope, runId: 50, attempt: 2, headSha };
  const fullRun = { ...run, repository: { ...run.repository, id: 12 }, actor: { login: "original-author" } };
  const rerunPath = `${root}/actions/runs/50`;
  function rerunReads(runResult = fullRun, push = true) {
    return vi.fn(async (path: string) => {
      if (path === rerunPath) return runResult;
      if (path === root) return { id: 12, full_name: scope.repository, permissions: { push } };
      if (path === "/user") return { id: 501, login: "operator" };
      return {
        id: 16,
        name: "CI",
        path: ".github/workflows/ci.yml",
        state: "active",
        url: `${apiBase}${root}/actions/workflows/16`,
      };
    });
  }

  test("verifies the rerun preview and submits only the failed-jobs endpoint", async () => {
    const read = rerunReads();
    const post = vi.fn(async () => "accepted" as const);
    const plan = await prepareGitHubActionsCommand(rerunTarget, apiBase, read);
    expect(plan.target).toMatchObject({
      account: "operator",
      actor: "original-author",
      repository: "acme/widgets",
      headRepository: "someone/fork",
      workflow: "CI",
      branch: "feature/x",
      event: "pull_request",
      headSha,
      runId: 50,
      attempt: 2,
    });
    expect(post).not.toHaveBeenCalled();
    await expect(plan.submit(post)).resolves.toBe("accepted");
    expect(post).toHaveBeenCalledExactlyOnceWith(`${rerunPath}/rerun-failed-jobs`);
  });

  test("refuses read-only access, an older attempt, and a substituted repository ID", async () => {
    await expect(prepareGitHubActionsCommand(rerunTarget, apiBase, rerunReads(fullRun, false))).rejects.toThrow(
      /write access/,
    );
    await expect(prepareGitHubActionsCommand({ ...rerunTarget, attempt: 1 }, apiBase, rerunReads())).rejects.toThrow(
      /latest eligible attempt/,
    );
    const otherRun = { ...fullRun, repository: { ...fullRun.repository, id: 99 } };
    await expect(prepareGitHubActionsCommand(rerunTarget, apiBase, rerunReads(otherRun))).rejects.toThrow(
      /latest eligible attempt/,
    );
  });

  test.each([
    [fullRun, "uncertain"],
    [{ ...fullRun, run_attempt: 3, head_sha: "b".repeat(40) }, "uncertain"],
    [{ ...fullRun, run_attempt: 3, head_branch: "another-branch" }, "uncertain"],
    [{ ...fullRun, run_attempt: 3 }, "observed"],
  ])("reads once and never repeats an ambiguous POST (outcome %j = %s)", async (current, outcome) => {
    const read = rerunReads();
    const plan = await prepareGitHubActionsCommand(rerunTarget, apiBase, read);
    read.mockResolvedValueOnce(current);
    const post = vi.fn(async () => {
      throw new Error("Connection reset");
    });
    await expect(plan.submit(post)).resolves.toBe(outcome);
    expect(post).toHaveBeenCalledOnce();
    expect(read).toHaveBeenLastCalledWith(rerunPath);
  });

  test("reports revoked credentials during reconciliation without retrying the Actions write", async () => {
    const read = rerunReads();
    const plan = await prepareGitHubActionsCommand(rerunTarget, apiBase, read);
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    read.mockRejectedValueOnce(denied);
    const post = vi.fn().mockRejectedValue(new Error("Connection reset"));
    const onAuthenticationFailure = vi.fn().mockResolvedValue(undefined);
    await expect(plan.submit(post, onAuthenticationFailure)).resolves.toBe("uncertain");
    expect(post).toHaveBeenCalledOnce();
    expect(onAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(denied);
  });

  test("reruns all jobs on a completed run using the workflow rerun endpoint", async () => {
    const plan = await prepareGitHubActionsCommand(
      { ...rerunTarget, action: "rerun-all-jobs" },
      apiBase,
      rerunReads({ ...fullRun, conclusion: "success" }),
    );
    const post = vi.fn(async () => "accepted" as const);
    await expect(plan.submit(post)).resolves.toBe("accepted");
    expect(post).toHaveBeenCalledExactlyOnceWith(`${rerunPath}/rerun`);
  });

  test("reruns only a completed job verified in the current attempt", async () => {
    const job = {
      id: 55,
      run_id: 50,
      run_attempt: 2,
      head_sha: headSha,
      name: "Unit tests",
      status: "completed",
      conclusion: "success",
    };
    let jobs = [job];
    const fixtures = rerunReads();
    const read = async (path: string) => {
      if (path === `${rerunPath}/attempts/2`) return fullRun;
      if (path.startsWith(`${rerunPath}/attempts/2/jobs`)) return { total_count: jobs.length, jobs };
      return fixtures(path);
    };
    const target = { ...rerunTarget, action: "rerun-job" as const, jobId: 55 };
    const plan = await prepareGitHubActionsCommand(target, apiBase, read);
    expect(plan.target.job).toEqual({ id: 55, name: "Unit tests" });
    const post = vi.fn(async () => "accepted" as const);
    await expect(plan.assertRunCurrent()).resolves.toBeUndefined();
    await expect(plan.submit(post)).resolves.toBe("accepted");
    expect(post).toHaveBeenCalledExactlyOnceWith(`${root}/actions/jobs/55/rerun`);
    jobs = [{ ...job, run_attempt: 1 }];
    await expect(plan.assertRunCurrent()).rejects.toThrow(/confirm the job/);
    jobs = [{ ...job, name: "Different job" }];
    await expect(plan.assertRunCurrent()).rejects.toThrow(/confirmed GitHub job changed/);
    await expect(prepareGitHubActionsCommand({ ...target, jobId: 56 }, apiBase, read)).rejects.toThrow(
      /confirm the job/,
    );
  });

  test("verifies the job and the run, repository, account and workflow reads together", async () => {
    const job = {
      id: 55,
      run_id: 50,
      run_attempt: 2,
      head_sha: headSha,
      name: "Unit tests",
      status: "completed",
      conclusion: "success",
    };
    const fixtures = rerunReads();
    let failAccount = false;
    let jobStatus = "completed";
    let jobsRead = false;
    let accountReadBeforeJobs = false;
    let armed = false;
    const read = async (path: string) => {
      if (path === `${rerunPath}/attempts/2`) return fullRun;
      if (path.startsWith(`${rerunPath}/attempts/2/jobs`)) {
        if (armed) {
          // Sequentially, "/user" is only requested after this read; give it a chance to start first.
          await new Promise((resolve) => setTimeout(resolve, 20));
          jobsRead = true;
        }
        return { total_count: 1, jobs: [{ ...job, status: jobStatus }] };
      }
      if (failAccount && path === "/user") throw new Error("account read failed");
      if (armed && path === "/user" && !jobsRead) accountReadBeforeJobs = true;
      return fixtures(path);
    };
    const plan = await prepareGitHubActionsCommand({ ...rerunTarget, action: "rerun-job", jobId: 55 }, apiBase, read);
    armed = true;
    await expect(plan.assertRunCurrent()).resolves.toBeUndefined();
    expect(accountReadBeforeJobs).toBe(true);
    // The job check still reports first when both gates fail.
    failAccount = true;
    jobStatus = "in_progress";
    await expect(plan.assertRunCurrent()).rejects.toThrow(/confirm the job/);
    jobStatus = "completed";
    await expect(plan.assertRunCurrent()).rejects.toThrow(/account read failed/);
  });

  test("cancels the current running attempt and verifies cancellation after an ambiguous response", async () => {
    const read = rerunReads({ ...fullRun, status: "in_progress", conclusion: "failure" });
    const target = { ...rerunTarget, action: "cancel-run" as const };
    const plan = await prepareGitHubActionsCommand(target, apiBase, read);
    read.mockResolvedValueOnce({ ...fullRun, conclusion: "cancelled" });
    const post = vi.fn(async () => {
      throw new Error("Connection reset");
    });
    await expect(plan.submit(post)).resolves.toBe("observed");
    expect(post).toHaveBeenCalledExactlyOnceWith(`${rerunPath}/cancel`);
    await expect(prepareGitHubActionsCommand(target, apiBase, rerunReads())).rejects.toThrow(/latest eligible attempt/);
  });

  test("scopes run filters, pagination, and provider links to the selected repository", async () => {
    const read = vi.fn().mockResolvedValue({
      total_count: 70,
      workflow_runs: [run, { ...run, id: 51, repository: { full_name: "someone/other" } }],
    });
    const signal = new AbortController().signal;
    const result = await readGitHubActionsCatalog({
      request: {
        ...scope,
        kind: "runs",
        workflowId: 16,
        page: 2,
        branch: "feature/x",
        status: "failure",
        from: "2026-03-01",
        to: "2026-03-31",
      },
      read,
      apiBase,
      hostUrl,
      signal,
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(
      `${root}/actions/workflows/16/runs?per_page=20&page=2&branch=feature%2Fx&status=failure&created=2026-03-01..2026-03-31`,
      signal,
    );
    expect(result).toEqual({
      kind: "runs",
      nextPage: 3,
      partial: true,
      items: [
        {
          id: 50,
          workflowId: 16,
          name: "Build",
          branch: "feature/x",
          headSha,
          event: "pull_request",
          state: "failure",
          createdAt: run.created_at,
          attempt: 2,
          url: `${hostUrl}/acme/widgets/actions/runs/50`,
          pullRequestUrls: [{ number: 42, url: `${hostUrl}/acme/widgets/pull/42` }],
        },
      ],
    });
  });

  test("downloads only a job verified in the specific attempt and omits credentials on the redirect", async () => {
    const job = {
      id: 55,
      run_id: 50,
      run_attempt: 1,
      head_sha: headSha,
      name: "Unit tests",
      status: "completed",
      conclusion: "failure",
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce({ ...run, run_attempt: 1 })
      .mockResolvedValueOnce({ total_count: 1, jobs: [job] });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }))
      .mockResolvedValueOnce(new Response(`failed with ${token}`, { headers: { "Content-Type": "text/plain" } }));
    const signal = new AbortController().signal;
    await expect(
      readGitHubActionsJobLog({
        request: { ...scope, runId: 50, attempt: 1, headSha, jobId: 55 },
        read,
        apiBase,
        fetchImpl,
        token,
        signal,
      }),
    ).resolves.toEqual({
      runId: 50,
      attempt: 1,
      headSha,
      jobId: 55,
      text: "failed with [redacted]",
      truncated: false,
      capped: false,
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      new URL(`${apiBase}${root}/actions/jobs/55/logs`),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(2, new URL(location), { credentials: "omit", redirect: "error", signal });
  });

  test("does not fetch a log for a job from a different attempt", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce({ ...run, run_attempt: 1 })
      .mockResolvedValueOnce({
        total_count: 1,
        jobs: [
          {
            id: 55,
            run_id: 50,
            run_attempt: 2,
            head_sha: headSha,
            name: "Job",
            status: "completed",
            conclusion: "failure",
          },
        ],
      });
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      readGitHubActionsJobLog({
        request: { ...scope, runId: 50, attempt: 1, headSha, jobId: 55 },
        read,
        apiBase,
        fetchImpl,
        token,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("job in the selected workflow attempt");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("loads jobs and steps only for the selected attempt and pinned head", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce({ ...run, run_attempt: 1 })
      .mockResolvedValueOnce({
        total_count: 2,
        jobs: [
          {
            id: 55,
            run_id: 50,
            run_attempt: 1,
            head_sha: headSha,
            name: "Unit tests",
            status: "completed",
            conclusion: "failure",
            steps: [{ number: 1, name: "Run tests", status: "completed", conclusion: "failure" }],
          },
          {
            id: 56,
            run_id: 50,
            run_attempt: 2,
            head_sha: headSha,
            name: "Different attempt",
            status: "completed",
            conclusion: "success",
          },
        ],
      });
    const options = {
      request: { ...scope, kind: "attempt" as const, runId: 50, headSha, attempt: 1 },
      read,
      apiBase,
      hostUrl,
      signal: new AbortController().signal,
    };
    await expect(readGitHubActionsCatalog(options)).resolves.toMatchObject({
      kind: "attempt",
      attempt: 1,
      partial: true,
      jobs: [{ id: 55, steps: [{ name: "Run tests" }] }],
    });
    read.mockResolvedValueOnce(run).mockResolvedValueOnce({ ...run, run_attempt: 1, head_sha: "b".repeat(40) });
    await expect(readGitHubActionsCatalog(options)).rejects.toThrow("selected workflow attempt");
    expect(read).toHaveBeenCalledTimes(5);
  });
});
