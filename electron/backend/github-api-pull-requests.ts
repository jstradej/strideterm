import { gitHubMergeRequestIdPattern, type GitHubAsyncMergeRequestResult } from "../shared/github-pr-lookup.js";
import { GitHubHttpError } from "./github-http-error.js";
import { resolveGitHubProject } from "./github-projects.js";
import { gitHubNamedPullRequestTemplatePattern, gitHubPullRequestSearchPageSize } from "../shared/github-pr-lookup.js";
import type { SavedGitHubProject } from "../shared/github-project.js";
import { readGitHubReviewHistory } from "./github-review-history.js";
import type { GitHubReviewHistoryRequest } from "../shared/github-review-history.js";
import {
  type Connection,
  type RequestJsonOptions,
  matchesReportedCommitSha,
  matchesCheckRunRevision,
  verifyGitHubPageCount,
} from "./github-api-support.js";

interface ListBranchesOptions {
  perPage?: number;
}

export interface GitHubApiPullRequestsCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
  nextPage(link: string | null, currentUrl: string): string | undefined;
  paginate(
    buildPageUrl: (page: number) => string,
    token: string | undefined,
    perPage: number,
    connection?: Connection,
    selectItems?: (response: unknown) => unknown,
    onPartial?: () => void,
    options?: {
      signal?: AbortSignal;
      verifyNext?: (next: string, expected: string) => string;
      pageBudget?: { startPage?: number; pages: number; onExhausted: () => void };
      stopAfterPage?: (_items: unknown[]) => boolean;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  ): Promise<any[]>;
  buildApiBase(connection: Connection): string;
  buildSearchIssuesUrl(connection: Connection, query: string, perPage?: number): string;
  buildPullRequestUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildPullRequestFilesUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage?: number,
  ): string;
  buildPullRequestReviewsUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildReviewCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage?: number,
  ): string;
  buildIssueCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage?: number,
  ): string;
  buildCheckRunsUrl(connection: Connection, owner: string, repo: string, ref: string, perPage?: number): string;
  buildCombinedStatusUrl(connection: Connection, owner: string, repo: string, ref: string): string;
  buildGraphqlUrl(connection: Connection): string;
}

export function createGitHubApiPullRequests(ctx: GitHubApiPullRequestsCtx) {
  const {
    requestJson,
    sessionOptions,
    nextPage,
    paginate,
    buildApiBase,
    buildSearchIssuesUrl,
    buildPullRequestUrl,
    buildPullRequestFilesUrl,
    buildPullRequestReviewsUrl,
    buildReviewCommentsUrl,
    buildIssueCommentsUrl,
    buildCheckRunsUrl,
    buildCombinedStatusUrl,
    buildGraphqlUrl,
  } = ctx;

  async function searchPullRequests(
    connection: Connection,
    token: string,
    query: string,
    onPartial?: () => void,
  ): Promise<unknown[]> {
    const url = buildSearchIssuesUrl(connection, query);
    const options = sessionOptions(connection, token);
    let link: string | null = null;
    const result = await requestJson(url, {
      ...options,
      onLink: (value) => {
        link = value;
      },
    });
    if (!Array.isArray(result?.items)) throw new Error("GitHub returned an invalid pull request search page.");
    const items = result.items;
    if (result?.incomplete_results === true) {
      onPartial?.();
      return items;
    }
    const next = nextPage(link, url);
    if (!next) {
      if (result?.total_count > items.length) onPartial?.();
      return items;
    }

    // Keep polling bounded and rebuild the URL using the original query and order.
    const expected = new URL(`${url}&page=2`);
    const target = new URL(next);
    expected.searchParams.sort();
    target.searchParams.sort();
    if (target.href !== expected.href) throw new Error("GitHub pagination target changed the pull request search.");
    link = null;
    const second = await requestJson(`${url}&page=2`, {
      ...options,
      onLink: (value) => {
        link = value;
      },
    });
    if (!Array.isArray(second?.items)) throw new Error("GitHub returned an invalid pull request search page.");
    const seenIds = new Set<number>();
    let overlap = false;
    const combined = [...items, ...second.items].filter((item) => {
      const id = item?.id;
      if (!Number.isSafeInteger(id) || id < 1) return true;
      if (seenIds.has(id)) {
        overlap = true;
        return false;
      }
      seenIds.add(id);
      return true;
    });
    if (
      overlap ||
      second.incomplete_results === true ||
      result.total_count > combined.length ||
      second.total_count > combined.length ||
      /rel="next"/i.test(link ?? "")
    ) {
      onPartial?.();
    }
    return combined;
  }

  async function searchPullRequestPage(
    connection: Connection,
    token: string,
    query: string,
    page: number,
  ): Promise<unknown> {
    const url = `${buildSearchIssuesUrl(connection, query, gitHubPullRequestSearchPageSize)}&page=${page}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(15_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const result = await requestJson(url, { ...session, signal });
    signal.throwIfAborted();
    return result;
  }

  async function listOpenPullRequestsForBranches(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    head: string,
    base: string,
    headOwner = owner,
    deadline?: AbortSignal,
  ): Promise<unknown> {
    const query = new URLSearchParams({ state: "open", head: `${headOwner}:${head}`, base, per_page: "2" });
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${query}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signals = [session.signal, deadline, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    let link: string | null = null;
    const result = await requestJson(url, {
      ...session,
      headers: { "Cache-Control": "no-cache" },
      signal,
      onLink: (value) => {
        link = value;
      },
    });
    signal.throwIfAborted();
    return nextPage(link, url) ? null : result;
  }

  async function getRepositoryForFork(connection: Connection, token: string, owner: string, repo: string) {
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(8000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    const result = await requestJson(url, { ...session, headers: { "Cache-Control": "no-cache" }, signal });
    signal.throwIfAborted();
    return result as {
      id?: number;
      full_name?: string;
      fork?: boolean;
      source?: { id?: number };
      permissions?: { push?: boolean };
    } | null;
  }

  /** One repository by name (`GET /repos/{owner}/{repo}`), in the shape `GET /user/repos` lists it. */
  async function getRepository(connection: Connection, token: string, owner: string, repo: string) {
    return (await getRepositoryForFork(connection, token, owner, repo)) as {
      id?: number;
      name?: string;
      full_name?: string;
      owner?: { login?: string };
      clone_url?: string;
      html_url?: string;
      default_branch?: string;
      permissions?: { push?: boolean };
    } | null;
  }

  function readPullRequestTemplateContents(connection: Connection, token: string, owner: string, repo: string) {
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    return async (path: string) => {
      try {
        const result = await requestJson(`${url}/${path.split("/").map(encodeURIComponent).join("/")}`, {
          ...session,
          signal,
        });
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 404) {
          signal.throwIfAborted();
          return null;
        }
        throw error;
      }
    };
  }

  async function getPullRequestTemplate(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    templatePath?: string,
  ) {
    if (
      templatePath !== undefined &&
      (templatePath.length > 512 || !gitHubNamedPullRequestTemplatePattern.test(templatePath))
    )
      throw new Error("Choose a Markdown file from a GitHub pull request template folder.");
    const read = readPullRequestTemplateContents(connection, token, owner, repo);
    const maxBytes = 64 * 1024;
    const paths = templatePath
      ? [templatePath]
      : [".github/", "", "docs/"].flatMap((directory) =>
          ["pull_request_template.md", "PULL_REQUEST_TEMPLATE.md"].map((name) => directory + name),
        );
    const probe = (path: string) =>
      read(path).then(
        (file) => ({ file }),
        (error: unknown) => ({ error }),
      );
    // The common first path is probed alone. Only when it holds no template are the rest probed together; outcomes
    // are consumed in path order, so the first match still wins and a failure of a path after it stays invisible.
    const outcomes = [await probe(paths[0])];
    const firstOutcome = outcomes[0];
    if (paths.length > 1 && !("error" in firstOutcome) && !firstOutcome.file)
      outcomes.push(...(await Promise.all(paths.slice(1).map(probe))));
    for (const [index, path] of paths.entries()) {
      const outcome = outcomes[index];
      if ("error" in outcome) throw outcome.error;
      const file = outcome.file;
      if (!file) continue;
      if (
        file.path !== path ||
        file.type !== "file" ||
        file.encoding !== "base64" ||
        typeof file.content !== "string" ||
        file.content.length > maxBytes * 2 ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > maxBytes
      )
        throw new Error("GitHub did not return a readable pull request template of at most 64 KiB.");
      const encoded = file.content.replace(/[\r\n]/g, "");
      const decoded = Buffer.from(encoded, "base64");
      if (decoded.length !== file.size || decoded.toString("base64") !== encoded || decoded.includes(0))
        throw new Error("GitHub returned an invalid pull request template.");
      const body = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
      return { path, body };
    }
    return null;
  }

  async function listPullRequestTemplates(connection: Connection, token: string, owner: string, repo: string) {
    const read = readPullRequestTemplateContents(connection, token, owner, repo);
    const directories = [".github/PULL_REQUEST_TEMPLATE", "PULL_REQUEST_TEMPLATE", "docs/PULL_REQUEST_TEMPLATE"];
    const results = await Promise.all(
      directories.map(async (directory) => {
        const listing = await read(directory);
        if (listing === null) return { paths: [], partial: false };
        if (!Array.isArray(listing)) throw new Error("GitHub did not return a pull request template directory.");
        const paths = listing
          .flatMap((item: { path?: unknown; type?: unknown } | null) =>
            item?.type === "file" &&
            typeof item.path === "string" &&
            item.path.length <= 512 &&
            item.path.startsWith(`${directory}/`) &&
            gitHubNamedPullRequestTemplatePattern.test(item.path)
              ? [item.path]
              : [],
          )
          .sort((a, b) => a.localeCompare(b));
        return { paths, partial: listing.length >= 1000 };
      }),
    );
    const paths = [...new Set(results.flatMap((result) => result.paths))];
    return { paths: paths.slice(0, 40), partial: paths.length > 40 || results.some((result) => result.partial) };
  }

  async function getPullRequest(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    signal = AbortSignal.timeout(8000),
  ): Promise<Record<string, unknown> | null> {
    const session = sessionOptions(connection, token);
    const requestSignal = session.signal ? AbortSignal.any([signal, session.signal]) : signal;
    const result = await requestJson(buildPullRequestUrl(connection, owner, repo, pullNumber), {
      ...session,
      signal: requestSignal,
    });
    requestSignal.throwIfAborted();
    return result;
  }

  async function addPullRequestEntries(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    field: "labels" | "assignees",
    entries: string[],
    deadline?: AbortSignal,
  ): Promise<unknown> {
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/${field}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(12_000);
    const signals = [timeout];
    if (session.signal) signals.push(session.signal);
    if (deadline) signals.push(deadline);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const body = field === "labels" ? { labels: entries } : { assignees: entries };
    const result = await requestJson(url, { ...session, signal, method: "POST", body });
    signal.throwIfAborted();
    return result;
  }

  function getReviewHistory(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    request: Pick<GitHubReviewHistoryRequest, "headSha" | "baseSha" | "previousHeadSha">,
    signal: AbortSignal,
  ) {
    const root = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const session = sessionOptions(connection, token);
    const requestSignal = session.signal ? AbortSignal.any([signal, session.signal]) : signal;
    return readGitHubReviewHistory(request, async (from, to) => {
      requestSignal.throwIfAborted();
      const result = await requestJson(
        // GitHub only includes the file list on the first page. We only need graph metadata.
        `${root}/compare/${from}...${to}?page=2&per_page=1`,
        { ...session, signal: requestSignal },
      );
      requestSignal.throwIfAborted();
      return result;
    });
  }

  function verifyScopedPage(next: string, expected: string): string {
    const linked = new URL(next);
    const canonical = new URL(expected);
    const alias = linked.pathname.match(
      /^(.*)\/repositories\/\d+(\/(?:branches|(?:issues|pulls)\/\d+\/(?:comments|files|reviews)|commits\/[^/]+\/(?:check-runs|status)))$/i,
    );
    const original = canonical.pathname.match(
      /^(.*)\/repos\/[^/]+\/[^/]+(\/(?:branches|(?:issues|pulls)\/\d+\/(?:comments|files|reviews)|commits\/[^/]+\/(?:check-runs|status)))$/i,
    );
    const matchesPath =
      linked.pathname.toLowerCase() === canonical.pathname.toLowerCase() ||
      (alias && original && alias[1] === original[1] && alias[2].toLowerCase() === original[2].toLowerCase());
    const page = linked.searchParams.getAll("page");
    if (
      !matchesPath ||
      page.length !== 1 ||
      page[0] !== canonical.searchParams.get("page") ||
      [...linked.searchParams].some(
        ([key, value]) => canonical.searchParams.get(key) !== value || linked.searchParams.getAll(key).length !== 1,
      ) ||
      linked.hash
    ) {
      const resource = canonical.pathname.endsWith("/check-runs")
        ? "check-run list"
        : canonical.pathname.endsWith("/status")
          ? "commit status"
          : canonical.pathname.endsWith("/branches")
            ? "branch list"
            : "pull request";
      throw new Error(`GitHub pagination did not identify the next page of the original ${resource}.`);
    }
    // Rebuild omissions and aliases using the original repository and verified filters.
    return expected;
  }

  async function listPullRequestFiles(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    signal?: AbortSignal,
    pageBudget?: { startPage?: number; pages: number; onExhausted: () => void },
    stopAtPath?: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    return paginate(
      (page) => `${buildPullRequestFilesUrl(connection, owner, repo, pullNumber)}&page=${page}`,
      token,
      100,
      connection,
      undefined,
      undefined,
      {
        signal,
        verifyNext: verifyScopedPage,
        pageBudget,
        ...(stopAtPath && {
          stopAfterPage: (items) =>
            items.some((item) =>
              Boolean(item && typeof item === "object" && "filename" in item && item.filename === stopAtPath),
            ),
        }),
      },
    );
  }

  async function listReviews(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    return paginate(
      (page) => `${buildPullRequestReviewsUrl(connection, owner, repo, pullNumber)}?per_page=100&page=${page}`,
      token,
      100,
      connection,
      undefined,
      undefined,
      { verifyNext: verifyScopedPage, signal },
    );
  }

  async function listReviewComments(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    onPartial?: () => void,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    let partial = false;
    const markPartial = onPartial
      ? () => {
          partial = true;
        }
      : undefined;
    const comments = await paginate(
      (page) => `${buildReviewCommentsUrl(connection, owner, repo, pullNumber)}&page=${page}`,
      token,
      100,
      connection,
      undefined,
      markPartial,
      { verifyNext: verifyScopedPage, signal },
    );
    const pullRequestUrl = buildPullRequestUrl(connection, owner, repo, pullNumber);
    const verified = collectPullRequestComments(
      comments,
      (previous, comment) =>
        (previous.in_reply_to_id ?? null) !== (comment.in_reply_to_id ?? null) ||
        (previous.created_at != null && comment.created_at != null && previous.created_at !== comment.created_at),
      markPartial,
      (comment) =>
        comment.pull_request_url == null ||
        (typeof comment.pull_request_url === "string" &&
          comment.pull_request_url.toLowerCase() === pullRequestUrl.toLowerCase()),
    );
    if (partial) onPartial?.();
    return verified;
  }

  function collectPullRequestComments(
    comments: unknown[],
    conflicts: (previous: Record<string, unknown>, comment: Record<string, unknown>) => boolean,
    onPartial?: () => void,
    matchesTarget?: (comment: Record<string, unknown>) => boolean,
  ): Record<string, unknown>[] {
    const byId = new Map<number, Record<string, unknown>>();
    const conflictingIds = new Set<number>();
    let ambiguous = false;
    const updatedAt = (value: Record<string, unknown>) =>
      Date.parse(String(value.updated_at || value.created_at || "")) || 0;
    for (const entry of comments) {
      const comment = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : null;
      const id = comment?.id;
      if (
        !comment ||
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        matchesTarget?.(comment) === false
      ) {
        ambiguous = true;
        continue;
      }
      if (conflictingIds.has(id)) continue;
      const previous = byId.get(id);
      if (previous && conflicts(previous, comment)) {
        ambiguous = true;
        conflictingIds.add(id);
        byId.delete(id);
        continue;
      }
      if (!previous || updatedAt(comment) > updatedAt(previous)) byId.set(id, comment);
    }
    if (ambiguous) onPartial?.();
    return [...byId.values()];
  }

  async function listIssueComments(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    onPartial?: () => void,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    let partial = false;
    const markPartial = onPartial
      ? () => {
          partial = true;
        }
      : undefined;
    const comments = await paginate(
      (page) => `${buildIssueCommentsUrl(connection, owner, repo, pullNumber)}&page=${page}`,
      token,
      100,
      connection,
      undefined,
      markPartial,
      { verifyNext: verifyScopedPage, signal },
    );
    const issueUrl = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}`;
    const verified = collectPullRequestComments(
      comments,
      (previous, comment) =>
        previous.created_at != null && comment.created_at != null && previous.created_at !== comment.created_at,
      markPartial,
      (comment) =>
        comment.issue_url == null ||
        (typeof comment.issue_url === "string" && comment.issue_url.toLowerCase() === issueUrl.toLowerCase()),
    );
    if (partial || verified.length !== comments.length) onPartial?.();
    return verified;
  }

  async function listCheckRuns(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    ref: string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    let expectedCount: number | undefined;
    const runs = await paginate(
      (page) => `${buildCheckRunsUrl(connection, owner, repo, ref)}&page=${page}`,
      token,
      100,
      connection,
      (response) => {
        const page = response as { check_runs?: unknown; total_count?: unknown } | null;
        expectedCount = verifyGitHubPageCount(expectedCount, page?.total_count, "check run");
        const runs = page?.check_runs;
        if (Array.isArray(runs) && runs.some((run) => !matchesCheckRunRevision(ref, run))) {
          throw new Error("GitHub did not return check runs for the requested revision.");
        }
        return runs;
      },
      undefined,
      { signal, verifyNext: verifyScopedPage },
    );
    if (expectedCount !== undefined && runs.length !== expectedCount) {
      throw new Error("GitHub did not return the complete check run list.");
    }
    return runs;
  }

  async function getCombinedStatus(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    ref: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    let expectedCount: number | undefined;
    let first: Record<string, unknown> | null = null;
    const statuses = await paginate(
      (page) => `${buildCombinedStatusUrl(connection, owner, repo, ref)}?per_page=100&page=${page}`,
      token,
      100,
      connection,
      (response) => {
        if (!response || typeof response !== "object") return undefined;
        const status = response as Record<string, unknown>;
        if (!matchesReportedCommitSha(ref, status.sha)) {
          throw new Error("GitHub did not return commit statuses for the requested revision.");
        }
        expectedCount = verifyGitHubPageCount(expectedCount, status.total_count, "commit status");
        first ??= status;
        return status.statuses;
      },
      undefined,
      { signal, verifyNext: verifyScopedPage },
    );
    if (expectedCount !== undefined && statuses.length !== expectedCount) {
      throw new Error("GitHub did not return the complete commit status list.");
    }
    return Object.assign({}, first, { statuses });
  }

  async function getFollowedCheckInputs(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    ref: string,
    signal = AbortSignal.timeout(8000),
  ) {
    const options = sessionOptions(connection, token);
    async function readPage(url: string, field: "check_runs" | "statuses") {
      let link: string | null = null;
      const body = await requestJson(url, {
        ...options,
        signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
        onLink: (value) => {
          link = value;
        },
      });
      const items = body?.[field];
      if (!Array.isArray(items) || body.total_count !== items.length || nextPage(link, url)) return null;
      if (
        field === "statuses"
          ? !matchesReportedCommitSha(ref, body.sha)
          : items.some((item) => !matchesCheckRunRevision(ref, item))
      ) {
        return null;
      }
      return items as Array<Record<string, unknown>>;
    }
    const [checkRuns, statuses] = await Promise.all([
      readPage(`${buildCheckRunsUrl(connection, owner, repo, ref)}&page=1`, "check_runs"),
      readPage(`${buildCombinedStatusUrl(connection, owner, repo, ref)}?per_page=100&page=1`, "statuses"),
    ]);
    return checkRuns && statuses ? { checkRuns, combinedStatus: { statuses } } : null;
  }

  function graphQLReader(connection: Connection, token: string, requestSignal?: AbortSignal) {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(20_000);
    const signals = [session.signal, requestSignal, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    return async (query: string, variables: Record<string, unknown>) => {
      signal.throwIfAborted();
      const result = await requestJson(buildGraphqlUrl(connection), {
        ...session,
        signal,
        method: "POST",
        body: { query, variables },
      });
      signal.throwIfAborted();
      return result;
    };
  }

  async function getAsyncMergeRequestResult(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<GitHubAsyncMergeRequestResult> {
    if (!Number.isSafeInteger(pullNumber) || pullNumber < 1 || !gitHubMergeRequestIdPattern.test(requestId)) {
      return { status: "unavailable" };
    }
    const receiptId = requestId.toLowerCase();
    const base = buildApiBase(connection);
    const url = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/merge-async/${receiptId}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(8000);
    const signals = [session.signal, requestSignal, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    try {
      const result = await requestJson(url, {
        ...session,
        signal,
        ...(new URL(base).origin === "https://api.github.com" && {
          headers: { "X-GitHub-Api-Version": "2026-03-10" },
        }),
      });
      signal.throwIfAborted();
      const details = result?.details;
      if (
        details?.uuid !== undefined &&
        (typeof details.uuid !== "string" || details.uuid.toLowerCase() !== receiptId)
      ) {
        return { status: "unavailable" };
      }
      switch (result?.status) {
        case "pending": {
          const action = details?.merge_action;
          const expectedHeadSha = details?.expected_head_sha;
          if (
            !details?.uuid ||
            typeof expectedHeadSha !== "string" ||
            !/^[0-9a-f]{40}$/i.test(expectedHeadSha) ||
            (action !== "default" && action !== "direct_merge" && action !== "merge_queue")
          ) {
            return { status: "unavailable" };
          }
          return { status: "pending", action, expectedHeadSha };
        }
        case "merged":
          return typeof details?.sha === "string" && /^[0-9a-f]{40}$/i.test(details.sha)
            ? { status: "merged", mergeCommitSha: details.sha }
            : { status: "unavailable" };
        case "enqueued":
        case "failed":
          return { status: result.status };
        default:
          return { status: "unavailable" };
      }
    } catch (error) {
      session.signal?.throwIfAborted();
      requestSignal?.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      if (timeout.aborted) return { status: "unavailable" };
      return { status: error instanceof GitHubHttpError && error.status === 404 ? "not-found" : "unavailable" };
    }
  }

  async function getPullRequestMergeQueueState(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; baseBranch: string },
    signal = AbortSignal.timeout(20_000),
  ): Promise<{ enabled: boolean | null; enqueued: boolean; canEnqueue?: true } | undefined> {
    const response = await graphQLReader(
      connection,
      token,
      signal,
    )(
      `query PullRequestActionMergeQueue($id: ID!) {
        node(id: $id) {
          ... on PullRequest {
            id
            state
            headRefOid
            baseRefOid
            baseRefName
            repository { viewerPermission }
            isMergeQueueEnabled
            mergeQueueEntry { id }
          }
        }
      }`,
      { id: target.nodeId },
    );
    if (response?.errors?.length) {
      // Hosts may expose the membership field without the queue configuration field.
      const entry = await getFollowedMergeQueueEntry(connection, token, target, signal);
      return entry ? { enabled: null, enqueued: true } : undefined;
    }
    const pr = response?.data?.node;
    if (
      pr?.id !== target.nodeId ||
      pr.state !== "OPEN" ||
      pr.headRefOid !== target.headSha ||
      pr.baseRefOid !== target.baseSha ||
      pr.baseRefName !== target.baseBranch
    )
      return undefined;

    const entry = pr.mergeQueueEntry;
    if (entry !== null && (typeof entry?.id !== "string" || !entry.id)) return undefined;
    const enabled = typeof pr.isMergeQueueEnabled === "boolean" ? pr.isMergeQueueEnabled : null;
    const canEnqueue =
      enabled === true &&
      entry === null &&
      buildGraphqlUrl(connection) === "https://api.github.com/graphql" &&
      ["WRITE", "MAINTAIN", "ADMIN"].includes(pr.repository?.viewerPermission);
    return { enabled, enqueued: entry !== null, ...(canEnqueue && { canEnqueue: true }) };
  }

  async function getFollowedMergeQueueEntry(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; baseBranch: string },
    signal?: AbortSignal,
  ): Promise<{ id: string; enqueuedAt: string } | null | undefined> {
    const response = await graphQLReader(
      connection,
      token,
      signal,
    )(
      `query FollowedPullRequestMergeQueue($id: ID!) {
        node(id: $id) {
          ... on PullRequest {
            id
            headRefOid
            baseRefOid
            baseRefName
            state
            mergeQueueEntry { id enqueuedAt }
          }
        }
      }`,
      { id: target.nodeId },
    );
    const pr = response?.data?.node;
    if (
      response?.errors?.length ||
      pr?.id !== target.nodeId ||
      pr.headRefOid !== target.headSha ||
      pr.state !== "OPEN" ||
      pr.baseRefOid !== target.baseSha ||
      pr.baseRefName !== target.baseBranch
    ) {
      return undefined;
    }
    const entry = pr.mergeQueueEntry;
    if (entry === null) return null;
    if (typeof entry?.id !== "string" || !entry.id || typeof entry.enqueuedAt !== "string") return undefined;
    const enqueuedAt = Date.parse(entry.enqueuedAt);
    return Number.isFinite(enqueuedAt) ? { id: entry.id, enqueuedAt: new Date(enqueuedAt).toISOString() } : undefined;
  }

  function attachProject(connection: Connection, token: string, url: string) {
    return resolveGitHubProject(
      graphQLReader(connection, token),
      String(connection.hostUrl || "https://github.com"),
      url,
    );
  }

  const resolvedProjects = new Map<string, { at: number; project: SavedGitHubProject }>();

  async function listBranches(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    { perPage = 100 }: ListBranchesOptions = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    const signal = AbortSignal.timeout(15_000);
    const branches = await paginate(
      (page) =>
        `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=${perPage}&page=${page}`,
      token,
      perPage,
      connection,
      undefined,
      undefined,
      { signal, verifyNext: verifyScopedPage },
    );
    signal.throwIfAborted();
    return branches;
  }

  return {
    searchPullRequests,
    searchPullRequestPage,
    listOpenPullRequestsForBranches,
    getRepositoryForFork,
    getRepository,
    getPullRequestTemplate,
    listPullRequestTemplates,
    getPullRequest,
    addPullRequestEntries,
    getReviewHistory,
    listPullRequestFiles,
    listReviews,
    listReviewComments,
    listIssueComments,
    listCheckRuns,
    getCombinedStatus,
    getFollowedCheckInputs,
    graphQLReader,
    getAsyncMergeRequestResult,
    getPullRequestMergeQueueState,
    getFollowedMergeQueueEntry,
    attachProject,
    resolvedProjects,
    listBranches,
  };
}
