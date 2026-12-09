import { exactGitHubRestId } from "./github-utils.js";
import type { GitHubReactionRequest } from "../shared/github-reaction.js";
/**
 * GitHub REST API client — raw fetch with ETag caching and audit logging.
 *
 * Mirrors the shape of azure-devops-api.js:
 *   createGitHubApi(fetchImpl, { auditLogger }) → { requestJson, ...endpoint helpers }
 *
 * Auth: Bearer token (PAT).  Works with github.com and GitHub Enterprise Server.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  gitHubMergeRequestIdPattern,
  type GitHubPullRequestStack,
  type GitHubAsyncMergeRequestResult,
  type GitHubPullRequestStackLayer,
  type GitHubPullRequestStackMergeScope,
  type GitHubStackBasePreview,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import { GitHubGraphQLMutationError, GitHubHttpError } from "./github-http-error.js";
import {
  readGitHubReviewThreads,
  readGitHubThreadReplyPages,
  readGitHubThreadReplies,
} from "./github-review-threads.js";
import type { GitHubDiffRevision } from "./github-review-anchor.js";
import {
  resolveGitHubProject,
  isTemporaryProjectReadFailure,
  readGitHubProject,
  readGitHubProjectDraftCard,
  verifyGitHubProjectDraftCard,
  readGitHubIssueProjects,
  readGitHubIssueProjectActivity,
  updateGitHubProjectCardField,
} from "./github-projects.js";
import type {
  GitHubIssueCreate,
  GitHubIssueCreateResult,
  GitHubIssueStatusChange,
  GitHubIssueStatusOption,
  GitHubIssueUpdate,
} from "../shared/github-issue.js";
import {
  mutateGitHubIssueStatus,
  readGitHubIssueStatusAccess,
  readGitHubRepositoryStatuses,
} from "./github-issue-status.js";
import { gitHubNamedPullRequestTemplatePattern, gitHubPullRequestSearchPageSize } from "../shared/github-pr-lookup.js";
import type { SavedGitHubProject, GitHubProjectFieldChange } from "../shared/github-project.js";
import { readGitHubViewedFiles } from "./github-viewed-files.js";
import {
  createGitHubIssue,
  readGitHubIssueActivity,
  readGitHubIssuePermissions,
  searchGitHubIssues,
  setGitHubIssueStatus,
  updateGitHubIssue,
} from "./github-issues.js";
import {
  prepareGitHubActionsCommand,
  readGitHubActionsCatalog,
  readGitHubActionsJobLog,
  readGitHubCheckDetail,
} from "./github-actions.js";
import { prepareGitHubActionsDispatch } from "./github-actions-dispatch.js";
import type {
  GitHubActionsCatalogRequest,
  GitHubActionsJobLogRequest,
  GitHubActionsCommandRequest,
  GitHubActionsCommandOutcome,
} from "../shared/github-actions-catalog.js";
import { readGitHubReviewHistory } from "./github-review-history.js";
import { createGitHubIssueAttachmentReader } from "./github-issue-attachment-fetch.js";
import type { GitHubIssueAttachmentResult } from "../shared/github-issue-attachments.js";
import type { GitHubReviewHistoryRequest } from "../shared/github-review-history.js";
import {
  createEtagJsonClient,
  type EtagJsonAuditEntry,
  type EtagJsonRequestOptions,
} from "./shared/etag-json-client.js";
import type {
  GitHubIssueActivityComment,
  GitHubIssueActivityEvent,
  GitHubIssueActivityIssue,
  GitHubIssueActivityMarkers,
} from "./automations/github-issue-activity.js";

export { GitHubHttpError } from "./github-http-error.js";

const GITHUB_API_VERSION = "2022-11-28";

interface Connection {
  apiBaseUrl?: string;
  id?: string;
  profileId?: string;
  [key: string]: unknown;
}

interface RequestJsonOptions extends EtagJsonRequestOptions {
  token?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body?: any;
  accept?: string;
}

interface ListUserReposOptions {
  perPage?: number;
  sort?: string;
}

interface ListBranchesOptions {
  perPage?: number;
}

type SubmitReviewOptions =
  | { event: string; body?: string; commitId?: string; comments?: never }
  | {
      event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
      body?: string;
      commitId: string;
      comments: readonly [ReviewCommentLocation, ...ReviewCommentLocation[]];
    };

interface ReviewCommentLocation {
  body: string;
  path: string;
  line: number;
  startLine?: number;
  side: "LEFT" | "RIGHT";
}

interface CreateReviewCommentOptions extends ReviewCommentLocation {
  commitId: string;
}

function validOptionalGitHubRestId(id: unknown): boolean {
  return id == null || (typeof id === "number" && Number.isSafeInteger(id) && id > 0);
}

function matchesReportedCommitSha(ref: string, reportedSha: unknown): boolean {
  return (
    !/^[a-f0-9]{40}$/i.test(ref) ||
    reportedSha == null ||
    (typeof reportedSha === "string" && reportedSha.toLowerCase() === ref.toLowerCase())
  );
}

function matchesCheckRunRevision(
  ref: string,
  run: { head_sha?: unknown; check_suite?: { head_sha?: unknown } } | null,
) {
  return matchesReportedCommitSha(ref, run?.head_sha) && matchesReportedCommitSha(ref, run?.check_suite?.head_sha);
}

function verifyGitHubPageCount(previous: number | undefined, reported: unknown, resource: string): number | undefined {
  if (reported == null) return previous;
  if (
    typeof reported !== "number" ||
    !Number.isSafeInteger(reported) ||
    reported < 0 ||
    (previous !== undefined && reported !== previous)
  ) {
    throw new Error(`GitHub returned an inconsistent ${resource} count.`);
  }
  return reported;
}

/**
 * GraphQL reports a primary (and sometimes a secondary) rate limit as HTTP 200 with a `RATE_LIMITED`
 * error. Raise it as the same cooldown error a 403/429 produces so the session backs off. Other
 * GraphQL errors stay in the body for the caller.
 */
function graphQLRateLimitError(response: Response, data: unknown): GitHubHttpError | undefined {
  const errors = (data as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || !errors.length) return undefined;
  // An unrelated error on the request that spent the last point is not a rate limit: a mutation may have
  // executed. Without a RATE_LIMITED error, only a request-level failure with no data counts.
  const rateLimited =
    errors.some((error) => (error as { type?: unknown } | null)?.type === "RATE_LIMITED") ||
    (response.headers?.get?.("x-ratelimit-remaining") === "0" &&
      (data as { data?: unknown }).data == null &&
      errors.every((error) => !Array.isArray((error as { path?: unknown } | null)?.path)));
  return rateLimited ? new GitHubHttpError(response, "rate limited", Date.now(), true) : undefined;
}

function reviewCommentBody({ body, path, line, side, startLine }: ReviewCommentLocation) {
  return {
    body,
    path,
    line,
    side,
    ...(startLine !== undefined && { start_line: startLine, start_side: side }),
  };
}

interface CreatePullRequestOptions {
  title: string;
  body?: string;
  head: string;
  headRepository?: string;
  base: string;
  draft?: boolean;
}

export function createGitHubApi(
  fetchImpl: typeof globalThis.fetch,
  { auditLogger }: { auditLogger?: (entry: EtagJsonAuditEntry) => void } = {},
) {
  const { requestJson: fetchJson, clearCacheScope } = createEtagJsonClient<RequestJsonOptions>(fetchImpl, {
    buildJsonHeaders({ token, headers = {}, accept = "application/vnd.github+json" }) {
      return {
        Accept: accept,
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...headers,
      };
    },
    errorPrefix: "GitHub",
    requestIdHeader: "x-github-request-id",
    extractErrorMessage(parsedBody, fallback) {
      const parsed = parsedBody as { message?: string };
      return parsed?.message || fallback;
    },
    treatNoContentAsNull: true,
    redirect: "error",
    createHttpError: (response, message) => new GitHubHttpError(response, message),
    auditLogger,
  });

  const sessions = new Map<
    string,
    {
      fingerprint: string;
      scope: string;
      controller: AbortController;
    }
  >();
  const cooldowns = new Map<string, Map<string, GitHubHttpError>>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended, as in the client
  async function requestJson(url: string, options: RequestJsonOptions = {}): Promise<any> {
    const target = new URL(url);
    const category = target.pathname.endsWith("/graphql")
      ? "graphql"
      : target.pathname.endsWith("/search/issues")
        ? "search"
        : "core";
    const budgets = options.cacheScope ? cooldowns.get(options.cacheScope) : undefined;
    const now = Date.now();
    const sharedBlock = budgets?.get("*");
    const resourceBlock = budgets?.get(category);
    if (sharedBlock && sharedBlock.retryAt > now) throw sharedBlock;
    if (resourceBlock && resourceBlock.retryAt > now) throw resourceBlock;
    budgets?.delete("*");
    budgets?.delete(category);

    const headers = {
      ...(target.origin === "https://api.github.com" &&
        category !== "graphql" && { "X-GitHub-Api-Version": GITHUB_API_VERSION }),
      ...options.headers,
    };
    try {
      // Documents are built by the API methods. Only pass their declared operation metadata to the logger.
      const operation =
        category === "graphql" && typeof options.body?.query === "string"
          ? /^\s*(query|mutation)\s+([A-Za-z_][A-Za-z0-9_]{0,127})\s*[({]/.exec(options.body.query)
          : null;
      const auditClassification: RequestJsonOptions["auditClassification"] = operation
        ? { operation: operation[2], category: operation[1] === "query" ? "read" : "write", resourceType: "graphql" }
        : undefined;
      return await fetchJson(url, {
        ...options,
        headers,
        auditClassification,
        auditResponseHasError:
          category === "graphql"
            ? (data) => {
                const errors = (data as { errors?: unknown } | null)?.errors;
                return Array.isArray(errors) && errors.length > 0;
              }
            : undefined,
        successResponseError: category === "graphql" ? graphQLRateLimitError : undefined,
      });
    } catch (error) {
      if (options.cacheScope && error instanceof GitHubHttpError) {
        if (error.cooldown && options.signal && !options.signal.aborted) {
          const bucket = cooldowns.get(options.cacheScope) ?? new Map<string, GitHubHttpError>();
          bucket.set(error.cooldown === "secondary" ? "*" : error.rateLimitResource || category, error);
          cooldowns.set(options.cacheScope, bucket);
        } else if (error.status === 401) {
          clearCacheScope(options.cacheScope);
        }
      }
      throw error;
    }
  }

  function sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions {
    if (!connection?.id) return { token };
    const slot = JSON.stringify([connection.profileId ?? "default", connection.id]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([buildApiBase(connection), connection.currentUserLogin, token]))
      .digest("hex");
    let session = sessions.get(slot);
    if (!session || session.fingerprint !== fingerprint) {
      if (session) {
        session.controller.abort();
        clearCacheScope(session.scope);
        cooldowns.delete(session.scope);
      }
      session = { fingerprint, scope: randomUUID(), controller: new AbortController() };
      sessions.set(slot, session);
    }
    return { token, cacheScope: session.scope, signal: session.controller.signal };
  }

  function forgetSession(slot: string): void {
    const session = sessions.get(slot);
    if (!session) return;
    session.controller.abort();
    clearCacheScope(session.scope);
    cooldowns.delete(session.scope);
    sessions.delete(slot);
  }

  function forgetConnectionSession(connectionId: string, profileId: string): void {
    forgetSession(JSON.stringify([profileId, connectionId]));
  }

  function forgetInactiveSessions(connections: Connection[]): void {
    const active = new Set(
      connections.map((connection) => JSON.stringify([connection.profileId ?? "default", connection.id])),
    );
    for (const slot of sessions.keys()) {
      if (!active.has(slot)) forgetSession(slot);
    }
  }

  function nextPage(link: string | null, currentUrl: string): string | undefined {
    const tokens = link?.match(/<[^<>]*>|"(?:\\.|[^"\\])*"|[;,=]|[^\s<>"=;,]+/g) ?? [];
    let target: string | undefined;
    let relation: string | undefined;
    for (const [index, token] of tokens.entries()) {
      if (token === ",") {
        target = undefined;
        relation = undefined;
      } else if (token.startsWith("<") && !target) {
        target = token.slice(1, -1);
      } else if (target && relation === undefined && token === ";") {
        const [name, equals, value] = tokens.slice(index + 1, index + 4);
        if (name?.toLowerCase() !== "rel" || equals !== "=" || !value) continue;
        relation = value.startsWith('"') ? value.slice(1, -1) : value;
        if (!relation.toLowerCase().split(/\s+/).includes("next")) continue;
        const url = new URL(target, currentUrl);
        if (url.origin !== new URL(currentUrl).origin || url.username || url.password) {
          throw new Error("GitHub pagination target has a different origin or contains credentials.");
        }
        return url.href;
      }
    }
    return undefined;
  }

  async function paginate(
    buildPageUrl: (page: number) => string,
    token: string | undefined,
    perPage: number,
    connection?: Connection,
    selectItems: (response: unknown) => unknown = (response) => response,
    onPartial?: () => void,
    {
      signal,
      verifyNext,
      pageBudget,
      stopAfterPage,
    }: {
      signal?: AbortSignal;
      verifyNext?: (next: string, expected: string) => string;
      pageBudget?: { startPage?: number; pages: number; onExhausted: () => void };
      stopAfterPage?: (_items: unknown[]) => boolean;
    } = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    const results: unknown[] = [];
    const visited = new Set<string>();
    const session = sessionOptions(connection, token);
    const options = {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
    };
    const startPage = pageBudget?.startPage ?? 1;
    const firstUrl = buildPageUrl(startPage);
    let url = firstUrl;
    const pageLimit = Math.min(100, startPage + (pageBudget?.pages ?? 100) - 1);
    try {
      for (let page = startPage; page <= pageLimit; page++) {
        if (visited.has(url)) throw new Error("GitHub pagination repeated a page.");
        visited.add(url);
        let link: string | null = null;
        const response = await requestJson(url, {
          ...options,
          onLink: (value) => {
            link = value;
          },
        });
        const batch = selectItems(response);
        if (!Array.isArray(batch)) throw new Error("GitHub returned an invalid list response.");
        results.push(...batch);
        if (stopAfterPage?.(batch)) return results;
        let next = nextPage(link, url);
        if (next && verifyNext) next = verifyNext(next, buildPageUrl(page + 1));
        if (!next && (link || batch.length < perPage)) return results;
        if (page < pageLimit) url = next ?? buildPageUrl(page + 1);
      }
      if (pageBudget) {
        pageBudget.onExhausted();
        return results;
      }
      throw new Error("GitHub pagination exceeded the request limit.");
    } catch (error) {
      if (!onPartial || options.signal?.aborted || (error instanceof GitHubHttpError && error.status === 401))
        throw error;
      onPartial();
      return results;
    }
  }

  // ---------------------------------------------------------------------------
  // URL builders
  // ---------------------------------------------------------------------------

  function buildApiBase(connection: Connection): string {
    return (connection.apiBaseUrl as string) || "https://api.github.com";
  }

  // User
  function buildGetUserUrl(connection: Connection): string {
    return `${buildApiBase(connection)}/user`;
  }

  // Search
  function buildSearchIssuesUrl(connection: Connection, query: string, perPage = 100): string {
    return `${buildApiBase(connection)}/search/issues?q=${encodeURIComponent(query)}&per_page=${perPage}&sort=updated&order=desc`;
  }

  // Pulls
  function buildPullRequestUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`;
  }

  function buildPullRequestFilesUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/files?per_page=${perPage}`;
  }

  // Reviews
  function buildPullRequestReviewsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;
  }

  function buildSubmitReviewUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;
  }

  // Review comments (line-level)
  function buildReviewCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments?per_page=${perPage}&sort=created&direction=asc`;
  }

  function buildCreateReviewCommentUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments`;
  }

  function buildCreateReviewCommentReplyUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    commentId: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments/${encodeURIComponent(String(commentId))}/replies`;
  }

  // Issue comments (general conversation)
  function buildIssueCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments?per_page=${perPage}`;
  }

  function buildCreateIssueCommentUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments`;
  }

  // Check runs
  function buildCheckRunsUrl(connection: Connection, owner: string, repo: string, ref: string, perPage = 100): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${ref}/check-runs?per_page=${perPage}`;
  }

  // Combined status
  function buildCombinedStatusUrl(connection: Connection, owner: string, repo: string, ref: string): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${ref}/status`;
  }

  function buildGraphqlUrl(connection: Connection): string {
    const apiBase = buildApiBase(connection).replace(/\/$/, "");
    return apiBase.endsWith("/api/v3")
      ? `${apiBase.slice(0, -"/api/v3".length)}/api/graphql`
      : `${apiBase.replace(/\/api$/, "")}/graphql`;
  }

  // Review requests
  function buildRequestedReviewersUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/requested_reviewers`;
  }

  // ---------------------------------------------------------------------------
  // High-level API methods
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function getAuthenticatedUser(connection: Connection, token: string): Promise<any> {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const result = await requestJson(buildGetUserUrl(connection), {
      ...session,
      cacheScope: randomUUID(),
      signal,
    });
    signal.throwIfAborted();
    return result;
  }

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

  async function getProjectBoard(
    connection: Connection,
    token: string,
    project: SavedGitHubProject,
    cursor?: string,
    sourceDraftId?: string,
    signal?: AbortSignal,
    /**
     * The UI revalidates the saved view before every card page. An agent that pages the whole board to find one
     * card sets this to resolve it once and reuse it for the next pages of that walk.
     */
    { reuseResolved = false }: { reuseResolved?: boolean } = {},
  ) {
    const query = graphQLReader(connection, token, signal);
    // The key holds the session's cache scope, which changes with the token or the connection, so a new one
    // resolves again.
    const resolvedKey = `${sessionOptions(connection, token).cacheScope}\0${project.url}\0${project.viewId ?? ""}`;
    const remembered = reuseResolved && cursor && project.viewId ? resolvedProjects.get(resolvedKey) : undefined;
    const reused = remembered && Date.now() - remembered.at < 60_000 ? remembered : undefined;
    // Compare the stored hosted identity before requesting card content.
    const current =
      cursor && !project.viewId
        ? project
        : reused
          ? reused.project
          : await resolveGitHubProject(query, String(connection.hostUrl || "https://github.com"), project.url);
    if (
      current.projectId !== project.projectId ||
      current.viewId !== project.viewId ||
      current.accountId !== project.accountId
    ) {
      throw new Error("The confirmed GitHub project or account changed. Attach the project again.");
    }
    if (reuseResolved && project.viewId) {
      for (const [key, entry] of resolvedProjects) if (Date.now() - entry.at >= 60_000) resolvedProjects.delete(key);
      // Only a fresh resolve starts a new 60 s window; serving from the memo keeps its original time.
      resolvedProjects.set(resolvedKey, { at: reused?.at ?? Date.now(), project: current });
    }
    const board = await readGitHubProject(query, current, cursor);
    signal?.throwIfAborted();
    if (
      !sourceDraftId ||
      board.items.some((item) => item.id === sourceDraftId) ||
      board.hiddenItemIds?.includes(sourceDraftId)
    )
      return board;
    const sourceDraft = await readGitHubProjectDraftCard(query, current, sourceDraftId).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (!isTemporaryProjectReadFailure(error)) throw error;
      return undefined;
    });
    return sourceDraft ? { ...board, sourceDraft } : board;
  }

  async function verifyProjectDraftCard(
    connection: Connection,
    token: string,
    project: SavedGitHubProject,
    itemId: string,
  ) {
    await verifyGitHubProjectDraftCard(graphQLReader(connection, token), project, itemId);
  }

  const projectFieldWrites = new Map<string, Promise<unknown>>();

  async function setProjectCardField(
    connection: Connection,
    token: string,
    saved: SavedGitHubProject,
    change: GitHubProjectFieldChange,
    assertCurrent: () => void,
  ) {
    const key = JSON.stringify([buildGraphqlUrl(connection), saved.projectId, change.itemId, change.fieldId]);
    const deadline = AbortSignal.timeout(20_000);
    const write = async () => {
      deadline.throwIfAborted();
      assertCurrent();
      const query = graphQLReader(connection, token, deadline);
      const current = await resolveGitHubProject(query, String(connection.hostUrl || "https://github.com"), saved.url);
      if (
        current.projectId !== saved.projectId ||
        current.viewId !== saved.viewId ||
        current.accountId !== saved.accountId
      ) {
        throw new Error("The confirmed GitHub project or account changed. Attach the project again.");
      }
      let verify: typeof query | undefined;
      return updateGitHubProjectCardField(query, current, change, assertCurrent, (document, variables) => {
        verify ??= graphQLReader(connection, token);
        return verify(document, variables);
      });
    };
    const previous = projectFieldWrites.get(key);
    const pending = previous ? previous.then(write, write) : write();
    projectFieldWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (projectFieldWrites.get(key) === pending) projectFieldWrites.delete(key);
    }
  }

  function getReviewThreadReplies(
    connection: Connection,
    token: string,
    pullRequestId: string,
    threadId: string,
    rootId: number,
    revision: GitHubDiffRevision,
    pageBudget: 3 | 6 = 3,
    signal?: AbortSignal,
  ) {
    return readGitHubThreadReplies(
      graphQLReader(connection, token, signal),
      pullRequestId,
      threadId,
      rootId,
      revision,
      pageBudget,
    );
  }

  async function getReviewThreadReplyPages(
    connection: Connection,
    token: string,
    pullRequestId: string,
    threadId: string,
    rootId: number,
    revision: GitHubDiffRevision,
    continuation?: { cursor: string; knownReplyIds: number[] },
    signal?: AbortSignal,
  ) {
    const result = await readGitHubThreadReplyPages(
      graphQLReader(connection, token, signal),
      pullRequestId,
      threadId,
      rootId,
      revision,
      6,
      continuation,
    );
    if (!result.verified)
      throw new Error("GitHub could not verify this review thread. Refresh the pull request and try again.");
    return { replies: result.replies, ...(result.nextCursor && { nextCursor: result.nextCursor }) };
  }

  function getReviewThreadMetadata(
    connection: Connection,
    token: string,
    nodeId: string,
    revision: GitHubDiffRevision,
    signal?: AbortSignal,
    verifyForWrite = false,
  ) {
    return readGitHubReviewThreads(graphQLReader(connection, token, signal), nodeId, revision, verifyForWrite);
  }

  function getViewedFiles(
    connection: Connection,
    token: string,
    nodeId: string,
    revision: { headSha: string; baseSha: string },
    signal?: AbortSignal,
    verifyForWrite = false,
  ) {
    return readGitHubViewedFiles(graphQLReader(connection, token, signal), nodeId, revision, verifyForWrite);
  }

  async function setFileViewed(
    connection: Connection,
    token: string,
    pullRequestId: string,
    path: string,
    viewed: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const field = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const query = `mutation SetFileViewed($id: ID!, $path: String!) {
      ${field}(input: {pullRequestId: $id, path: $path}) { pullRequest { id } }
    }`;
    const data = await requestPullRequestMutation(connection, token, query, { id: pullRequestId, path }, signal);
    if (data?.errors?.length || data?.data?.[field]?.pullRequest?.id !== pullRequestId) {
      throw new Error("GitHub did not confirm the requested file viewed state.");
    }
  }

  async function setReviewThreadResolved(
    connection: Connection,
    token: string,
    threadId: string,
    resolved: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const query = `mutation SetReviewThreadResolved($id: ID!) {
      ${field}(input: {threadId: $id}) { thread { id isResolved } }
    }`;
    const result = await requestPullRequestMutation(connection, token, query, { id: threadId }, signal);
    const data = result as {
      errors?: unknown[];
      data?: Record<string, { thread?: { id?: string; isResolved?: boolean } }>;
    } | null;
    const thread = data?.data?.[field]?.thread;
    if (data?.errors?.length || thread?.id !== threadId || thread.isResolved !== resolved) {
      throw new Error("GitHub did not confirm the requested review thread status.");
    }
  }

  async function getPullRequestActivity(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    startPage = 1,
    requestSignal?: AbortSignal,
  ) {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signals = [session.signal, requestSignal, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    return readGitHubIssueActivity(
      (path) => requestJson(`${apiBase}${path}`, { ...session, signal }),
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}`,
      URL.parse(String(connection.hostUrl || "https://github.com"))?.origin,
      startPage,
    );
  }

  async function getIssueViewerPermissions(
    connection: Connection,
    session: RequestJsonOptions,
    signal: AbortSignal,
    nodeId: string,
    issueUrl: string,
  ) {
    const permissionSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    try {
      return await readGitHubIssuePermissions(
        (query, variables) =>
          requestJson(buildGraphqlUrl(connection), {
            ...session,
            signal: permissionSignal,
            method: "POST",
            body: { query, variables },
          }),
        nodeId,
        issueUrl,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return undefined;
    }
  }

  async function searchIssues(
    connection: Connection,
    token: string,
    request: Pick<
      Parameters<typeof searchGitHubIssues>[0],
      | "query"
      | "repositoryScope"
      | "readAccountOwners"
      | "includeBody"
      | "lean"
      | "expectedIssueId"
      | "includePreview"
      | "discussionPage"
      | "activityPage"
      | "projectPage"
      | "projectActivityPage"
      | "state"
      | "assignedToMe"
      | "commentedByMe"
      | "authoredByMe"
      | "author"
      | "label"
      | "milestone"
      | "status"
      | "updatedWithin"
      | "page"
      | "pageSize"
      | "markUncacheable"
    > & { signal?: AbortSignal },
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(15_000);
    const signals = [session.signal, request.signal, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    return searchGitHubIssues({
      ...request,
      readPermissions: (nodeId, issueUrl) => getIssueViewerPermissions(connection, session, signal, nodeId, issueUrl),
      readStatusAccess: (nodeId, issueUrl) =>
        readGitHubIssueStatusAccess(graphQLReader(connection, token, signal), nodeId, issueUrl),
      readProjects: (nodeId, issueUrl, page) =>
        readGitHubIssueProjects(graphQLReader(connection, token, signal), nodeId, issueUrl, page),
      readProjectActivity: (nodeId, issueUrl, page) =>
        readGitHubIssueProjectActivity(graphQLReader(connection, token, signal), nodeId, issueUrl, page),
      apiBase,
      hostUrl: String(connection.hostUrl || "https://github.com"),
      connectionId: connection.id || "",
      read: (path) => requestJson(`${apiBase}${path}`, { ...session, signal }),
      repositoryFilters: Array.isArray(connection.repositoryFilters) ? connection.repositoryFilters : [],
      ownerFilters: Array.isArray(connection.ownerFilters) ? connection.ownerFilters : [],
    });
  }

  // ---------------------------------------------------------------------------
  // Repository issue activity for automations. Responses are reduced to metadata here so that issue and
  // comment bodies never reach the caller, its logs or an automation's EVENT.json.
  // ---------------------------------------------------------------------------

  const ISSUE_ACTIVITY_PAGE_SIZE = 50;
  const ISSUE_ACTIVITY_MAX_PAGES = 5;

  function issueActivityIssue(value: unknown): GitHubIssueActivityIssue | null {
    const issue = value as {
      number?: unknown;
      title?: unknown;
      html_url?: unknown;
      state?: unknown;
      created_at?: unknown;
      labels?: unknown;
      pull_request?: unknown;
      user?: { login?: unknown } | null;
    } | null;
    if (!issue || typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number < 1)
      return null;
    return {
      number: issue.number,
      title: typeof issue.title === "string" ? issue.title : "",
      webUrl: typeof issue.html_url === "string" ? issue.html_url : "",
      state: issue.state === "closed" ? "closed" : "open",
      createdAt: typeof issue.created_at === "string" ? issue.created_at : "",
      labels: Array.isArray(issue.labels)
        ? issue.labels
            .map((label) => (typeof label === "string" ? label : (label as { name?: unknown } | null)?.name))
            .filter((name): name is string => typeof name === "string" && name.length > 0)
        : [],
      isPullRequest: issue.pull_request != null,
      ...(typeof issue.user?.login === "string" ? { author: issue.user.login } : {}),
    };
  }

  function repositoryIssuesBase(connection: Connection, owner: string, repo: string): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  /** Session (so rate-limit cooldowns are recorded and shared) plus a deadline, so a hung request cannot stall polling. */
  function issueActivitySession(connection: Connection, token: string, signal?: AbortSignal, timeoutMs = 20_000) {
    const session = sessionOptions(connection, token);
    const signals = [session.signal, signal, AbortSignal.timeout(timeoutMs)].filter((value): value is AbortSignal =>
      Boolean(value),
    );
    return { ...session, signal: AbortSignal.any(signals) };
  }

  /** Link headers are followed with the token, so keep them on this host and on the same repository list. */
  function verifyIssueActivityPage(next: string, expected: string): string {
    const linked = new URL(next);
    const canonical = new URL(expected);
    const suffix = /(\/issues(?:\/events|\/comments)?)$/iu.exec(canonical.pathname)?.[1]?.toLowerCase();
    const alias = /^.*\/repositories\/\d+(\/issues(?:\/events|\/comments)?)$/iu.exec(linked.pathname)?.[1];
    const matchesPath =
      linked.pathname.toLowerCase() === canonical.pathname.toLowerCase() ||
      Boolean(suffix && alias && alias.toLowerCase() === suffix);
    if (
      linked.origin !== canonical.origin ||
      !matchesPath ||
      linked.hash ||
      [...linked.searchParams].some(
        ([key, value]) => canonical.searchParams.get(key) !== value || linked.searchParams.getAll(key).length !== 1,
      ) ||
      [...canonical.searchParams.keys()].some((key) => linked.searchParams.getAll(key).length !== 1)
    )
      throw new Error("GitHub returned an unexpected pagination link.");
    return next;
  }

  function issueActivityPages(
    connection: Connection,
    token: string,
    url: (page: number) => string,
    signal: AbortSignal | undefined,
    stopAfterPage?: (items: unknown[]) => boolean,
    onTruncated?: () => void,
  ): Promise<unknown[]> {
    return paginate(url, token, ISSUE_ACTIVITY_PAGE_SIZE, connection, undefined, undefined, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      stopAfterPage,
      verifyNext: verifyIssueActivityPage,
      // An unusually busy window is cut at the page limit rather than failing the whole poll. Events and updated
      // issues are read newest first, so their oldest part is dropped; comments are read oldest first, so their newest
      // part is dropped. The caller is told through onTruncated and logs it.
      pageBudget: { pages: ISSUE_ACTIVITY_MAX_PAGES, onExhausted: () => onTruncated?.() },
    });
  }

  /** The newest ids and issue number, used to baseline a repository without replaying its history. */
  async function readIssueActivityMarkers(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<GitHubIssueActivityMarkers> {
    const base = repositoryIssuesBase(connection, owner, repo);
    const session = issueActivitySession(connection, token, signal);
    const [events, comments, issues] = await Promise.all([
      requestJson(`${base}/issues/events?per_page=1`, session),
      requestJson(`${base}/issues/comments?sort=created&direction=desc&per_page=1`, session),
      requestJson(`${base}/issues?state=all&sort=created&direction=desc&per_page=1`, session),
    ]);
    const id = (list: unknown) => {
      const value = Array.isArray(list) ? (list[0] as { id?: unknown } | undefined)?.id : undefined;
      return typeof value === "number" && Number.isSafeInteger(value) ? value : 0;
    };
    const number = Array.isArray(issues) ? (issues[0] as { number?: unknown } | undefined)?.number : undefined;
    return {
      eventId: id(events),
      commentId: id(comments),
      issueNumber: typeof number === "number" && Number.isSafeInteger(number) ? number : 0,
    };
  }

  /** Issue events newer than `afterId`, newest first. PR events carry `issue.isPullRequest`. */
  async function listRepositoryIssueEvents(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    afterId: number,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityEvent[]> {
    const base = repositoryIssuesBase(connection, owner, repo);
    const raw = await issueActivityPages(
      connection,
      token,
      (page) => `${base}/issues/events?per_page=${ISSUE_ACTIVITY_PAGE_SIZE}&page=${page}`,
      signal,
      (items) => items.some((item) => ((item as { id?: unknown } | null)?.id as number) <= afterId),
      onTruncated,
    );
    const events: GitHubIssueActivityEvent[] = [];
    for (const item of raw as Array<{
      id?: unknown;
      event?: unknown;
      created_at?: unknown;
      actor?: { login?: unknown } | null;
      label?: { name?: unknown } | null;
      assignee?: { login?: unknown } | null;
      issue?: unknown;
    } | null>) {
      const issue = issueActivityIssue(item?.issue);
      if (
        !item ||
        typeof item.id !== "number" ||
        item.id <= afterId ||
        typeof item.event !== "string" ||
        typeof item.created_at !== "string" ||
        !issue
      )
        continue;
      events.push({
        id: item.id,
        event: item.event,
        createdAt: item.created_at,
        issue,
        ...(typeof item.actor?.login === "string" ? { actor: item.actor.login } : {}),
        ...(typeof item.label?.name === "string" ? { label: item.label.name } : {}),
        ...(typeof item.assignee?.login === "string" ? { assignee: item.assignee.login } : {}),
      });
    }
    return events;
  }

  /** Issue and pull request comments created after `afterId`, from a window starting at `since`. */
  async function listRepositoryIssueComments(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    since: string,
    afterId: number,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityComment[]> {
    const base = repositoryIssuesBase(connection, owner, repo);
    const raw = await issueActivityPages(
      connection,
      token,
      (page) =>
        `${base}/issues/comments?since=${encodeURIComponent(since)}&sort=created&direction=asc&per_page=${ISSUE_ACTIVITY_PAGE_SIZE}&page=${page}`,
      signal,
      undefined,
      onTruncated,
    );
    const comments: GitHubIssueActivityComment[] = [];
    for (const item of raw as Array<{
      id?: unknown;
      created_at?: unknown;
      issue_url?: unknown;
      user?: { login?: unknown } | null;
    } | null>) {
      const number = typeof item?.issue_url === "string" ? /\/issues\/(\d+)$/u.exec(item.issue_url)?.[1] : undefined;
      if (!item || typeof item.id !== "number" || item.id <= afterId || typeof item.created_at !== "string" || !number)
        continue;
      comments.push({
        id: item.id,
        createdAt: item.created_at,
        issueNumber: Number(number),
        ...(typeof item.user?.login === "string" ? { author: item.user.login } : {}),
      });
    }
    return comments;
  }

  /** Issues and pull requests updated since `since`, any state. */
  async function listRepositoryIssuesSince(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    since: string,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityIssue[]> {
    const base = repositoryIssuesBase(connection, owner, repo);
    const raw = await issueActivityPages(
      connection,
      token,
      (page) =>
        `${base}/issues?state=all&since=${encodeURIComponent(since)}&sort=updated&direction=desc&per_page=${ISSUE_ACTIVITY_PAGE_SIZE}&page=${page}`,
      signal,
      undefined,
      onTruncated,
    );
    return raw.map(issueActivityIssue).filter((issue): issue is GitHubIssueActivityIssue => Boolean(issue));
  }

  async function getRepositoryIssueMetadata(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    signal?: AbortSignal,
  ): Promise<GitHubIssueActivityIssue | null> {
    const base = repositoryIssuesBase(connection, owner, repo);
    return issueActivityIssue(
      await requestJson(`${base}/issues/${number}`, issueActivitySession(connection, token, signal)),
    );
  }

  const issueStateWrites = new Map<string, Promise<unknown>>();

  async function updateIssue(
    connection: Connection,
    token: string,
    change: GitHubIssueUpdate,
    assertCurrent: () => void,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const key = JSON.stringify([apiBase, change.repository.toLowerCase(), change.number]);
    const timeout = AbortSignal.timeout(15_000);
    const write = () => {
      timeout.throwIfAborted();
      assertCurrent();
      const session = sessionOptions(connection, token);
      const headers = { "Cache-Control": "no-cache" };
      const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
      return updateGitHubIssue(
        {
          apiBase,
          hostUrl: String(connection.hostUrl || "https://github.com"),
          connectionId: connection.id || "",
          read: (path) => requestJson(`${apiBase}${path}`, { ...session, headers, signal }),
          write: (path, body) => requestJson(`${apiBase}${path}`, { ...session, signal, method: "PATCH", body }),
          postComment: (path, body) => requestJson(`${apiBase}${path}`, { ...session, signal, method: "POST", body }),
          readPermissions: (nodeId, issueUrl) =>
            getIssueViewerPermissions(connection, session, signal, nodeId, issueUrl),
          readBack: (path) => {
            const recovery = AbortSignal.timeout(6000);
            return requestJson(`${apiBase}${path}`, {
              ...session,
              headers,
              signal: session.signal ? AbortSignal.any([session.signal, recovery]) : recovery,
            });
          },
          assertCurrent,
        },
        change,
      );
    };
    const previous = issueStateWrites.get(key);
    const pending = previous ? previous.then(write, write) : Promise.resolve().then(write);
    issueStateWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (issueStateWrites.get(key) === pending) issueStateWrites.delete(key);
    }
  }

  /** Changes the status of one issue; serialised per issue with the other issue writes. */
  async function setIssueStatus(
    connection: Connection,
    token: string,
    change: GitHubIssueStatusChange,
    assertCurrent: () => void,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const key = JSON.stringify([apiBase, change.repository.toLowerCase(), change.number]);
    const timeout = AbortSignal.timeout(15_000);
    const write = () => {
      timeout.throwIfAborted();
      assertCurrent();
      const session = sessionOptions(connection, token);
      const headers = { "Cache-Control": "no-cache" };
      const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
      const graphQL = graphQLReader(connection, token, signal);
      return setGitHubIssueStatus(
        {
          apiBase,
          hostUrl: String(connection.hostUrl || "https://github.com"),
          connectionId: connection.id || "",
          read: (path) => requestJson(`${apiBase}${path}`, { ...session, headers, signal }),
          readBack: (path) => {
            const recovery = AbortSignal.timeout(6000);
            return requestJson(`${apiBase}${path}`, {
              ...session,
              headers,
              signal: session.signal ? AbortSignal.any([session.signal, recovery]) : recovery,
            });
          },
          readStatusAccess: (nodeId, issueUrl) => readGitHubIssueStatusAccess(graphQL, nodeId, issueUrl),
          mutate: (nodeId, statusId) => mutateGitHubIssueStatus(graphQL, nodeId, statusId),
          assertCurrent,
        },
        change,
      );
    };
    const previous = issueStateWrites.get(key);
    const pending = previous ? previous.then(write, write) : Promise.resolve().then(write);
    issueStateWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (issueStateWrites.get(key) === pending) issueStateWrites.delete(key);
    }
  }

  const readIssueAttachment = createGitHubIssueAttachmentReader();

  /** One attachment of an issue for inline display; see `github-issue-attachment-fetch.ts` for what it refuses. */
  async function fetchIssueAttachment(
    connection: Connection,
    token: string,
    request: { repository: string; issueNumber: number; assetUrl: string },
    assertCurrent: () => void,
  ): Promise<GitHubIssueAttachmentResult> {
    assertCurrent();
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const webHost = URL.parse(String(connection.hostUrl || "https://github.com"))?.host ?? "github.com";
    return readIssueAttachment(
      {
        webHost,
        token,
        fetchImpl,
        assertCurrent,
        ...(session.signal ? { signal: session.signal } : {}),
        readJson: (path, signal) =>
          requestJson(`${apiBase}${path}`, {
            ...session,
            signal: AbortSignal.any([
              ...(session.signal ? [session.signal] : []),
              ...(signal ? [signal] : []),
              AbortSignal.timeout(12_000),
            ]),
          }),
      },
      { connectionId: connection.id || "", ...request },
    );
  }

  const issueCreations = new Map<string, Promise<GitHubIssueCreateResult>>();

  async function createIssue(
    connection: Connection,
    token: string,
    request: GitHubIssueCreate,
    assertCurrent: () => void,
  ) {
    assertCurrent();
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const key = createHash("sha256")
      .update(
        JSON.stringify([session.cacheScope, apiBase, request.repository.toLowerCase(), request.title, request.body]),
      )
      .digest("hex");
    const previous = issueCreations.get(key);
    if (previous) {
      const result = await previous;
      assertCurrent();
      return result;
    }
    const timeout = AbortSignal.timeout(15_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    const pending = createGitHubIssue(
      {
        apiBase,
        hostUrl: String(connection.hostUrl || "https://github.com"),
        connectionId: connection.id || "",
        read: (path) =>
          requestJson(`${apiBase}${path}`, { ...session, signal, headers: { "Cache-Control": "no-cache" } }),
        post: (path, body) => requestJson(`${apiBase}${path}`, { ...session, signal, method: "POST", body }),
        readBack: (path) => {
          const recovery = AbortSignal.timeout(6000);
          return requestJson(`${apiBase}${path}`, {
            ...session,
            headers: { "Cache-Control": "no-cache" },
            signal: session.signal ? AbortSignal.any([session.signal, recovery]) : recovery,
          });
        },
        assertCurrent,
      },
      request,
    );
    issueCreations.set(key, pending);
    try {
      return await pending;
    } finally {
      if (issueCreations.get(key) === pending) issueCreations.delete(key);
    }
  }

  async function getActionsCatalog(connection: Connection, token: string, request: GitHubActionsCatalogRequest) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(20_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    const read = (path: string, readSignal: AbortSignal) =>
      requestJson(`${apiBase}${path}`, { ...session, signal: readSignal });
    const repositoryPath = request.repository.split("/").map(encodeURIComponent).join("/");
    const permissionTimeout = AbortSignal.timeout(4_000);
    const permissionSignal = session.signal ? AbortSignal.any([session.signal, permissionTimeout]) : permissionTimeout;
    const [catalog, repository] = await Promise.allSettled([
      readGitHubActionsCatalog({
        request,
        read,
        apiBase,
        hostUrl: String(connection.hostUrl || "https://github.com"),
        signal,
      }),
      // Only the UI shows the write access; a caller that does not need it skips the extra repository read.
      request.skipWriteAccess ? Promise.resolve(null) : read(`/repos/${repositoryPath}`, permissionSignal),
    ]);
    session.signal?.throwIfAborted();
    if (
      repository.status === "rejected" &&
      repository.reason instanceof GitHubHttpError &&
      repository.reason.status === 401
    ) {
      throw repository.reason;
    }
    if (catalog.status === "rejected") throw catalog.reason;
    const result = catalog.value;
    const metadata = repository.status === "fulfilled" ? repository.value : null;
    const matches =
      typeof metadata?.full_name === "string" && metadata.full_name.toLowerCase() === request.repository.toLowerCase();
    const push = matches ? metadata.permissions?.push : undefined;
    return {
      ...result,
      repositoryWriteAccess:
        push === true ? ("confirmed" as const) : push === false ? ("denied" as const) : ("unknown" as const),
    };
  }

  async function prepareActionsCommand(connection: Connection, token: string, request: GitHubActionsCommandRequest) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const freshSignal = () => {
      const timeout = AbortSignal.timeout(10_000);
      return session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    };
    const read = (path: string, deadline?: AbortSignal) => {
      const signal = freshSignal();
      return requestJson(`${apiBase}${path}`, {
        ...session,
        signal: deadline ? AbortSignal.any([signal, deadline]) : signal,
        headers: { "Cache-Control": "no-cache" },
      });
    };
    const cloud = apiBase === "https://api.github.com";
    const post = async (path: string, body?: unknown) => {
      const url = `${apiBase}${path}`;
      const start = Date.now();
      let response: Response | undefined;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: freshSignal(),
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            ...(cloud && { "X-GitHub-Api-Version": GITHUB_API_VERSION }),
            ...(body !== undefined && { "Content-Type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return response;
      } finally {
        const requestId = response?.headers?.get?.("x-github-request-id");
        try {
          auditLogger?.({
            method: "POST",
            url,
            statusCode: response?.status ?? 0,
            success: response?.ok ?? false,
            durationMs: Date.now() - start,
            ...(requestId && { requestId }),
          });
        } catch {
          // A logging failure must not change the result of an Actions submission.
        }
      }
    };
    const isRejected = (status: number) => [400, 401, 403, 404, 409, 422, 429].includes(status);
    if (request.action === "dispatch") {
      const deadline = AbortSignal.timeout(25_000);
      const dispatchRead = (path: string) =>
        requestJson(`${apiBase}${path}`, {
          ...session,
          signal: AbortSignal.any([freshSignal(), deadline]),
          headers: { "Cache-Control": "no-cache" },
        });
      const plan = await prepareGitHubActionsDispatch(
        request,
        apiBase,
        String(connection.hostUrl || (cloud ? "https://github.com" : new URL(apiBase).origin)),
        dispatchRead,
        async (path) => {
          try {
            const ref = await dispatchRead(path);
            if (ref?.ref !== `refs/${decodeURIComponent(path.split("/git/ref/")[1])}`) {
              throw new Error("GitHub did not confirm the requested ref.");
            }
            return true;
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status === 404) return false;
            throw error;
          }
        },
      );
      return {
        ...plan,
        async submit(
          assertCurrent?: () => void,
          onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>,
        ): Promise<GitHubActionsCommandOutcome> {
          try {
            assertCurrent?.();
            await plan.assertRef();
            deadline.throwIfAborted();
            assertCurrent?.();
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status === 401) {
              await onAuthenticationFailure?.(error);
              return { kind: "rejected" };
            }
            return { kind: "stale" };
          }
          const response = await post(plan.path, { ...plan.body, ...(cloud && { return_run_details: true }) });
          if (response.status === 200) {
            const receipt: unknown = await response.json().catch(() => undefined);
            const id = (receipt as { workflow_run_id?: number } | undefined)?.workflow_run_id;
            return typeof id === "number" && Number.isSafeInteger(id) && id > 0
              ? { kind: "accepted", runId: id }
              : { kind: "accepted" };
          }
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 204) return { kind: "accepted" };
          if (response.status === 401) await onAuthenticationFailure?.(new GitHubHttpError(response, ""));
          return { kind: isRejected(response.status) ? "rejected" : "uncertain" };
        },
      };
    }
    const plan = await prepareGitHubActionsCommand(request, apiBase, read);
    return {
      ...plan,
      async submit(
        assertCurrent?: () => void,
        onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>,
      ): Promise<GitHubActionsCommandOutcome> {
        try {
          assertCurrent?.();
          await plan.assertRunCurrent();
          assertCurrent?.();
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status === 401) {
            await onAuthenticationFailure?.(error);
            return { kind: "rejected" };
          }
          return { kind: "stale" };
        }
        const kind = await plan.submit(async (path) => {
          const response = await post(path);
          await response.body?.cancel().catch(() => undefined);
          if (response.status === (plan.target.action === "cancel-run" ? 202 : 201)) return "accepted";
          if (response.status === 401) await onAuthenticationFailure?.(new GitHubHttpError(response, ""));
          if (isRejected(response.status)) return "rejected";
          throw new Error(`GitHub returned HTTP ${response.status}.`);
        }, onAuthenticationFailure);
        return { kind };
      },
    };
  }

  function getActionsJobLog(
    connection: Connection,
    token: string,
    request: GitHubActionsJobLogRequest,
    signal?: AbortSignal,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const signals = [signal, session.signal, AbortSignal.timeout(20_000)].filter((value): value is AbortSignal =>
      Boolean(value),
    );
    return readGitHubActionsJobLog({
      request,
      read: (path, readSignal) => requestJson(`${apiBase}${path}`, { ...session, signal: readSignal }),
      apiBase,
      token,
      fetchImpl,
      signal: AbortSignal.any(signals),
    });
  }

  async function getCheckDetail(
    connection: Connection,
    token: string,
    target: {
      owner: string;
      repo: string;
      checkRunId: number;
      pullNumber: number;
      headSha: string;
      includeLog: boolean;
      comparePrevious?: boolean;
      annotationPage?: import("../shared/github-check-detail.js").GitHubCheckAnnotationPage;
    },
    signal?: AbortSignal,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const signals = [signal, session.signal, AbortSignal.timeout(20_000)].filter((value): value is AbortSignal =>
      Boolean(value),
    );
    return readGitHubCheckDetail({
      fetchImpl,
      read: (path, readSignal) => requestJson(`${apiBase}${path}`, { ...session, signal: readSignal }),
      apiBase,
      hostUrl: String(connection.hostUrl || "https://github.com"),
      token,
      repository: target,
      checkRunId: target.checkRunId,
      pullNumber: target.pullNumber,
      headSha: target.headSha,
      includeLog: target.includeLog,
      comparePrevious: target.comparePrevious,
      annotationPage: target.annotationPage,
      signal: AbortSignal.any(signals),
    });
  }

  async function rerunCheckSuite(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    checkSuiteId: string | number,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    const suiteId = exactGitHubRestId(checkSuiteId);
    if (!suiteId) throw new Error("Invalid GitHub check suite ID.");
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-suites/${suiteId}/rerequest`;
    return requestPullRequestWrite(connection, token, url, { method: "POST" }, signal);
  }

  async function listRequestedReviewers(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    onIncomplete?: () => void,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    const url = buildRequestedReviewersUrl(connection, owner, repo, pullNumber);
    const session = sessionOptions(connection, token);
    return requestJson(url, {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      onLink: (link) => {
        if (nextPage(link, url)) onIncomplete?.();
      },
    });
  }

  async function getPullRequestReviewerPermission(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    login: string,
    signal?: AbortSignal,
  ): Promise<{ login: string; id: number } | null> {
    const session = sessionOptions(connection, token);
    const result = await requestJson(
      `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
      {
        ...session,
        signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      },
    );
    const user = result?.user;
    if (
      !["write", "maintain", "admin"].includes(result?.permission) ||
      typeof user?.login !== "string" ||
      user.login.toLowerCase() !== login.toLowerCase() ||
      !Number.isSafeInteger(user.id) ||
      user.id <= 0
    )
      return null;
    return { login: user.login, id: user.id };
  }

  async function getPullRequestTeamReviewerPermission(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    slug: string,
    signal?: AbortSignal,
  ): Promise<{ login: string; id: number } | null> {
    const base = buildApiBase(connection);
    const session = sessionOptions(connection, token);
    const options = {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
    };
    const team = await requestJson(
      `${base}/orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(slug)}`,
      options,
    );
    if (
      typeof team?.slug !== "string" ||
      team.slug.toLowerCase() !== slug.toLowerCase() ||
      typeof team.organization?.login !== "string" ||
      team.organization.login.toLowerCase() !== owner.toLowerCase() ||
      !Number.isSafeInteger(team.id) ||
      team.id <= 0 ||
      !Number.isSafeInteger(team.organization.id) ||
      team.organization.id <= 0
    )
      return null;

    const repository = await requestJson(
      `${base}/orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(team.slug)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { ...options, headers: { Accept: "application/vnd.github.v3.repository+json" } },
    );
    if (
      typeof repository?.full_name !== "string" ||
      repository.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      !["push", "maintain", "admin"].some((permission) => repository.permissions?.[permission] === true)
    )
      return null;

    return { login: `${team.organization.login}/${team.slug}`, id: team.id };
  }

  async function hasPreviousTeamReviewRequest(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; teamId: number; organization: string; slug: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const read = graphQLReader(connection, token, signal);
    let cursor: string | null = null;
    const visited = new Set<string>();
    for (let page = 0; page < 3; page += 1) {
      const response = await read(
        `query PreviousTeamReviewRequest($id: ID!, $before: String) {
          node(id: $id) {
            ... on PullRequest {
              id state headRefOid baseRefOid
              timelineItems(last: 50, before: $before, itemTypes: [REVIEW_REQUESTED_EVENT]) {
                nodes {
                  ... on ReviewRequestedEvent {
                    requestedReviewer { ... on Team { databaseId slug organization { login } } }
                  }
                }
                pageInfo { hasPreviousPage startCursor }
              }
            }
          }
        }`,
        { id: target.nodeId, before: cursor },
      );
      const pr = response?.data?.node;
      const timeline = pr?.timelineItems;
      if (
        response?.errors?.length ||
        pr?.id !== target.nodeId ||
        pr.state !== "OPEN" ||
        pr.headRefOid !== target.headSha ||
        pr.baseRefOid !== target.baseSha ||
        !Array.isArray(timeline?.nodes)
      )
        return false;

      const matchesTeam = timeline.nodes.some(
        (
          event: {
            requestedReviewer?: { databaseId?: number; slug?: string; organization?: { login?: string } };
          } | null,
        ) => {
          const reviewer = event?.requestedReviewer;
          return (
            reviewer?.databaseId === target.teamId &&
            reviewer.slug?.toLowerCase() === target.slug.toLowerCase() &&
            reviewer.organization?.login?.toLowerCase() === target.organization.toLowerCase()
          );
        },
      );
      if (matchesTeam) return true;

      const previous = timeline.pageInfo?.startCursor;
      if (
        timeline.pageInfo?.hasPreviousPage !== true ||
        typeof previous !== "string" ||
        !previous ||
        visited.has(previous)
      ) {
        return false;
      }
      visited.add(previous);
      cursor = previous;
    }
    return false;
  }

  async function requestPullRequestReviewer(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number | string,
    login: string,
    repeat: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const teamSlug = login.split("/")[1];
    const url = buildRequestedReviewersUrl(connection, owner, repo, number);
    return requestPullRequestWrite(
      connection,
      token,
      repeat ? `${url}/rerequest` : url,
      {
        ...(repeat && { headers: { "X-GitHub-Api-Version": "2026-03-10" } }),
        method: "POST",
        body: teamSlug ? { team_reviewers: [teamSlug] } : { reviewers: [login] },
      },
      signal,
    );
  }

  function writeRequestOptions(connection: Connection, token: string, signal?: AbortSignal): RequestJsonOptions {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(15_000);
    const signals = [session.signal, signal, timeout].filter((value): value is AbortSignal => Boolean(value));
    return { ...session, signal: AbortSignal.any(signals) };
  }

  async function readPullRequestWriteReceipt(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    receipt: { kind: "issues" | "pulls"; id: number } | { kind: "review"; number: number; id: number },
    deadline?: AbortSignal,
  ) {
    if (
      !Number.isSafeInteger(receipt.id) ||
      receipt.id < 1 ||
      (receipt.kind === "review" && (!Number.isSafeInteger(receipt.number) || receipt.number < 1))
    ) {
      throw new Error("Invalid GitHub write receipt identity.");
    }
    const root = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const path =
      receipt.kind === "review"
        ? `/pulls/${receipt.number}/reviews/${receipt.id}`
        : `/${receipt.kind}/comments/${receipt.id}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signal = AbortSignal.any(
      [session.signal, deadline, timeout].filter((value): value is AbortSignal => Boolean(value)),
    );
    const result = await requestJson(`${root}${path}`, {
      ...session,
      headers: { "Cache-Control": "no-cache" },
      signal,
    });
    signal.throwIfAborted();
    return result;
  }

  async function createIssueComment(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    body: string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateIssueCommentUrl(connection, owner, repo, pullNumber),
      { method: "POST", body: { body } },
      signal,
    );
  }

  async function createReviewComment(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    { commitId, ...comment }: CreateReviewCommentOptions,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateReviewCommentUrl(connection, owner, repo, pullNumber),
      {
        method: "POST",
        body: { commit_id: commitId, ...reviewCommentBody(comment) },
      },
      signal,
    );
  }

  async function verifyReviewCommentReplyTarget(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number | string,
    signal?: AbortSignal,
    expectedPath?: string,
  ): Promise<void> {
    const invalidTarget = "The GitHub review thread could not be verified on this pull request.";
    if (!/^[1-9][0-9]*$/.test(String(commentId)) || !Number.isSafeInteger(Number(commentId))) {
      throw new Error(invalidTarget);
    }
    const pullUrl = buildPullRequestUrl(connection, owner, repo, pullNumber);
    const commentUrl = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`;
    const session = sessionOptions(connection, token);
    const comment: { id?: number; pull_request_url?: string; in_reply_to_id?: number; path?: string } | null =
      await requestJson(commentUrl, {
        ...session,
        signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      });
    if (
      String(comment?.id) !== String(commentId) ||
      typeof comment?.pull_request_url !== "string" ||
      comment.pull_request_url.toLowerCase() !== pullUrl.toLowerCase() ||
      (expectedPath !== undefined && comment.path !== expectedPath) ||
      comment.in_reply_to_id != null
    ) {
      throw new Error(invalidTarget);
    }
  }

  async function setPullRequestCommentReaction(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    accountId: string,
    { commentId, commentKind, reaction, present }: Omit<GitHubReactionRequest, "prKey">,
    assertConnectionCurrent: () => void,
    deadline?: AbortSignal,
  ): Promise<void> {
    if (!Number.isSafeInteger(commentId) || commentId < 1) throw new Error("Invalid GitHub comment ID.");
    const root = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const review = commentKind === "github-review-comment";
    const commentUrl = `${root}/${review ? "pulls" : "issues"}/comments/${commentId}`;
    const expectedTarget = `${root}/${review ? "pulls" : "issues"}/${pullNumber}`;
    const options = writeRequestOptions(connection, token, deadline);
    options.signal?.throwIfAborted();
    const comment = await requestJson(commentUrl, options);
    options.signal?.throwIfAborted();
    const target = review ? comment?.pull_request_url : comment?.issue_url;
    if (
      comment?.id !== commentId ||
      typeof target !== "string" ||
      target.toLowerCase() !== expectedTarget.toLowerCase()
    ) {
      throw new Error("GitHub could not verify this comment on the selected pull request.");
    }
    const url = `${commentUrl}/reactions`;
    const readReaction = async (readOptions: RequestJsonOptions): Promise<number | undefined> => {
      let hasMore = false;
      const rows = await requestJson(`${url}?content=${encodeURIComponent(reaction)}&per_page=100`, {
        ...readOptions,
        onLink: (link) => {
          hasMore = nextPage(link, url) !== undefined;
        },
      });
      readOptions.signal?.throwIfAborted();
      if (!Array.isArray(rows)) throw new Error("GitHub did not return a valid reaction list.");
      const matches = rows.filter((entry) => entry?.content === reaction && String(entry?.user?.id) === accountId);
      if (!matches.length && !hasMore && rows.length < 100) return undefined;
      const id = matches[0]?.id;
      if (
        matches.length !== 1 ||
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        rows.some((entry) => entry !== matches[0] && String(entry?.id) === String(id))
      ) {
        throw new Error("GitHub could not verify your reaction on this comment.");
      }
      return id;
    };
    const previousId = present ? undefined : await readReaction(options);
    assertConnectionCurrent();
    if (!present && previousId === undefined) return;
    options.signal?.throwIfAborted();
    let submissionError: unknown;
    let confirmed = false;
    try {
      if (present) {
        const receipt = await requestJson(url, { ...options, method: "POST", body: { content: reaction } });
        confirmed =
          Number.isSafeInteger(receipt?.id) &&
          receipt.id > 0 &&
          receipt.content === reaction &&
          String(receipt.user?.id) === accountId;
      } else {
        await requestJson(`${url}/${previousId}`, { ...options, method: "DELETE" });
      }
      options.signal?.throwIfAborted();
    } catch (error) {
      if (
        error instanceof GitHubHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        (present || error.status !== 404)
      ) {
        throw error;
      }
      confirmed = false;
      submissionError = error;
    }
    assertConnectionCurrent();
    if (confirmed) return;
    const id = await readReaction(writeRequestOptions(connection, token));
    assertConnectionCurrent();
    if ((id !== undefined) !== present) {
      throw new Error("GitHub did not confirm the requested reaction. Refresh the pull request to check its status.", {
        cause: submissionError,
      });
    }
  }

  async function createReviewCommentReply(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    commentId: number | string,
    body: string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateReviewCommentReplyUrl(connection, owner, repo, pullNumber, commentId),
      {
        method: "POST",
        body: { body },
      },
      signal,
    );
  }

  async function listUserRepos(
    connection: Connection,
    token: string,
    { perPage = 100, sort = "pushed" }: ListUserReposOptions = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    return paginate(
      (page) => `${buildApiBase(connection)}/user/repos?per_page=${perPage}&sort=${sort}&direction=desc&page=${page}`,
      token,
      perPage,
      connection,
    );
  }

  /**
   * Names a user can pick in the issue filters of one repository: labels, milestone titles and assignable users.
   * One page of 100 each is enough for suggestions; the filters stay free text for anything beyond it.
   */
  async function listIssueFilterOptions(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
  ): Promise<{
    labels: string[];
    milestones: string[];
    users: string[];
    statuses: GitHubIssueStatusOption[];
    /** The status read failed (not "GitHub has none"), so the statuses are missing rather than empty. */
    statusesFailed?: true;
  }> {
    let statusesFailed = false as boolean;
    const session = sessionOptions(connection, token);
    const signal = AbortSignal.any(
      [session.signal, AbortSignal.timeout(15_000)].filter((value): value is AbortSignal => Boolean(value)),
    );
    const base = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const names = async (path: string, field: "name" | "title" | "login"): Promise<string[]> => {
      const rows = await requestJson(`${base}/${path}`, { ...session, signal });
      if (!Array.isArray(rows)) throw new Error("GitHub returned an invalid list response.");
      return rows.flatMap((row) => {
        const value = (row as Record<string, unknown> | null)?.[field];
        return typeof value === "string" && value ? [value] : [];
      });
    };
    const [labels, milestones, users, statuses] = await Promise.all([
      names("labels?per_page=100", "name"),
      names("milestones?state=all&per_page=100", "title"),
      names("assignees?per_page=100", "login"),
      // Statuses are optional: a host without the field answers GraphQL errors and gives none, not an error. Any other
      // non-auth failure also gives none, but is reported so the answer is not kept as if GitHub had none.
      readGitHubRepositoryStatuses(graphQLReader(connection, token, signal), owner, repo).catch((error: unknown) => {
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        if (!(error instanceof GitHubHttpError && error.status === 404)) statusesFailed = true;
        return [];
      }),
    ]);
    return { labels, milestones, users, statuses, ...(statusesFailed && { statusesFailed: true as const }) };
  }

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

  async function submitReview(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    { event, body = "", commitId, comments }: SubmitReviewOptions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    if (
      comments &&
      (!comments.length ||
        !commitId?.trim() ||
        (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES"))
    ) {
      throw new Error("A review with inline comments requires a commit and an explicit review decision.");
    }
    return requestPullRequestWrite(connection, token, buildSubmitReviewUrl(connection, owner, repo, pullNumber), {
      method: "POST",
      body: {
        event,
        body: body || undefined,
        commit_id: commitId || undefined,
        comments: comments?.map(reviewCommentBody),
      },
    });
  }

  async function requestPullRequestMutation(
    connection: Connection,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return requestPullRequestWrite(
      connection,
      token,
      buildGraphqlUrl(connection),
      {
        method: "POST",
        body: { query, variables },
      },
      signal,
    );
  }

  async function requestPullRequestWrite(
    connection: Connection,
    token: string,
    url: string,
    request: Pick<RequestJsonOptions, "method" | "body" | "headers">,
    signal?: AbortSignal,
  ) {
    const options = writeRequestOptions(connection, token, signal);
    options.signal?.throwIfAborted();
    const result = await requestJson(url, { ...options, ...request });
    options.signal?.throwIfAborted();
    return result;
  }

  function hasPartialMutationResult(data: unknown, errors: Array<{ path?: unknown }>): boolean {
    // A nested field error can null out a mutation payload after the write has executed.
    return (
      (data !== null && typeof data === "object" && Object.values(data).some((value) => value != null)) ||
      errors.some((error) => Array.isArray(error?.path) && error.path.length > 1)
    );
  }

  async function runPullRequestMutation(
    connection: Connection,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const result = await requestPullRequestMutation(connection, token, query, variables, signal);
    if (Array.isArray(result?.errors) && result.errors.length) {
      if (hasPartialMutationResult(result.data, result.errors)) return null;
      throw new GitHubGraphQLMutationError(
        result.errors.map((error: { message?: string }) => error?.message || "GraphQL request failed").join("; "),
      );
    }
    return (result?.data as Record<string, unknown> | null) || null;
  }

  function stackRequestOptions(connection: Connection, token: string, signal?: AbortSignal) {
    const session = sessionOptions(connection, token);
    return {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      ...(new URL(buildApiBase(connection)).origin === "https://api.github.com" && {
        headers: { "X-GitHub-Api-Version": "2026-03-10" },
      }),
    };
  }

  async function readStackMembership(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    signal: AbortSignal,
  ) {
    if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error("Invalid GitHub pull request number.");
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/stacks?pull_request=${encodeURIComponent(String(pullNumber))}&per_page=2`;
    const options = stackRequestOptions(connection, token, signal);
    let more = false;
    const result = await requestJson(url, {
      ...options,
      onLink: (link) => {
        more = nextPage(link, url) !== undefined;
      },
    });
    options.signal?.throwIfAborted();
    return { result, more };
  }

  async function getStackMembership(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    signal?: AbortSignal,
  ): Promise<"member" | "none" | "unknown"> {
    const number = Number(pullNumber);
    if (!Number.isSafeInteger(number) || number < 1 || String(number) !== String(pullNumber)) return "unknown";
    try {
      const { result, more } = await readStackMembership(
        connection,
        token,
        owner,
        repo,
        number,
        signal ?? AbortSignal.timeout(8000),
      );
      if (!Array.isArray(result) || more || result.length > 1) return "unknown";
      if (!result.length) return "none";
      const layers = result[0]?.pull_requests;
      return Array.isArray(layers) && layers.some((pr: { number?: unknown } | null) => pr?.number === number)
        ? "member"
        : "unknown";
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return "unknown";
    }
  }

  async function previewPullRequestStackBase(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    branch: string,
    deadline = AbortSignal.timeout(8000),
  ): Promise<GitHubStackBasePreview> {
    try {
      const host = new URL(String(connection.hostUrl || "https://github.com"));
      const apiBase = buildApiBase(connection);
      if (host.origin !== "https://github.com" || new URL(apiBase).origin !== "https://api.github.com") {
        return { status: "unsupported" };
      }
      const repository = `${owner}/${repo}`.toLowerCase();
      const scope = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const url = `${scope}/pulls?${new URLSearchParams({ state: "open", head: `${owner}:${branch}`, per_page: "2" })}`;
      const options = sessionOptions(connection, token);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      let more = false;
      const candidates = await requestJson(url, {
        ...options,
        signal,
        onLink: (link) => {
          more = nextPage(link, url) !== undefined;
        },
      });
      signal.throwIfAborted();
      if (!Array.isArray(candidates) || more || candidates.length > 1) return { status: "unknown" };
      if (!candidates.length) return { status: "none" };
      const candidate = candidates[0];
      const number = candidate?.number;
      if (!Number.isSafeInteger(number) || number < 1) return { status: "unknown" };

      const [parent, remoteBranch] = await Promise.all([
        getPullRequest(connection, token, owner, repo, number, signal),
        requestJson(`${scope}/branches/${encodeURIComponent(branch)}`, { ...options, signal }),
      ]);
      const head = parent?.head as
        { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      const base = parent?.base as
        { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      const sha = head?.sha;
      if (
        !parent ||
        parent.number !== number ||
        !validOptionalGitHubRestId(candidate.id) ||
        !validOptionalGitHubRestId(parent.id) ||
        (candidate.id != null && candidate.id !== parent.id) ||
        (typeof candidate.node_id === "string" && candidate.node_id !== parent.node_id) ||
        (candidate.state != null && candidate.state !== "open") ||
        candidate.merged_at != null ||
        parent.state !== "open" ||
        parent.merged_at != null ||
        head?.ref !== branch ||
        (candidate.head?.ref != null && candidate.head.ref !== head.ref) ||
        (candidate.base?.ref != null && candidate.base.ref !== base?.ref) ||
        (candidate.base?.sha != null && candidate.base.sha !== base?.sha) ||
        (base?.sha != null && (typeof base.sha !== "string" || !/^[0-9a-f]{40}$/i.test(base.sha))) ||
        (candidate.head?.repo?.id != null && candidate.head.repo.id !== head.repo?.id) ||
        (candidate.base?.repo?.id != null && candidate.base.repo.id !== base?.repo?.id) ||
        !validOptionalGitHubRestId(head.repo?.id) ||
        !validOptionalGitHubRestId(base?.repo?.id) ||
        (head.repo?.id != null && base?.repo?.id != null && head.repo.id !== base.repo.id) ||
        typeof sha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(sha) ||
        candidate.head?.sha !== sha ||
        remoteBranch?.name !== branch ||
        remoteBranch.commit?.sha !== sha ||
        String(head.repo?.full_name || "").toLowerCase() !== repository ||
        String(base?.repo?.full_name || "").toLowerCase() !== repository ||
        typeof base?.ref !== "string" ||
        !base.ref ||
        base.ref === branch
      ) {
        return { status: "unknown" };
      }
      const parentUrl = new URL(`/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`, host).href;
      const parentNodeId = typeof parent.node_id === "string" && parent.node_id ? parent.node_id : undefined;
      const parentIdentity = {
        parentNumber: number,
        parentUrl,
        parentHeadSha: sha,
        ...(typeof base.sha === "string" && { parentBaseSha: base.sha }),
        ...(typeof parent.id === "number" && { parentRestId: parent.id }),
        ...(parentNodeId && { parentNodeId }),
      };
      const stack = await getPullRequestStack(connection, token, owner, repo, number, sha, signal, {
        restId: parent.id,
        nodeId: parentNodeId,
        baseSha: parentIdentity.parentBaseSha,
      });
      signal.throwIfAborted();
      if (stack.status === "none") return { status: "create", ...parentIdentity, trunk: base.ref };
      if (stack.status !== "member") {
        return { status: stack.status };
      }
      if (
        !stack.open ||
        !stack.id ||
        stack.layers.at(-1)?.number !== number ||
        !["open", "draft"].includes(stack.layers.at(-1)?.state || "")
      ) {
        return { status: "not-top" };
      }
      return {
        status: "append",
        ...parentIdentity,
        trunk: stack.trunk,
        stackNumber: stack.number,
        stackId: stack.id,
      };
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return { status: "unknown" };
    }
  }

  async function registerPullRequestInStack(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    registration: GitHubPendingStackRegistration,
    assertCurrent: () => void,
  ): Promise<number> {
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error("Invalid GitHub pull request number for stack registration.");
    }
    const apiBase = buildApiBase(connection);
    if (
      new URL(apiBase).origin !== "https://api.github.com" ||
      new URL(String(connection.hostUrl || "https://github.com")).origin !== "https://github.com"
    ) {
      throw new Error("Stack registration is unavailable for this GitHub host.");
    }
    const { base } = registration;
    const repository = `${owner}/${repo}`.toLowerCase();
    const preflight = AbortSignal.timeout(15_000);
    const readPr = (signal: AbortSignal) => getPullRequest(connection, token, owner, repo, number, signal);
    const pr = await readPr(preflight);
    const head = pr?.head as { ref?: string; sha?: string; repo?: { id?: unknown; full_name?: string } } | undefined;
    const target = pr?.base as { ref?: string; sha?: string; repo?: { id?: unknown; full_name?: string } } | undefined;
    const restId = pr?.id;
    const repositoryId = target?.repo?.id;
    if (
      !pr ||
      pr.number !== number ||
      !validOptionalGitHubRestId(restId) ||
      !validOptionalGitHubRestId(repositoryId) ||
      target?.repo?.full_name?.toLowerCase() !== repository ||
      (registration.repositoryId !== undefined && String(repositoryId) !== registration.repositoryId) ||
      (registration.sourceRepositoryId !== undefined && head?.repo?.id !== registration.sourceRepositoryId) ||
      (registration.pullRequestRestId !== undefined && restId !== registration.pullRequestRestId) ||
      (registration.pullRequestNodeId && pr.node_id !== registration.pullRequestNodeId)
    ) {
      throw new Error("GitHub did not verify the registered pull request's identity.");
    }
    const parentIdentity = { number: base.parentNumber, restId: base.parentRestId, nodeId: base.parentNodeId };
    const readMembership = (signal: AbortSignal) =>
      getPullRequestStack(connection, token, owner, repo, number, head?.sha, signal, {
        restId,
        repositoryId,
        nodeId: typeof pr.node_id === "string" ? pr.node_id : undefined,
        parent: parentIdentity,
      });
    const alreadyRegistered = (
      stack: GitHubPullRequestStack,
    ): stack is Extract<GitHubPullRequestStack, { status: "member" }> => {
      if (stack.status !== "member" || stack.trunk !== base.trunk) return false;
      if (base.status === "append" && (stack.number !== base.stackNumber || stack.id !== base.stackId)) return false;
      const index = stack.layers.findIndex((layer) => layer.number === number);
      return (
        index > 0 && (base.status !== "create" || index === 1) && stack.layers[index - 1].number === base.parentNumber
      );
    };
    const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
    const confirmMembershipIdentity = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      assertCurrent();
      if (nodeId == null && restId == null && repositoryId == null) return;
      const confirmedPr = await readPr(signal);
      signal.throwIfAborted();
      const confirmedHead = confirmedPr?.head as typeof head;
      const confirmedBase = confirmedPr?.base as typeof target;
      assertCurrent();
      if (
        confirmedPr?.number !== number ||
        (nodeId !== undefined && confirmedPr.node_id !== nodeId) ||
        (restId != null && confirmedPr.id !== restId) ||
        (repositoryId != null && confirmedBase?.repo?.id !== repositoryId) ||
        confirmedBase?.repo?.full_name?.toLowerCase() !== repository ||
        confirmedBase?.ref !== target.ref ||
        confirmedHead?.ref !== head?.ref ||
        confirmedHead?.sha !== head?.sha ||
        confirmedHead?.repo?.id !== head?.repo?.id ||
        confirmedHead?.repo?.full_name?.toLowerCase() !== head?.repo?.full_name?.toLowerCase()
      ) {
        throw new Error(
          "GitHub did not confirm the registered pull request's identity after reading stack membership.",
        );
      }
    };
    const membership = await readMembership(preflight);
    preflight.throwIfAborted();
    if (alreadyRegistered(membership)) {
      await confirmMembershipIdentity(preflight);
      return membership.number;
    }
    if (membership.status !== "none")
      throw new Error("GitHub did not confirm that the pull request can be registered.");

    if (
      pr.state !== "open" ||
      pr.merged_at != null ||
      head?.ref !== registration.sourceBranch ||
      target.ref !== registration.targetBranch ||
      !head.sha ||
      !/^[0-9a-f]{40}$/i.test(head.sha) ||
      !validOptionalGitHubRestId(head.repo?.id) ||
      head.repo?.full_name?.toLowerCase() !== repository
    ) {
      throw new Error("GitHub did not verify the open pull request's repository and branches.");
    }

    const fresh = await previewPullRequestStackBase(
      connection,
      token,
      owner,
      repo,
      registration.targetBranch,
      preflight,
    );
    preflight.throwIfAborted();
    if (
      fresh.status !== base.status ||
      fresh.parentNumber !== base.parentNumber ||
      fresh.parentHeadSha !== base.parentHeadSha ||
      (base.parentBaseSha !== undefined && fresh.parentBaseSha !== base.parentBaseSha) ||
      (base.parentNodeId !== undefined && fresh.parentNodeId !== base.parentNodeId) ||
      (base.parentRestId !== undefined && fresh.parentRestId !== base.parentRestId) ||
      fresh.trunk !== base.trunk ||
      (fresh.status === "append" &&
        base.status === "append" &&
        (fresh.stackNumber !== base.stackNumber || fresh.stackId !== base.stackId))
    ) {
      throw new Error("The confirmed stack base changed. Open the pull request on GitHub to review it.");
    }
    parentIdentity.restId ??= fresh.parentRestId;
    parentIdentity.nodeId ??= fresh.parentNodeId;
    const currentMembership = await readMembership(preflight);
    preflight.throwIfAborted();
    if (alreadyRegistered(currentMembership)) {
      await confirmMembershipIdentity(preflight);
      return currentMembership.number;
    }
    if (currentMembership.status !== "none") {
      throw new Error("GitHub did not confirm that the pull request can be registered.");
    }
    const latest = await readPr(preflight);
    preflight.throwIfAborted();
    const latestHead = latest?.head as typeof head;
    const latestTarget = latest?.base as typeof target;
    if (
      latest?.number !== number ||
      latest.state !== "open" ||
      latest.merged_at != null ||
      (restId != null && latest.id !== restId) ||
      latest.node_id !== pr.node_id ||
      latestHead?.ref !== head.ref ||
      latestHead?.sha !== head.sha ||
      latestHead.repo?.id !== head.repo?.id ||
      latestHead.repo?.full_name?.toLowerCase() !== repository ||
      latestTarget?.ref !== target.ref ||
      latestTarget?.sha !== target.sha ||
      latestTarget?.repo?.id !== target.repo?.id ||
      latestTarget?.repo?.full_name?.toLowerCase() !== repository
    ) {
      throw new Error("The pull request changed while checking the stack base. Review it before registering again.");
    }
    const scope = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/stacks`;
    const url = base.status === "append" ? `${scope}/${base.stackNumber}/add` : scope;
    assertCurrent();
    let submissionError: unknown;
    try {
      await requestPullRequestWrite(
        connection,
        token,
        url,
        {
          headers: stackRequestOptions(connection, token).headers,
          method: "POST",
          body: { pull_requests: base.status === "append" ? [number] : [base.parentNumber, number] },
        },
        preflight,
      );
    } catch (error) {
      if (
        error instanceof GitHubHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 409
      ) {
        throw error;
      }
      submissionError = error;
    }
    assertCurrent();
    const readback = AbortSignal.timeout(8000);
    const verified = await readMembership(readback);
    if (!alreadyRegistered(verified)) {
      assertCurrent();
      throw new Error("GitHub did not confirm stack registration.", { cause: submissionError });
    }
    await confirmMembershipIdentity(readback);
    return verified.number;
  }

  async function getPullRequestStack(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    expectedHeadSha: string | undefined,
    signal = AbortSignal.timeout(8000),
    expectedIdentity?: {
      restId?: unknown;
      repositoryId?: unknown;
      nodeId?: string;
      baseSha?: string;
      sourceBranch?: string;
      targetBranch?: string;
      sourceRepositoryId?: number;
      draft?: boolean;
      parent?: { number: number; restId?: number; nodeId?: string };
    },
  ): Promise<GitHubPullRequestStack> {
    try {
      const { result, more } = await readStackMembership(connection, token, owner, repo, pullNumber, signal);
      if (!Array.isArray(result) || more) return { status: "unknown" };
      if (!result.length) return { status: "none" };
      if (result.length !== 1) return { status: "unknown" };
      const entry = result[0];
      if (!Number.isSafeInteger(entry?.number) || entry.number < 1 || !Number.isSafeInteger(entry.id) || entry.id < 1) {
        return { status: "unknown" };
      }
      const apiRepository = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const url = `${apiRepository}/stacks/${entry.number}`;
      const sameUrl = (actual: unknown, expected: string) =>
        typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
      if (
        !sameUrl(entry.url, url) ||
        !Array.isArray(entry.pull_requests) ||
        !entry.pull_requests.some((layer: { number?: unknown } | null) => layer?.number === pullNumber)
      ) {
        return { status: "unknown" };
      }

      const detailOptions = stackRequestOptions(connection, token, signal);
      const detail = await requestJson(url, detailOptions);
      detailOptions.signal?.throwIfAborted();
      const trunk = detail?.base?.ref;
      if (
        detail?.id !== entry.id ||
        detail?.number !== entry.number ||
        !sameUrl(detail?.url, url) ||
        typeof trunk !== "string" ||
        !trunk.trim() ||
        trunk !== entry.base?.ref ||
        !Array.isArray(detail?.pull_requests) ||
        detail.pull_requests.length !== entry.pull_requests.length ||
        detail.pull_requests.length > 100
      ) {
        return { status: "unknown" };
      }
      const webHost = new URL(String(connection.hostUrl || "https://github.com"));
      const seen = new Set<number>();
      const seenRestIds = new Set<number>();
      const seenNodeIds = new Set<string>();
      const layers: GitHubPullRequestStackLayer[] = [];
      const expectedParent = expectedIdentity?.parent;
      for (const [index, layer] of detail.pull_requests.entries()) {
        const number = layer?.number;
        const listed = entry.pull_requests[index];
        const mergedAt: unknown = layer?.merged_at;
        const webUrl = new URL(`/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`, webHost)
          .href;
        if (
          !Number.isSafeInteger(number) ||
          number < 1 ||
          seen.has(number) ||
          listed?.number !== number ||
          !validOptionalGitHubRestId(listed.id) ||
          !validOptionalGitHubRestId(layer.id) ||
          (layer.id != null && seenRestIds.has(layer.id)) ||
          (layer.node_id != null &&
            (typeof layer.node_id !== "string" || !layer.node_id.trim() || seenNodeIds.has(layer.node_id))) ||
          (listed.id != null && listed.id !== layer.id) ||
          (listed.node_id != null && listed.node_id !== layer.node_id) ||
          !sameUrl(layer.url, `${apiRepository}/pulls/${number}`) ||
          !sameUrl(layer.html_url, webUrl) ||
          (layer.state !== "open" && layer.state !== "closed") ||
          (mergedAt != null &&
            (layer.state !== "closed" || typeof mergedAt !== "string" || !Number.isFinite(Date.parse(mergedAt)))) ||
          (number === pullNumber &&
            ((expectedHeadSha && layer.head?.sha !== expectedHeadSha) ||
              (expectedIdentity?.baseSha !== undefined &&
                ((layer.base?.sha != null && layer.base.sha !== expectedIdentity.baseSha) ||
                  (listed.base?.sha != null && listed.base.sha !== expectedIdentity.baseSha))) ||
              (expectedIdentity?.repositoryId != null &&
                ((layer.base?.repo?.id != null && layer.base.repo.id !== expectedIdentity.repositoryId) ||
                  (listed.base?.repo?.id != null && listed.base.repo.id !== expectedIdentity.repositoryId))) ||
              (expectedIdentity?.restId != null && layer.id !== expectedIdentity.restId) ||
              (expectedIdentity?.nodeId && layer.node_id !== expectedIdentity.nodeId))) ||
          (expectedParent &&
            number === expectedParent.number &&
            ((expectedParent.restId !== undefined && layer.id !== expectedParent.restId) ||
              (expectedParent.nodeId !== undefined && layer.node_id !== expectedParent.nodeId)))
        ) {
          return { status: "unknown" };
        }
        seen.add(number);
        if (layer.id != null) seenRestIds.add(layer.id);
        if (typeof layer.node_id === "string") seenNodeIds.add(layer.node_id);
        layers.push({
          number,
          ...(typeof layer.node_id === "string" && { nodeId: layer.node_id }),
          ...(typeof layer.id === "number" && { restId: layer.id }),
          webUrl,
          title: typeof layer.title === "string" ? layer.title.slice(0, 500) : `PR #${number}`,
          state: layer.state === "closed" ? (mergedAt != null ? "merged" : "closed") : layer.draft ? "draft" : "open",
        });
      }
      const targetIndex = layers.findIndex((layer) => layer.number === pullNumber);
      const stackRepositoryId = detail.pull_requests[targetIndex]?.base?.repo?.id;
      const mergeLayers: GitHubPullRequestStackMergeScope["layers"] = [];
      let verifiedScope =
        webHost.origin === "https://github.com" &&
        new URL(apiRepository).origin === "https://api.github.com" &&
        entry.open === true &&
        detail.open === true &&
        layers[targetIndex]?.state === "open" &&
        Boolean(expectedHeadSha);
      if (verifiedScope) {
        for (const [index, layer] of layers.slice(0, targetIndex + 1).entries()) {
          const listed = entry.pull_requests[index];
          const recorded = detail.pull_requests[index];
          if (
            listed.state !== recorded.state ||
            listed.draft !== recorded.draft ||
            (listed.merged_at ?? null) !== (recorded.merged_at ?? null)
          ) {
            verifiedScope = false;
            break;
          }
          if (layer.state !== "open" && layer.state !== "draft") continue;
          const headSha = recorded.head?.sha;
          const baseSha = recorded.base?.sha;
          const sourceBranch = recorded.head?.ref;
          const targetBranch = recorded.base?.ref;
          const sourceRepositoryId = recorded.head?.repo?.id;
          const targetRepositoryId = recorded.base?.repo?.id;
          const nodeId = recorded.node_id;
          if (
            typeof recorded.draft !== "boolean" ||
            (listed.id ?? null) !== (recorded.id ?? null) ||
            typeof headSha !== "string" ||
            !/^[0-9a-f]{40}$/i.test(headSha) ||
            typeof baseSha !== "string" ||
            !/^[0-9a-f]{40}$/i.test(baseSha) ||
            typeof nodeId !== "string" ||
            !nodeId ||
            typeof sourceBranch !== "string" ||
            !sourceBranch ||
            typeof targetBranch !== "string" ||
            !targetBranch ||
            !Number.isSafeInteger(sourceRepositoryId) ||
            sourceRepositoryId < 1 ||
            !Number.isSafeInteger(targetRepositoryId) ||
            targetRepositoryId < 1 ||
            targetRepositoryId !== stackRepositoryId ||
            (layer.number === pullNumber &&
              ((expectedIdentity?.sourceBranch !== undefined && sourceBranch !== expectedIdentity.sourceBranch) ||
                (expectedIdentity?.targetBranch !== undefined && targetBranch !== expectedIdentity.targetBranch) ||
                (expectedIdentity?.sourceRepositoryId !== undefined &&
                  sourceRepositoryId !== expectedIdentity.sourceRepositoryId) ||
                (expectedIdentity?.draft !== undefined && recorded.draft !== expectedIdentity.draft))) ||
            headSha !== listed.head?.sha ||
            recorded.node_id !== listed.node_id ||
            recorded.head?.ref !== listed.head?.ref ||
            recorded.base?.ref !== listed.base?.ref ||
            recorded.base?.sha !== listed.base?.sha ||
            recorded.head?.repo?.id !== listed.head?.repo?.id ||
            recorded.base?.repo?.id !== listed.base?.repo?.id
          ) {
            verifiedScope = false;
            break;
          }
          mergeLayers.push({
            number: layer.number,
            nodeId,
            ...(typeof recorded.id === "number" && { restId: recorded.id }),
            headSha,
            baseSha,
            sourceBranch,
            targetBranch,
            sourceRepositoryId,
            targetRepositoryId,
            draft: layer.state === "draft",
          });
        }
      }
      return {
        status: "member",
        number: detail.number,
        trunk,
        layers,
        id: detail.id,
        ...(entry.open === true && detail.open === true && { open: true as const }),
        ...(verifiedScope && { mergeScope: { stackId: detail.id, target: pullNumber, layers: mergeLayers } }),
      };
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return {
        status: error instanceof GitHubHttpError && [405, 501].includes(error.status) ? "unsupported" : "unknown",
      };
    }
  }

  async function getPullRequestActionDetails(
    connection: Connection,
    token: string,
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const url = buildGraphqlUrl(connection);
    const viewerDefault = url === "https://api.github.com/graphql" ? "viewerDefaultMergeMethod" : "";
    const result = await graphQLReader(
      connection,
      token,
      signal,
    )(
      `query PullRequestActionDetails($id: ID!) {
            node(id: $id) {
              ... on PullRequest {
                id
                headRefOid
                baseRefOid
                autoMergeRequest { enabledAt mergeMethod }
                viewerDidAuthor
                viewerCanClose
                viewerCanReopen
                viewerCanUpdate
                viewerCanEnableAutoMerge
                viewerCanDisableAutoMerge
                reviewDecision
                mergeStateStatus
                repository { nameWithOwner isInOrganization viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed ${viewerDefault} }
              }
            }
          }`,
      { id: nodeId },
    );
    if (Array.isArray(result?.errors) && result.errors.length) {
      throw new Error(
        result.errors.map((error: { message?: string }) => error?.message || "GraphQL request failed").join("; "),
      );
    }
    return (result?.data?.node as Record<string, unknown> | null) || null;
  }

  async function updatePullRequestState(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    state: "open" | "closed",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return requestPullRequestWrite(
      connection,
      token,
      buildPullRequestUrl(connection, owner, repo, pullNumber),
      {
        method: "PATCH",
        body: { state },
      },
      signal,
    );
  }

  async function mergePullRequest(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    sha: string,
    mergeMethod: "merge" | "squash" | "rebase" = "merge",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return requestPullRequestWrite(
      connection,
      token,
      `${buildPullRequestUrl(connection, owner, repo, pullNumber)}/merge`,
      {
        method: "PUT",
        body: { sha, merge_method: mergeMethod },
      },
      signal,
    );
  }

  async function enqueuePullRequest(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; baseBranch: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (buildGraphqlUrl(connection) !== "https://api.github.com/graphql") {
      throw new Error("Merge queue enrollment is available for GitHub Cloud connections.");
    }
    const query = `mutation EnqueueReviewedPullRequest($input: EnqueuePullRequestInput!) {
        enqueuePullRequest(input: $input) {
          mergeQueueEntry { id pullRequest { id headRefOid baseRefOid baseRefName state } }
        }
      }`;
    const response = await requestPullRequestMutation(
      connection,
      token,
      query,
      {
        input: { pullRequestId: target.nodeId, expectedHeadOid: target.headSha },
      },
      signal,
    );
    if (Array.isArray(response?.errors) && response.errors.length) {
      if (hasPartialMutationResult(response.data, response.errors)) return false;
      throw new GitHubGraphQLMutationError(
        "GitHub rejected or could not confirm the enqueue request. Check the pull request on GitHub.",
      );
    }
    const entry = response?.data?.enqueuePullRequest?.mergeQueueEntry;
    return (
      typeof entry?.id === "string" &&
      entry.id.length > 0 &&
      entry.pullRequest?.id === target.nodeId &&
      entry.pullRequest.headRefOid === target.headSha &&
      entry.pullRequest.baseRefOid === target.baseSha &&
      entry.pullRequest.baseRefName === target.baseBranch &&
      entry.pullRequest.state === "OPEN"
    );
  }

  async function setPullRequestDraft(
    connection: Connection,
    token: string,
    nodeId: string,
    draft: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const mutation = draft
      ? "mutation ConvertPullRequestToDraft($input: ConvertPullRequestToDraftInput!) { convertPullRequestToDraft(input: $input) { pullRequest { id isDraft } } }"
      : "mutation MarkPullRequestReadyForReview($input: MarkPullRequestReadyForReviewInput!) { markPullRequestReadyForReview(input: $input) { pullRequest { id isDraft } } }";
    return runPullRequestMutation(connection, token, mutation, { input: { pullRequestId: nodeId } }, signal);
  }

  async function setPullRequestAutoMerge(
    connection: Connection,
    token: string,
    nodeId: string,
    enabled: boolean,
    mergeMethod: "merge" | "squash" | "rebase" = "merge",
    expectedHeadOid?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const mutation = enabled
      ? "mutation EnablePullRequestAutoMerge($input: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $input) { pullRequest { id autoMergeRequest { enabledAt } } } }"
      : "mutation DisablePullRequestAutoMerge($input: DisablePullRequestAutoMergeInput!) { disablePullRequestAutoMerge(input: $input) { pullRequest { id autoMergeRequest { enabledAt } } } }";
    return runPullRequestMutation(
      connection,
      token,
      mutation,
      {
        input: enabled
          ? { pullRequestId: nodeId, mergeMethod: mergeMethod.toUpperCase(), expectedHeadOid }
          : { pullRequestId: nodeId },
      },
      signal,
    );
  }

  return {
    forgetInactiveSessions,
    forgetConnectionSession,
    requestJson,
    paginate,
    // URL builders are module-internal — every consumer goes through the
    // high-level methods below; none of the builders have external callers.
    // High-level methods
    getAuthenticatedUser,
    searchPullRequests,
    searchPullRequestPage,
    searchIssues,
    readIssueActivityMarkers,
    listRepositoryIssueEvents,
    listRepositoryIssueComments,
    listRepositoryIssuesSince,
    getRepositoryIssueMetadata,
    updateIssue,
    setIssueStatus,
    createIssue,
    fetchIssueAttachment,
    getReviewThreadMetadata,
    getReviewThreadReplies,
    getReviewThreadReplyPages,
    getViewedFiles,
    setFileViewed,
    setReviewThreadResolved,
    getPullRequestActivity,
    attachProject,
    setProjectCardField,
    getProjectBoard,
    verifyProjectDraftCard,
    getPullRequest,
    addPullRequestEntries,
    listOpenPullRequestsForBranches,
    getRepositoryForFork,
    getRepository,
    getPullRequestTemplate,
    listPullRequestTemplates,
    listPullRequestFiles,
    getReviewHistory,
    listReviews,
    listReviewComments,
    listIssueComments,
    listCheckRuns,
    getCombinedStatus,
    getFollowedCheckInputs,
    getFollowedMergeQueueEntry,
    getPullRequestMergeQueueState,
    getAsyncMergeRequestResult,
    rerunCheckSuite,
    getActionsCatalog,
    getActionsJobLog,
    prepareActionsCommand,
    getCheckDetail,
    listRequestedReviewers,
    getPullRequestReviewerPermission,
    getPullRequestTeamReviewerPermission,
    hasPreviousTeamReviewRequest,
    requestPullRequestReviewer,
    readPullRequestWriteReceipt,
    createIssueComment,
    createReviewComment,
    verifyReviewCommentReplyTarget,
    setPullRequestCommentReaction,
    createReviewCommentReply,
    submitReview,
    updatePullRequestState,
    mergePullRequest,
    enqueuePullRequest,
    setPullRequestDraft,
    setPullRequestAutoMerge,
    getPullRequestActionDetails,
    getStackMembership,
    getPullRequestStack,
    previewPullRequestStackBase,
    registerPullRequestInStack,
    listUserRepos,
    listIssueFilterOptions,
    listBranches,
    createPullRequest: async (
      connection: Connection,
      token: string,
      owner: string,
      repo: string,
      { title, body = "", head, headRepository, base, draft = false }: CreatePullRequestOptions,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
    ): Promise<any> => {
      const session = sessionOptions(connection, token);
      const timeout = AbortSignal.timeout(20_000);
      const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
      const result = await requestJson(
        `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
        {
          ...session,
          signal,
          method: "POST",
          body: { title, body: body || undefined, head, head_repo: headRepository, base, draft },
        },
      );
      signal.throwIfAborted();
      return result;
    },
  };
}
