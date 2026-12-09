import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { GitHubHttpError } from "./github-http-error.js";
import type {
  GitHubAttemptChange,
  GitHubAttemptJobs,
  GitHubCheckAnnotation,
  GitHubCheckAnnotationPage,
  GitHubCheckDetail,
} from "../shared/github-check-detail.js";

import {
  gitHubActionsCatalogSchema,
  gitHubActionsRunCommandSchema,
  canCancelGitHubActionsRun,
  gitHubActionsJobLogSchema,
  type GitHubActionsJobLogRequest,
  type GitHubActionsJobLog,
  type GitHubActionsCatalogRequest,
  type GitHubActionsCatalogResult,
  type GitHubCatalogRun,
  type GitHubActionsRunCommandRequest,
} from "../shared/github-actions-catalog.js";

const resourceId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const checkSchema = z.object({
  id: resourceId,
  head_sha: z.string(),
  check_suite: z.object({ id: resourceId }),
  details_url: z.string().nullable(),
  app: z.object({ slug: z.string() }).nullable(),
  output: z.object({
    title: z.string().nullable(),
    summary: z.string().nullable(),
    text: z.string().nullable(),
    annotations_count: z.number().int().nonnegative().optional(),
  }),
});

const annotationSchema = z.object({
  path: z.string().min(1),
  start_line: resourceId,
  end_line: resourceId,
  annotation_level: z.enum(["notice", "warning", "failure"]),
  message: z.string(),
});

async function readAnnotations(
  read: (path: string, signal: AbortSignal) => Promise<unknown>,
  path: string,
  total: number,
  signal: AbortSignal,
  requestedPage?: number,
): Promise<NonNullable<GitHubCheckDetail["annotations"]>> {
  const size = 50;
  const items: GitHubCheckAnnotation[] = [];
  let invalid = false;
  let page = requestedPage ?? 1;
  const lastPage = requestedPage ?? 2;
  for (; page <= lastPage && (page - 1) * size < total; page++) {
    let rows: unknown[];
    try {
      rows = z.array(z.unknown()).parse(await read(`${path}?per_page=${size}&page=${page}`, signal));
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      if (requestedPage || (error instanceof GitHubHttpError && error.status === 401)) throw error;
      return items.length ? { items, total, state: "partial", nextPage: page } : { items, total, state: "unavailable" };
    }
    const expected = Math.min(size, total - (page - 1) * size);
    invalid ||= rows.length !== expected;
    for (const row of rows.slice(0, expected)) {
      const parsed = annotationSchema.safeParse(row);
      if (!parsed.success || parsed.data.end_line < parsed.data.start_line) {
        invalid = true;
        continue;
      }
      const item = parsed.data;
      items.push({
        path: item.path.slice(0, 4096),
        startLine: item.start_line,
        endLine: item.end_line,
        level: item.annotation_level,
        message: item.message.slice(0, 2000),
      });
    }
    if (rows.length < expected) return { items, total, state: "partial" };
  }
  const hasMore = (page - 1) * size < total;
  return {
    items,
    total,
    state: invalid || hasMore ? "partial" : "complete",
    ...(hasMore && page <= 100 && { nextPage: page }),
  };
}

const jobSchema = z.object({
  id: resourceId,
  run_id: resourceId,
  run_attempt: resourceId.optional(),
  head_sha: z.string(),
  check_run_url: z.string(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  steps: z
    .array(
      z.object({
        number: resourceId,
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        started_at: z.string().nullable().optional(),
        completed_at: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

const attemptSchema = z.object({
  id: resourceId,
  run_attempt: resourceId,
  check_suite_id: resourceId,
  head_sha: z.string(),
  repository: z.object({ full_name: z.string() }).nullish(),
  event: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  pull_requests: z.array(z.object({ number: resourceId, url: z.string().nullish() })),
});

const attemptJobsSchema = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(
    jobSchema.pick({
      id: true,
      run_id: true,
      run_attempt: true,
      head_sha: true,
      name: true,
      status: true,
      conclusion: true,
      steps: true,
    }),
  ),
});

async function readAttemptJobs(
  read: (path: string, signal: AbortSignal) => Promise<unknown>,
  root: string,
  attempt: z.infer<typeof attemptSchema>,
  signal: AbortSignal,
): Promise<{ group: GitHubAttemptJobs; steps: Map<number, z.infer<typeof jobSchema>["steps"]> }> {
  const size = 100;
  const path = `${root}/actions/runs/${attempt.id}/attempts/${attempt.run_attempt}/jobs?per_page=${size}&page=1`;
  const result = attemptJobsSchema.parse(await read(path, signal));
  const jobs = new Map<number, GitHubAttemptJobs["jobs"][number]>();
  const steps = new Map<number, z.infer<typeof jobSchema>["steps"]>();
  const seen = new Set<number>();
  for (const job of result.jobs.slice(0, size)) {
    if (seen.has(job.id)) {
      jobs.delete(job.id);
      steps.delete(job.id);
      continue;
    }
    seen.add(job.id);
    if (
      job.run_id !== attempt.id ||
      job.head_sha !== attempt.head_sha ||
      (job.run_attempt !== undefined && job.run_attempt !== attempt.run_attempt)
    )
      continue;
    steps.set(job.id, job.steps);
    jobs.set(job.id, { id: job.id, name: job.name.slice(0, 256), status: job.status, conclusion: job.conclusion });
  }
  const outcome = attempt.conclusion || attempt.status;
  return {
    group: {
      sha: attempt.head_sha,
      ...(outcome && { outcome }),
      attempt: attempt.run_attempt,
      jobs: [...jobs.values()],
      partial: jobs.size !== result.total_count || jobs.size !== result.jobs.length,
    },
    steps,
  };
}

const workflowSchema = z.object({
  id: resourceId,
  name: z.string(),
  path: z.string(),
  state: z.string(),
  url: z.string(),
});

const catalogRunSchema = z.object({
  id: resourceId,
  workflow_id: resourceId,
  check_suite_id: resourceId,
  repository: z.object({ id: resourceId.optional(), full_name: z.string() }),
  head_repository: z.object({ full_name: z.string() }).nullish(),
  head_branch: z.string().nullable(),
  head_sha: z.string().regex(/^[a-f0-9]{40}$/i),
  run_attempt: resourceId,
  name: z.string().nullish(),
  display_title: z.string().nullish(),
  status: z.string(),
  conclusion: z.string().nullish(),
  created_at: z.iso.datetime({ offset: true }),
  event: z.string(),
  actor: z.object({ login: z.string() }).nullish(),
  pull_requests: z
    .array(
      z.object({
        number: resourceId,
        base: z.object({ repo: z.object({ url: z.string() }) }).optional(),
      }),
    )
    .default([]),
});

const pageSchema = z.object({ total_count: z.number().int().nonnegative() });
const catalogPageSize = 20;

function catalogPage<T>(items: T[], total: number, rawCount: number, page: number) {
  const hasMore = page * catalogPageSize < total;
  return {
    items,
    ...(hasMore && page < 50 && { nextPage: page + 1 }),
    partial: items.length !== rawCount || (hasMore && page === 50),
  };
}

export async function readGitHubActionsCatalog({
  request,
  read,
  apiBase,
  hostUrl,
  signal,
}: {
  request: GitHubActionsCatalogRequest;
  read: (path: string, signal: AbortSignal) => Promise<unknown>;
  apiBase: string;
  hostUrl: string;
  signal: AbortSignal;
}): Promise<GitHubActionsCatalogResult> {
  const query = gitHubActionsCatalogSchema.parse(request);
  const [owner, repo] = query.repository.split("/");
  const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const apiRepoUrl = `${apiBase}${root}`.toLowerCase();
  const url = (suffix: string) => new URL(`/${owner}/${repo}${suffix}`, hostUrl).href;
  const verifyRepository = (run: z.infer<typeof catalogRunSchema>) =>
    run.repository.full_name.toLowerCase() === query.repository.toLowerCase();
  const describeRun = (run: z.infer<typeof catalogRunSchema>): GitHubCatalogRun => ({
    id: run.id,
    workflowId: run.workflow_id,
    name: (run.display_title || run.name || `Run #${run.id}`).slice(0, 256),
    branch: run.head_branch?.slice(0, 256) ?? null,
    headSha: run.head_sha,
    event: run.event.slice(0, 80),
    state: (run.conclusion || run.status).slice(0, 80),
    createdAt: run.created_at,
    attempt: run.run_attempt,
    url: url(`/actions/runs/${run.id}`),
    ...(run.head_repository?.full_name.toLowerCase() === query.repository.toLowerCase() && {
      commitUrl: url(`/commit/${run.head_sha}`),
    }),
    pullRequestUrls: run.pull_requests
      .filter((pr) => pr.base?.repo.url.toLowerCase() === apiRepoUrl)
      .slice(0, 20)
      .map((pr) => ({ number: pr.number, url: url(`/pull/${pr.number}`) })),
    ...(run.actor && { actor: run.actor.login.slice(0, 128) }),
  });

  if (query.kind === "workflows") {
    const result = pageSchema
      .extend({ workflows: z.array(workflowSchema) })
      .parse(await read(`${root}/actions/workflows?per_page=${catalogPageSize}&page=${query.page}`, signal));
    const items = result.workflows
      .slice(0, catalogPageSize)
      .filter((workflow) => workflow.url.toLowerCase() === `${apiRepoUrl}/actions/workflows/${workflow.id}`)
      .map((workflow) => ({
        id: workflow.id,
        name: workflow.name.slice(0, 256),
        path: workflow.path.slice(0, 1024),
        state: workflow.state,
      }));
    return { kind: "workflows", ...catalogPage(items, result.total_count, result.workflows.length, query.page) };
  }

  if (query.kind === "runs") {
    const params = new URLSearchParams({ per_page: String(catalogPageSize), page: String(query.page) });
    for (const [key, value] of Object.entries({ branch: query.branch, event: query.event, status: query.status })) {
      if (value) params.set(key, value);
    }
    if (query.from || query.to) {
      params.set(
        "created",
        query.from && query.to ? `${query.from}..${query.to}` : query.from ? `>=${query.from}` : `<=${query.to}`,
      );
    }
    const workflows = query.workflowId === undefined ? "" : `/workflows/${query.workflowId}`;
    const result = pageSchema
      .extend({ workflow_runs: z.array(catalogRunSchema) })
      .parse(await read(`${root}/actions${workflows}/runs?${params}`, signal));
    const items = result.workflow_runs
      .slice(0, catalogPageSize)
      .filter(
        (run) => verifyRepository(run) && (query.workflowId === undefined || run.workflow_id === query.workflowId),
      )
      .map(describeRun);
    return { kind: "runs", ...catalogPage(items, result.total_count, result.workflow_runs.length, query.page) };
  }

  const { run, attempt } = await readCatalogAttempt(read, root, query, signal);
  const { group, steps } = await readAttemptJobs(read, root, attempt, signal);
  return {
    kind: "attempt",
    run: describeRun(run),
    attempt: query.attempt,
    state: group.outcome || "unknown",
    jobs: group.jobs.map((job) => ({ ...job, steps: (steps.get(job.id) || []).slice(0, 200) })),
    partial: group.partial || [...steps.values()].some((list) => (list?.length || 0) > 200),
  };
}

async function readCatalogAttempt(
  read: (path: string, signal: AbortSignal) => Promise<unknown>,
  root: string,
  target: Pick<GitHubActionsJobLogRequest, "repository" | "runId" | "attempt" | "headSha">,
  signal: AbortSignal,
) {
  const runPath = `${root}/actions/runs/${target.runId}`;
  const run = catalogRunSchema.parse(await read(runPath, signal));
  if (
    run.repository.full_name.toLowerCase() !== target.repository.toLowerCase() ||
    run.id !== target.runId ||
    run.head_sha !== target.headSha ||
    target.attempt > run.run_attempt
  ) {
    throw new Error("GitHub did not confirm the workflow run or its revision.");
  }
  const attempt = attemptSchema.parse(await read(`${runPath}/attempts/${target.attempt}`, signal));
  if (
    attempt.id !== run.id ||
    attempt.run_attempt !== target.attempt ||
    attempt.head_sha !== run.head_sha ||
    attempt.check_suite_id !== run.check_suite_id ||
    attempt.event !== run.event
  ) {
    throw new Error("GitHub did not confirm the selected workflow attempt.");
  }
  return { run, attempt };
}

export async function prepareGitHubActionsCommand(
  input: GitHubActionsRunCommandRequest,
  apiBase: string,
  read: (path: string, signal?: AbortSignal) => Promise<unknown>,
) {
  const request = gitHubActionsRunCommandSchema.parse(input);
  const cancel = request.action === "cancel-run";
  const root = `/repos/${request.repository.split("/").map(encodeURIComponent).join("/")}`;
  const runPath = `${root}/actions/runs/${request.runId}`;
  const [rawRun, rawRepo, rawUser] = await Promise.all([read(runPath), read(root), read("/user")]);
  const run = catalogRunSchema.parse(rawRun);
  const repoSchema = z.object({
    id: resourceId,
    full_name: z.string(),
    permissions: z.object({ push: z.boolean() }),
  });
  const accountSchema = z.object({ id: resourceId, login: z.string().min(1) });
  const repo = repoSchema.parse(rawRepo);
  const user = accountSchema.parse(rawUser);
  if (!repo.permissions.push || repo.full_name.toLowerCase() !== request.repository.toLowerCase()) {
    throw new Error("The GitHub account needs write access to this repository.");
  }
  const isEligibleRun = (candidate: typeof run) =>
    candidate.repository.full_name.toLowerCase() === request.repository.toLowerCase() &&
    candidate.repository.id === repo.id &&
    candidate.id === request.runId &&
    candidate.head_sha === request.headSha &&
    candidate.run_attempt === request.attempt &&
    (cancel ? canCancelGitHubActionsRun(candidate.status) : candidate.status === "completed") &&
    (request.action !== "rerun-failed-jobs" || candidate.conclusion === "failure");
  if (!isEligibleRun(run) || !run.head_branch || !run.head_repository?.full_name || !run.actor?.login) {
    throw new Error("GitHub did not confirm the latest eligible attempt and its original branch and actor.");
  }
  const workflowPath = `${root}/actions/workflows/${run.workflow_id}`;
  const workflow = workflowSchema.parse(await read(workflowPath));
  if (
    workflow.id !== run.workflow_id ||
    workflow.url.toLowerCase() !== `${apiBase}${workflowPath}`.toLowerCase() ||
    (!cancel && workflow.state !== "active")
  ) {
    throw new Error("GitHub did not confirm an active workflow for this run.");
  }
  const matchesOriginalRun = (candidate: typeof run) =>
    candidate.id === run.id &&
    candidate.workflow_id === run.workflow_id &&
    candidate.repository.id === repo.id &&
    candidate.repository.full_name.toLowerCase() === repo.full_name.toLowerCase() &&
    candidate.head_sha === run.head_sha &&
    candidate.head_branch === run.head_branch &&
    candidate.head_repository?.full_name.toLowerCase() === run.head_repository?.full_name.toLowerCase() &&
    candidate.event === run.event &&
    candidate.actor?.login.toLowerCase() === run.actor?.login.toLowerCase();
  const verifyJob = async (signal = AbortSignal.timeout(10_000)) => {
    const { run: current, attempt } = await readCatalogAttempt(read, root, request, signal);
    if (!isEligibleRun(current) || !matchesOriginalRun(current)) {
      throw new Error("The current workflow attempt changed while verifying the job.");
    }
    const { group } = await readAttemptJobs(read, root, attempt, signal);
    const job = group.jobs.find((item) => item.id === request.jobId && item.status === "completed");
    if (!job) throw new Error("GitHub did not confirm the job in the selected attempt.");
    return { id: job.id, name: job.name };
  };
  const job = request.jobId === undefined ? undefined : await verifyJob();
  const actionPath = job
    ? `${root}/actions/jobs/${job.id}/rerun`
    : `${runPath}/${cancel ? "cancel" : request.action === "rerun-all-jobs" ? "rerun" : "rerun-failed-jobs"}`;
  return {
    apiBase,
    repositoryId: repo.id,
    accountId: user.id,
    workflowRevision: { path: workflow.path },
    target: {
      action: request.action,
      ...(job && { job }),
      account: user.login,
      host: new URL(apiBase).host,
      repository: repo.full_name,
      headRepository: run.head_repository.full_name,
      workflow: workflow.name,
      workflowId: workflow.id,
      branch: run.head_branch,
      headSha: run.head_sha,
      event: run.event,
      actor: run.actor.login,
      runId: run.id,
      attempt: run.run_attempt,
    },
    async assertRunCurrent(): Promise<void> {
      const deadline = AbortSignal.timeout(15_000);
      // The job verification and the four reads are independent, so they overlap. Both are settled first and then
      // evaluated in the original order (job first), so the error that surfaces is the same as before.
      const [verified, currentReads] = await Promise.allSettled([
        job ? verifyJob(deadline) : undefined,
        Promise.all([
          read(runPath, deadline),
          read(root, deadline),
          read("/user", deadline),
          read(workflowPath, deadline),
        ]),
      ]);
      if (verified.status === "rejected") throw verified.reason;
      if (job && verified.value?.name !== job.name) {
        throw new Error("The confirmed GitHub job changed.");
      }
      deadline.throwIfAborted();
      if (currentReads.status === "rejected") throw currentReads.reason;
      const [rawCurrent, rawRepository, rawAccount, rawCurrentWorkflow] = currentReads.value;
      deadline.throwIfAborted();
      const current = catalogRunSchema.parse(rawCurrent);
      const repository = repoSchema.parse(rawRepository);
      const account = accountSchema.parse(rawAccount);
      const currentWorkflow = workflowSchema.parse(rawCurrentWorkflow);
      if (
        account.id !== user.id ||
        account.login.toLowerCase() !== user.login.toLowerCase() ||
        repository.id !== repo.id ||
        repository.full_name.toLowerCase() !== repo.full_name.toLowerCase() ||
        !repository.permissions.push ||
        !isEligibleRun(current) ||
        !matchesOriginalRun(current) ||
        currentWorkflow.id !== workflow.id ||
        currentWorkflow.url.toLowerCase() !== workflow.url.toLowerCase() ||
        currentWorkflow.path !== workflow.path ||
        (!cancel && currentWorkflow.state !== "active")
      ) {
        throw new Error("The confirmed GitHub account, repository access or workflow attempt changed.");
      }
    },
    async submit(
      post: (path: string) => Promise<"accepted" | "rejected">,
      onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>,
    ): Promise<"accepted" | "rejected" | "observed" | "uncertain"> {
      try {
        return await post(actionPath);
      } catch {
        // A later matching attempt indicates progress even if another actor started it.
        const current = catalogRunSchema.safeParse(
          await read(runPath).catch(async (error) => {
            if (error instanceof GitHubHttpError && error.status === 401) await onAuthenticationFailure?.(error);
            return undefined;
          }),
        );
        return current.success &&
          matchesOriginalRun(current.data) &&
          (cancel
            ? current.data.run_attempt === run.run_attempt &&
              current.data.status === "completed" &&
              current.data.conclusion === "cancelled"
            : current.data.run_attempt > run.run_attempt)
          ? "observed"
          : "uncertain";
      }
    },
  };
}

export async function readGitHubActionsJobLog({
  request,
  read,
  apiBase,
  fetchImpl,
  token,
  signal,
}: {
  request: GitHubActionsJobLogRequest;
  read: (path: string, signal: AbortSignal) => Promise<unknown>;
  apiBase: string;
  fetchImpl: typeof fetch;
  token: string;
  signal: AbortSignal;
}): Promise<GitHubActionsJobLog> {
  const target = gitHubActionsJobLogSchema.parse(request);
  const [owner, repo] = target.repository.split("/");
  const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const { attempt } = await readCatalogAttempt(read, root, target, signal);
  const { group } = await readAttemptJobs(read, root, attempt, signal);
  if (!group.jobs.some((job) => job.id === target.jobId)) {
    throw new Error("GitHub did not confirm the job in the selected workflow attempt.");
  }
  signal.throwIfAborted();
  const log = await downloadJobLog(fetchImpl, `${apiBase}${root}/actions/jobs/${target.jobId}/logs`, token, signal);
  return { runId: target.runId, attempt: target.attempt, headSha: target.headSha, jobId: target.jobId, ...log };
}

type AttemptEntry = { name: string; status: string; conclusion: string | null };

function matchAttemptEntries<T extends AttemptEntry>(current: T[], previous: T[]): Array<[T, T]> {
  const unique = (entries: T[]) => {
    const byName = new Map<string, T | undefined>();
    for (const entry of entries) {
      // A displayed job name at the limit may have been truncated.
      if (entry.name.length >= 256) continue;
      byName.set(entry.name, byName.has(entry.name) ? undefined : entry);
    }
    return byName;
  };
  const previousByName = unique(previous);
  const pairs: Array<[T, T]> = [];
  for (const [name, entry] of unique(current)) {
    const earlier = previousByName.get(name);
    if (entry && earlier) pairs.push([entry, earlier]);
  }
  return pairs;
}

function statusChanges(pairs: Array<[AttemptEntry, AttemptEntry]>): GitHubAttemptChange[] {
  return pairs.flatMap(([entry, earlier]) => {
    const current = entry.conclusion || entry.status;
    const previous = earlier.conclusion || earlier.status;
    return current === previous ? [] : [{ name: entry.name, previous, current }];
  });
}

const MAX_LOG_TRANSFER_BYTES = 2 * 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024;

function isGitHubLogOrigin(target: URL, api: URL): boolean {
  if (target.username || target.password || target.protocol !== "https:") return false;
  if (target.origin === api.origin) return true;
  return (
    api.origin === "https://api.github.com" &&
    !target.port &&
    (target.hostname === "results-receiver.actions.githubusercontent.com" ||
      /^(?:productionresultssa|pipelinesactionsprod)[a-z\d]*\.blob\.core\.windows\.net$/.test(target.hostname))
  );
}

async function downloadJobLog(fetchImpl: typeof fetch, url: string, token: string, signal: AbortSignal) {
  const api = new URL(url);
  let redirect: Response;
  try {
    redirect = await fetchImpl(api, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        ...(api.origin === "https://api.github.com" && { "X-GitHub-Api-Version": "2022-11-28" }),
      },
      credentials: "omit",
      redirect: "manual",
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error("GitHub job log request failed.");
  }
  const location = redirect.headers.get("location");
  await redirect.body?.cancel();
  if (redirect.status === 401) throw new GitHubHttpError(redirect, "");
  if (redirect.status !== 302 || !location) throw new Error(`GitHub job log is unavailable (HTTP ${redirect.status}).`);
  let target: URL;
  try {
    target = new URL(location, api);
  } catch {
    throw new Error("GitHub provided an invalid job log download URL.");
  }
  if (!isGitHubLogOrigin(target, api)) throw new Error("GitHub provided an unsupported job log download host.");

  // Signed storage URLs already carry authorization for this download.
  let response: Response;
  try {
    response = await fetchImpl(target, { credentials: "omit", redirect: "error", signal });
  } catch {
    signal.throwIfAborted();
    throw new Error("GitHub job log download failed.");
  }
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok || !response.body || /html|zip|gzip/i.test(contentType)) {
    await response.body?.cancel();
    throw new Error(`GitHub job log is unavailable (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  let total = 0;
  let tail = Buffer.alloc(0);
  let capped = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      const available = Math.min(chunk.value.byteLength, MAX_LOG_TRANSFER_BYTES - total);
      const slice = chunk.value.subarray(Math.max(0, available - MAX_LOG_BYTES), available);
      tail = Buffer.concat([tail.subarray(Math.max(0, tail.length + slice.byteLength - MAX_LOG_BYTES)), slice]);
      total += available;
      if (total >= MAX_LOG_TRANSFER_BYTES) {
        capped = true;
        await reader.cancel();
        break;
      }
    }
  } catch {
    signal.throwIfAborted();
    throw new Error("GitHub job log download failed.");
  } finally {
    reader.releaseLock();
  }
  return {
    text: stripVTControlCharacters(tail.toString("utf8"))
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
      .split(token)
      .join("[redacted]"),
    truncated: capped || total > MAX_LOG_BYTES,
    capped,
  };
}

export async function readGitHubCheckDetail({
  fetchImpl,
  read,
  apiBase,
  hostUrl,
  token,
  repository,
  checkRunId,
  pullNumber,
  headSha,
  includeLog,
  comparePrevious = false,
  annotationPage,
  signal,
}: {
  fetchImpl: typeof fetch;
  read: (path: string, signal: AbortSignal) => Promise<unknown>;
  apiBase: string;
  hostUrl: string;
  token: string;
  repository: { owner: string; repo: string };
  checkRunId: number;
  pullNumber: number;
  headSha: string;
  includeLog: boolean;
  comparePrevious?: boolean;
  annotationPage?: GitHubCheckAnnotationPage;
  signal: AbortSignal;
}): Promise<GitHubCheckDetail> {
  const slug = `${repository.owner}/${repository.repo}`;
  const root = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  signal.throwIfAborted();
  const check = checkSchema.parse(await read(`${root}/check-runs/${checkRunId}`, signal));
  signal.throwIfAborted();
  if (check.id !== checkRunId || check.head_sha !== headSha) {
    throw new Error("This check no longer matches the pull request revision. Refresh Checks.");
  }
  const output = {
    title: check.output.title?.slice(0, 1000),
    summary: check.output.summary?.slice(0, 16_000),
    text: check.output.text?.slice(0, 16_000),
    source: check.app?.slug || "",
  };
  const annotationTotal = check.output.annotations_count ?? 0;
  if (
    annotationPage &&
    (annotationPage.total !== annotationTotal || (annotationPage.page - 1) * 50 >= annotationTotal)
  ) {
    throw new Error("The GitHub check annotations changed. Refresh Checks before loading more.");
  }
  const annotations = annotationTotal
    ? await readAnnotations(
        read,
        `${root}/check-runs/${checkRunId}/annotations`,
        annotationTotal,
        signal,
        annotationPage?.page,
      )
    : undefined;
  const checkStillMatches = async () => {
    signal.throwIfAborted();
    const latest = checkSchema.parse(await read(`${root}/check-runs/${checkRunId}`, signal));
    signal.throwIfAborted();
    return (
      latest.id === checkRunId &&
      latest.head_sha === headSha &&
      latest.check_suite.id === check.check_suite.id &&
      latest.app?.slug === check.app?.slug &&
      latest.details_url === check.details_url &&
      (!annotations || (latest.output.annotations_count ?? 0) === annotationTotal)
    );
  };
  if (annotations && !(await checkStillMatches())) {
    throw new Error("The GitHub check annotations changed. Refresh Checks before loading more.");
  }
  const annotationResult = annotations ? { annotations } : {};
  if (annotationPage) return { output, ...annotationResult, job: null, log: null };
  if (check.app?.slug !== "github-actions" || !check.details_url) {
    return { output, ...annotationResult, job: null, log: null };
  }
  const details = URL.parse(check.details_url);
  const detailsPath = details?.pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/job\/(\d+)\/?$/);
  if (
    !details ||
    details.username ||
    details.password ||
    details.origin !== new URL(hostUrl).origin ||
    detailsPath?.[1].toLowerCase() !== slug.toLowerCase()
  ) {
    return { output, ...annotationResult, job: null, log: null };
  }
  const runId = resourceId.parse(Number(detailsPath[2]));
  const jobId = resourceId.parse(Number(detailsPath[3]));
  const job = jobSchema.parse(await read(`${root}/actions/jobs/${jobId}`, signal));
  const checkUrl = new URL(job.check_run_url);
  if (
    job.id !== jobId ||
    job.run_id !== runId ||
    job.head_sha !== headSha ||
    checkUrl.href.toLowerCase() !== `${apiBase}${root}/check-runs/${checkRunId}`.toLowerCase()
  ) {
    throw new Error("GitHub Actions did not confirm the job for this check.");
  }
  let attemptNumber = job.run_attempt;
  const matchesRunRepository = (run: z.infer<typeof attemptSchema>) =>
    !run.repository || run.repository.full_name.toLowerCase() === slug.toLowerCase();
  if (!attemptNumber) {
    const run = attemptSchema.parse(await read(`${root}/actions/runs/${runId}`, signal));
    if (
      run.id !== runId ||
      run.head_sha !== headSha ||
      run.check_suite_id !== check.check_suite.id ||
      !matchesRunRepository(run)
    ) {
      throw new Error("GitHub Actions did not confirm the workflow run for this check.");
    }
    for (let candidate = run.run_attempt; candidate >= Math.max(1, run.run_attempt - 9); candidate--) {
      let found = false;
      for (let page = 1; page <= 3; page++) {
        const batch = attemptJobsSchema.parse(
          await read(`${root}/actions/runs/${runId}/attempts/${candidate}/jobs?per_page=100&page=${page}`, signal),
        );
        const matches = batch.jobs.filter((entry) => entry.id === job.id);
        const member = matches[0];
        if (
          matches.length > 1 ||
          (member &&
            (member.run_id !== runId ||
              member.head_sha !== headSha ||
              (member.run_attempt !== undefined && member.run_attempt !== candidate)))
        ) {
          throw new Error("GitHub Actions did not confirm the attempt for this job.");
        }
        if (member) {
          found = true;
          break;
        }
        if (batch.jobs.length < 100) break;
      }
      if (found) {
        attemptNumber = candidate;
        break;
      }
    }
  }
  if (!attemptNumber) throw new Error("GitHub Actions did not confirm the attempt for this job.");
  // The previous attempt is read alongside the current one; it is only used after the current attempt has been
  // validated and its outcome is captured, so a rejection nobody consumes cannot become unhandled.
  const previousRead =
    comparePrevious && attemptNumber > 1
      ? read(`${root}/actions/runs/${runId}/attempts/${attemptNumber - 1}`, signal).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
      : undefined;
  const attempt = attemptSchema.parse(await read(`${root}/actions/runs/${runId}/attempts/${attemptNumber}`, signal));
  const expectedPullUrl = `${apiBase}${root}/pulls/${pullNumber}`.toLowerCase();
  const matchesAttempt = (candidate: z.infer<typeof attemptSchema>, number: number) =>
    candidate.id === runId &&
    candidate.run_attempt === number &&
    candidate.head_sha === headSha &&
    candidate.check_suite_id === check.check_suite.id &&
    matchesRunRepository(candidate) &&
    (!candidate.pull_requests.length ||
      candidate.pull_requests.some(
        (pr) => pr.number === pullNumber && (pr.url == null || pr.url.toLowerCase() === expectedPullUrl),
      ));
  if (!matchesAttempt(attempt, attemptNumber)) {
    throw new Error("GitHub Actions did not confirm the workflow attempt for this pull request.");
  }
  let comparison: GitHubCheckDetail["comparison"];
  if (comparePrevious && attemptNumber > 1) {
    try {
      const previousNumber = attemptNumber - 1;
      const previousOutcome = await previousRead!;
      if ("error" in previousOutcome) throw previousOutcome.error;
      const previous = attemptSchema.parse(previousOutcome.value);
      if (!matchesAttempt(previous, previousNumber) || previous.event !== attempt.event) {
        throw new Error("GitHub Actions did not confirm the previous attempt.");
      }
      const [currentAttempt, previousAttempt] = await Promise.all([
        readAttemptJobs(read, root, attempt, signal),
        readAttemptJobs(read, root, previous, signal),
      ]);
      const { group: currentJobs } = currentAttempt;
      const { group: previousJobs } = previousAttempt;
      if (!currentJobs.jobs.some((entry) => entry.id === job.id) && !currentJobs.partial) {
        throw new Error("GitHub Actions did not confirm the current job in this attempt.");
      }
      const webRun = `${details.origin}${root.slice("/repos".length)}/actions/runs/${runId}`;
      currentJobs.url = `${webRun}/attempts/${attemptNumber}`;
      previousJobs.url = `${webRun}/attempts/${previousNumber}`;
      comparison = { state: "available", current: currentJobs, previous: previousJobs };
      if (!currentJobs.partial && !previousJobs.partial) {
        const pairs = matchAttemptEntries(currentJobs.jobs, previousJobs.jobs).filter(
          ([current, earlier]) => current.id !== earlier.id,
        );
        for (const [, earlier] of pairs) earlier.supersededByAttempt = attemptNumber;
        comparison.jobChanges = statusChanges(pairs);
        const matched = new Set(pairs.flatMap(([entry, earlier]) => [entry, earlier]));
        for (const entry of [...currentJobs.jobs, ...previousJobs.jobs]) {
          if (!matched.has(entry)) entry.unmatched = true;
        }
        const selected = pairs.find(([entry]) => entry.id === job.id);
        if (selected) {
          const [current, previous] = selected;
          comparison.selectedJob = {
            runId,
            current: { attempt: attemptNumber, jobId: current.id, outcome: current.conclusion || current.status },
            previous: { attempt: previousNumber, jobId: previous.id, outcome: previous.conclusion || previous.status },
          };
          const currentSteps = currentAttempt.steps.get(current.id);
          const previousSteps = previousAttempt.steps.get(previous.id);
          if (
            currentSteps &&
            previousSteps &&
            currentSteps.length <= 200 &&
            previousSteps.length <= 200 &&
            new Set(currentSteps.map(({ number }) => number)).size === currentSteps.length &&
            new Set(previousSteps.map(({ number }) => number)).size === previousSteps.length
          ) {
            const stepPairs = matchAttemptEntries(currentSteps, previousSteps);
            comparison.selectedJobStepChanges = statusChanges(stepPairs);
            const matchedSteps = new Set(stepPairs.flat());
            comparison.unmatchedSelectedJobSteps = [
              { attempt: previousNumber, steps: previousSteps },
              { attempt: attemptNumber, steps: currentSteps },
            ].flatMap(({ attempt, steps }) =>
              steps
                .filter((step) => !matchedSteps.has(step))
                .map((step) => ({
                  attempt,
                  number: step.number,
                  name: step.name.slice(0, 256),
                  outcome: step.conclusion || step.status,
                })),
            );
          }
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      comparison = { state: "unavailable" };
    }
  }
  if (!(await checkStillMatches())) {
    throw new Error("The GitHub check changed while loading the job. Refresh Checks.");
  }
  const log = includeLog
    ? await downloadJobLog(fetchImpl, `${apiBase}${root}/actions/jobs/${jobId}/logs`, token, signal)
    : null;
  return {
    output,
    ...annotationResult,
    ...(comparison && { comparison }),
    job: {
      id: job.id,
      runId,
      attempt: attemptNumber,
      sha: job.head_sha,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      event: attempt.event,
      steps: job.steps?.slice(0, 200) || [],
    },
    log,
  };
}
