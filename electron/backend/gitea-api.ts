import { GITEA_ATTACHMENT_MAX_BYTES, type GiteaAttachmentData } from "../shared/gitea-requests.js";
import { githubAttachmentTypeInfo, sniffGitHubAttachmentType } from "../shared/github-issue-attachments.js";
import { giteaAttachmentUrl, parseGiteaHost, parseGiteaRepository } from "../shared/gitea-host.js";
import { createEtagJsonClient, type EtagJsonRequestOptions } from "./shared/etag-json-client.js";

export interface GiteaUser {
  id: number;
  login: string;
  full_name?: string;
  avatar_url?: string;
}

export interface GiteaRepository {
  id: number;
  full_name: string;
  name: string;
  owner: GiteaUser;
  default_branch: string;
  html_url: string;
  private: boolean;
  empty?: boolean;
  has_actions?: boolean;
  has_issues?: boolean;
  has_projects?: boolean;
  permissions?: { pull: boolean; push: boolean; admin: boolean };
  parent?: GiteaRepository | null;
  allow_merge_commits?: boolean;
  allow_rebase?: boolean;
  allow_squash_merge?: boolean;
}

export interface GiteaPrBranch {
  ref: string;
  sha: string;
  repo_id: number;
  repo: GiteaRepository | null;
}

export interface GiteaPullRequest {
  id: number;
  number: number;
  title: string;
  body: string;
  content_version?: number;
  state: "open" | "closed";
  draft?: boolean;
  merged: boolean;
  mergeable?: boolean;
  merge_base?: string;
  html_url: string;
  head: GiteaPrBranch | null;
  base: GiteaPrBranch;
  user: GiteaUser;
  requested_reviewers?: GiteaUser[] | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  merged_at?: string | null;
  comments?: number;
  review_comments?: number;
  changed_files?: number;
}

export interface GiteaComment {
  assets?: GiteaAttachment[];
  issue_url?: string;
  id: number;
  user: GiteaUser;
  body: string;
  html_url: string;
  created_at: string;
  updated_at: string;
}

export interface GiteaTimelineComment extends GiteaComment {
  type: string;
  label?: GiteaLabel;
  assignee?: GiteaUser;
  removed_assignee?: boolean;
}

export interface GiteaReview {
  id: number;
  user: GiteaUser;
  body: string;
  state: string;
  commit_id: string;
  html_url: string;
  submitted_at: string;
  comments_count: number;
  dismissed?: boolean;
  stale?: boolean;
}

export interface GiteaReviewComment extends GiteaComment {
  path: string;
  diff_hunk: string;
  position: number;
  original_position: number;
  commit_id: string;
  original_commit_id: string;
  pull_request_review_id: number;
  resolver?: GiteaUser | null;
}

export interface GiteaLabel {
  id: number;
  name: string;
  color: string;
}

export interface GiteaMilestone {
  id: number;
  title: string;
  state: "open" | "closed";
}

export interface GiteaAttachment {
  id: number;
  uuid: string;
  name: string;
  size: number;
  browser_download_url: string;
}

export interface GiteaIssue {
  id: number;
  number: number;
  state: "open" | "closed";
  title: string;
  body: string;
  user: GiteaUser;
  html_url: string;
  created_at: string;
  updated_at: string;
  comments: number;
  labels: GiteaLabel[];
  assets?: GiteaAttachment[];
  assignees?: GiteaUser[] | null;
  repository?: { full_name: string };
  pull_request?: { merged: boolean; merged_at?: string } | null;
}

export interface GiteaProject {
  id: number;
  title: string;
  description: string;
  state: string;
  html_url: string;
}

export interface GiteaProjectColumn {
  id: number;
  title: string;
  sorting: number;
}

export interface GiteaCommitStatus {
  id?: number;
  context: string;
  status: string;
  target_url?: string;
  description?: string;
  updated_at?: string;
}

export interface GiteaActionRun {
  id: number;
  run_number: number;
  run_attempt: number;
  path: string;
  display_title: string;
  event: string;
  status: string;
  conclusion: string;
  head_branch: string;
  head_sha: string;
  html_url: string;
  started_at: string;
  completed_at?: string;
}

export interface GiteaActionJob {
  id: number;
  run_id?: number;
  run_attempt?: number;
  name: string;
  status: string;
  conclusion: string;
  head_sha: string;
  html_url: string;
  started_at: string;
  completed_at?: string;
  steps?: { name: string; status: string; conclusion: string }[];
}

export interface GiteaWorkflow {
  id: string;
  name: string;
  path: string;
  state: string;
  html_url: string;
}

export interface GiteaCommit {
  sha: string;
  html_url: string;
  commit: { message: string; author: { name: string; date: string } };
}

interface GiteaBranch {
  name: string;
}

interface GiteaChangedFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface GiteaReviewSubmission {
  event: "APPROVED" | "COMMENT" | "REQUEST_CHANGES";
  body: string;
  commit_id: string;
  comments?: { body: string; path: string; old_position: number; new_position: number }[];
}

interface GiteaIssueUpdate {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  assignees?: string[];
  content_version?: number;
}

export type GiteaIssueSearch = {
  q?: string;
  state?: "open" | "closed" | "all";
  type?: "issues" | "pulls";
  owner?: string;
  labels?: string;
  milestones?: string;
  assigned?: boolean;
  created?: boolean;
  assigned_by?: string;
  created_by?: string;
  review_requested?: boolean;
  since?: string;
};

export interface GiteaAuditEntry {
  operation: string;
  connectionId: string;
  profileId: string;
  owner: string;
  repository: string;
  method: string;
  statusCode: number;
  success: boolean;
  durationMs: number;
}

type Query = Record<string, string | number | boolean | undefined>;
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
type RequestOptions = EtagJsonRequestOptions & { token: string; method: Method };

export class GiteaHttpError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`Gitea request failed (${status}): ${detail}`);
    this.name = "GiteaHttpError";
  }
}

function segment(value: string | number): string {
  const text = String(value);
  if (!text || text === "." || text === ".." || /[/\\]/u.test(text)) throw new Error("Invalid Gitea API path.");
  return encodeURIComponent(text);
}

function indexPath(index: number): string {
  if (!Number.isSafeInteger(index) || index <= 0) throw new Error("Invalid Gitea item number.");
  return String(index);
}

const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const REQUEST_TIMEOUT_MS = 15_000;

export function createGiteaApi(fetchImpl: typeof fetch = globalThis.fetch, audit?: (_entry: GiteaAuditEntry) => void) {
  const headers = (token: string, accept = "application/json") => ({
    Authorization: `token ${token}`,
    Accept: accept,
    "Content-Type": "application/json",
  });
  const client = createEtagJsonClient<RequestOptions>(fetchImpl, {
    buildJsonHeaders: ({ token }) => headers(token),
    redirect: "error",
    errorPrefix: "Gitea",
    // Error bodies and reverse proxy pages can echo request data. Only the HTTP status enters errors or logs.
    extractErrorMessage: () => "",
    createError: ({ status }) => giteaError(status),
    treatNoContentAsNull: true,
  });

  function session(connection: { id?: string; profileId?: string; hostUrl: string }, token: string) {
    const parsedHost = parseGiteaHost(connection.hostUrl);
    if (!parsedHost) throw new Error("Enter a valid Gitea instance URL.");
    const host = parsedHost;
    if (!token || /[\s\u0000-\u001f]/u.test(token)) throw new Error("Enter a valid Gitea access token.");
    const apiBase = host.apiBaseUrl;

    function url(path: string, query?: Query): URL {
      const target = new URL(`${apiBase}/${path}`);
      for (const [name, value] of Object.entries(query ?? {})) {
        if (value !== undefined) target.searchParams.set(name, String(value));
      }
      return target;
    }

    async function audited<T>(
      operation: string,
      method: Method,
      path: string,
      fetchResult: () => Promise<{ status: number; data: T }>,
    ): Promise<T> {
      const start = Date.now();
      let statusCode = 0;
      let success = false;
      try {
        const result = await fetchResult();
        statusCode = result.status;
        success = true;
        return result.data;
      } catch (error) {
        if (error instanceof GiteaHttpError) statusCode = error.status;
        throw error;
      } finally {
        const [root, owner = "", repository = ""] = path.split("/");
        audit?.({
          operation,
          connectionId: connection.id ?? "",
          profileId: connection.profileId ?? "default",
          owner: root === "repos" && repository ? owner : "",
          repository: root === "repos" ? repository : "",
          method,
          statusCode,
          success,
          durationMs: Date.now() - start,
        });
      }
    }

    function response<T>(operation: string, path: string, query?: Query, method: Method = "GET", body?: unknown) {
      return audited(operation, method, path, async () => {
        const result = await client.requestJsonWithMeta(url(path, query).href, {
          token,
          method,
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          cacheScope: connection.id,
        });
        return { status: result.status, data: { data: result.data as T, headers: result.headers } };
      });
    }

    async function json<T>(
      operation: string,
      path: string,
      query?: Query,
      method?: Method,
      body?: unknown,
    ): Promise<T> {
      return (await response<T>(operation, path, query, method, body)).data;
    }

    async function pages<T, R = T[]>(
      operation: string,
      path: string,
      query?: Query,
      itemsOf: (_result: R) => T[] = (result) => result as T[],
    ): Promise<{ items: T[]; partial: boolean }> {
      const items: T[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await response<R>(operation, path, { ...query, page, limit: PAGE_SIZE });
        const batch = itemsOf(result.data);
        if (!Array.isArray(batch)) throw new Error("Gitea returned an invalid list.");
        items.push(...batch);
        const total = result.headers.get("x-total-count");
        const link = result.headers.get("link");
        const hasNext = link
          ? /;\s*rel="next"/iu.test(link)
          : total
            ? items.length < Number(total)
            : batch.length >= PAGE_SIZE;
        if (!batch.length || !hasNext) return { items, partial: Boolean(hasNext) };
      }
      return { items, partial: true };
    }

    async function fetchResponse(target: URL, method: Method, accept: string, body?: unknown) {
      const result = await fetchImpl(target, {
        method,
        headers: headers(token, accept),
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!result.ok) {
        await result.body?.cancel();
        throw giteaError(result.status);
      }
      return result;
    }

    function command(operation: string, path: string, method: Method, body?: unknown) {
      return audited(operation, method, path, async () => {
        const result = await fetchResponse(url(path), method, "application/json", body);
        await result.body?.cancel();
        return { status: result.status, data: null };
      });
    }

    async function readBytes(response: Response, maxBytes: number, overflowMessage: string, tail = false) {
      const reader = response.body?.getReader();
      const chunks: Buffer[] = [];
      let contents = Buffer.alloc(0);
      let totalBytes = 0;
      try {
        while (reader) {
          const chunk = await reader.read();
          if (chunk.done) break;
          totalBytes += chunk.value.byteLength;
          if (!tail && totalBytes > maxBytes) {
            await reader.cancel();
            throw new Error(overflowMessage);
          }
          const bytes = Buffer.from(chunk.value);
          if (!tail) {
            chunks.push(bytes);
          } else if (bytes.length >= maxBytes) {
            contents = bytes.subarray(-maxBytes);
          } else {
            contents = Buffer.concat([
              contents.subarray(Math.max(0, contents.length + bytes.length - maxBytes)),
              bytes,
            ]);
          }
        }
      } finally {
        reader?.releaseLock();
      }
      return { contents: tail ? contents : Buffer.concat(chunks, totalBytes), totalBytes };
    }

    async function readText(operation: string, path: string, maxBytes: number, tail = false) {
      return audited(operation, "GET", path, async () => {
        const result = await fetchResponse(url(path), "GET", "text/plain");
        const { contents, totalBytes } = await readBytes(
          result,
          maxBytes,
          "The Gitea diff is too large to load.",
          tail,
        );
        return {
          status: result.status,
          data: { text: contents.toString("utf8"), truncated: totalBytes > maxBytes, totalBytes },
        };
      });
    }

    async function readAttachment(path: string, attachment: GiteaAttachment): Promise<GiteaAttachmentData> {
      // The authorized issue/comment supplies the UUID. Never fetch browser_download_url, which is server-supplied.
      const download = giteaAttachmentUrl(host, attachment.uuid);
      if (!download) throw new Error("Gitea returned an invalid attachment reference.");
      const sizeError = "Choose a Gitea attachment up to 5 MB.";
      if (attachment.size > GITEA_ATTACHMENT_MAX_BYTES) throw new Error(sizeError);
      return audited("downloadIssueAttachment", "GET", path, async () => {
        const response = await fetchResponse(new URL(download), "GET", "application/octet-stream");
        const { contents, totalBytes } = await readBytes(response, GITEA_ATTACHMENT_MAX_BYTES, sizeError);
        const kind = sniffGitHubAttachmentType(contents);
        const contentType =
          kind === "png" || kind === "jpeg" || kind === "gif" || kind === "webp"
            ? githubAttachmentTypeInfo[kind].mime
            : "application/octet-stream";
        return {
          status: response.status,
          data: {
            fileName: attachment.name,
            contentType,
            size: totalBytes,
            data: contents.toString("base64"),
          },
        };
      });
    }

    function repoApi(fullName: string) {
      const repository = parseGiteaRepository(fullName);
      if (!repository) throw new Error("Enter a Gitea repository as owner/repository.");
      const path = `repos/${segment(repository.owner)}/${segment(repository.repo)}`;
      const pull = (index: number) => `${path}/pulls/${indexPath(index)}`;
      const issue = (index: number) => `${path}/issues/${indexPath(index)}`;
      const run = (id: number) => `${path}/actions/runs/${indexPath(id)}`;
      const project = (id: number) => `${path}/projects/${indexPath(id)}`;
      return {
        get: () => json<GiteaRepository>("getRepository", path),
        branches: () => pages<GiteaBranch>("listBranches", `${path}/branches`),
        pulls: (state: "open" | "closed" = "open") =>
          pages<GiteaPullRequest>("listPullRequests", `${path}/pulls`, { state, sort: "recentupdate" }),
        pull: (index: number) => json<GiteaPullRequest>("getPullRequest", pull(index)),
        files: (index: number) => pages<GiteaChangedFile>("listPullRequestFiles", `${pull(index)}/files`),
        diff: async (index: number) =>
          (await readText("getPullRequestDiff", `${pull(index)}.diff`, 8 * 1024 * 1024)).text,
        commits: (index: number) => pages<GiteaCommit>("listPullRequestCommits", `${pull(index)}/commits`),
        createPull: (input: { title: string; body: string; base: string; head: string }) =>
          json<GiteaPullRequest>("createPullRequest", `${path}/pulls`, undefined, "POST", input),
        editPull: (
          index: number,
          input: { title?: string; body?: string; state?: "open" | "closed"; content_version?: number },
        ) => json<GiteaPullRequest>("editPullRequest", pull(index), undefined, "PATCH", input),
        merge: (index: number, method: "merge" | "squash" | "rebase", headSha: string) =>
          command("mergePullRequest", `${pull(index)}/merge`, "POST", {
            do: method,
            head_commit_id: headSha,
          }),
        updateBranch: (index: number) => command("updatePullRequestBranch", `${pull(index)}/update`, "POST"),
        requestReview: (index: number, login: string, remove = false) =>
          json<GiteaReview[]>(
            "requestReview",
            `${pull(index)}/requested_reviewers`,
            undefined,
            remove ? "DELETE" : "POST",
            { reviewers: [login] },
          ),
        reviews: (index: number) => pages<GiteaReview>("listReviews", `${pull(index)}/reviews`),
        reviewComments: (index: number, reviewId: number) =>
          json<GiteaReviewComment[]>("listReviewComments", `${pull(index)}/reviews/${indexPath(reviewId)}/comments`),
        review: (index: number, input: GiteaReviewSubmission) =>
          json<GiteaReview>("submitReview", `${pull(index)}/reviews`, undefined, "POST", input),
        resolveComment: (id: number, resolved: boolean) =>
          json<null>(
            "resolveReviewComment",
            `${path}/pulls/comments/${indexPath(id)}/${resolved ? "resolve" : "unresolve"}`,
            undefined,
            "POST",
          ),
        issues: (query?: GiteaIssueSearch) => pages<GiteaIssue>("listIssues", `${path}/issues`, query),
        issue: (index: number) => json<GiteaIssue>("getIssue", issue(index)),
        createIssue: (
          input: Omit<GiteaIssueUpdate, "state" | "content_version"> & { title: string; labels?: number[] },
        ) => json<GiteaIssue>("createIssue", `${path}/issues`, undefined, "POST", input),
        editIssue: (index: number, input: GiteaIssueUpdate) =>
          json<GiteaIssue>("editIssue", issue(index), undefined, "PATCH", input),
        issueComment: (id: number) => json<GiteaComment>("getIssueComment", `${path}/issues/comments/${indexPath(id)}`),
        commentAttachment: (commentId: number, attachmentId: number) =>
          json<GiteaAttachment>(
            "getCommentAttachment",
            `${path}/issues/comments/${indexPath(commentId)}/assets/${indexPath(attachmentId)}`,
          ),
        attachment: (number: number, asset: GiteaAttachment) =>
          readAttachment(`${issue(number)}/assets/${indexPath(asset.id)}`, asset),
        comments: (index: number) => pages<GiteaComment>("listComments", `${issue(index)}/comments`),
        addAttachment: (index: number, name: string, file: Blob) =>
          audited("addIssueAttachment", "POST", `${issue(index)}/assets`, async () => {
            const body = new FormData();
            body.append("attachment", file, name);
            const response = await fetchImpl(url(`${issue(index)}/assets`, { name }), {
              method: "POST",
              body,
              headers: { Authorization: `token ${token}` },
              redirect: "error",
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!response.ok) {
              await response.body?.cancel();
              throw giteaError(response.status);
            }
            return { status: response.status, data: (await response.json()) as GiteaAttachment };
          }),
        comment: (index: number, body: string) =>
          json<GiteaComment>("createComment", `${issue(index)}/comments`, undefined, "POST", { body }),
        timeline: (index: number, since?: string) =>
          pages<GiteaTimelineComment>("getIssueTimeline", `${issue(index)}/timeline`, { since }),
        react: (id: number, content: string, remove = false) =>
          json<unknown>(
            "reactToComment",
            `${path}/issues/comments/${indexPath(id)}/reactions`,
            undefined,
            remove ? "DELETE" : "POST",
            { content },
          ),
        followed: async (index: number) => {
          try {
            const watch = await json<{ subscribed?: boolean }>(
              "getIssueSubscription",
              `${issue(index)}/subscriptions/check`,
            );
            return watch.subscribed === true;
          } catch (error) {
            if (error instanceof GiteaHttpError && error.status === 404) return false;
            throw error;
          }
        },
        follow: (index: number, login: string, follow: boolean) =>
          command("followIssue", `${issue(index)}/subscriptions/${segment(login)}`, follow ? "PUT" : "DELETE"),
        labels: () => pages<GiteaLabel>("listLabels", `${path}/labels`),
        milestones: () => pages<GiteaMilestone>("listMilestones", `${path}/milestones`, { state: "all" }),
        addLabels: (index: number, labels: number[]) =>
          json<GiteaLabel[]>("addIssueLabels", `${issue(index)}/labels`, undefined, "POST", { labels }),
        addAssignees: (index: number, assignees: string[]) =>
          json<GiteaIssue>("addIssueAssignees", `${issue(index)}/assignees`, undefined, "POST", { assignees }),
        setLabels: (index: number, labels: number[]) =>
          json<GiteaLabel[]>("setIssueLabels", `${issue(index)}/labels`, undefined, "PUT", { labels }),
        projects: () => pages<GiteaProject>("listProjects", `${path}/projects`, { state: "open" }),
        project: (id: number) => json<GiteaProject>("getProject", project(id)),
        projectColumns: (id: number) => pages<GiteaProjectColumn>("listProjectColumns", `${project(id)}/columns`),
        projectIssues: (id: number, columnId: number) =>
          pages<GiteaIssue>("listProjectIssues", `${project(id)}/columns/${indexPath(columnId)}/issues`),
        moveProjectIssue: (id: number, issueId: number, columnId: number) =>
          command("moveProjectIssue", `${project(id)}/issues/${indexPath(issueId)}/move`, "POST", {
            column_id: columnId,
          }),
        statuses: (sha: string) => pages<GiteaCommitStatus>("listStatuses", `${path}/statuses/${segment(sha)}`),
        workflows: async () =>
          (await json<{ workflows: GiteaWorkflow[] }>("listWorkflows", `${path}/actions/workflows`)).workflows,
        runs: (query?: { head_sha?: string; workflow?: string; branch?: string; event?: string; status?: string }) => {
          const workflow = query?.workflow;
          const { workflow: _workflow, ...filters } = query ?? {};
          const runsPath = workflow ? `${path}/actions/workflows/${segment(workflow)}/runs` : `${path}/actions/runs`;
          return pages<GiteaActionRun, { workflow_runs: GiteaActionRun[] }>(
            "listRuns",
            runsPath,
            filters,
            (data) => data.workflow_runs,
          );
        },
        run: (id: number, attempt?: number) =>
          json<GiteaActionRun>("getRun", attempt ? `${run(id)}/attempts/${indexPath(attempt)}` : run(id)),
        cancelRun: (id: number) => json<GiteaActionRun>("cancelRun", `${run(id)}/cancel`, undefined, "POST"),
        jobs: (id: number, attempt?: number) =>
          pages<GiteaActionJob, { jobs: GiteaActionJob[] }>(
            "listJobs",
            attempt ? `${run(id)}/attempts/${indexPath(attempt)}/jobs` : `${run(id)}/jobs`,
            undefined,
            (data) => data.jobs,
          ),
        jobLog: (jobId: number) =>
          readText("getJobLog", `${path}/actions/jobs/${indexPath(jobId)}/logs`, 128 * 1024, true),
        rerun: (id: number, options?: { failedOnly?: boolean; jobId?: number }) => {
          const target = options?.jobId
            ? `jobs/${indexPath(options.jobId)}/rerun`
            : options?.failedOnly
              ? "rerun-failed-jobs"
              : "rerun";
          return json<GiteaActionRun>("rerunWorkflow", `${run(id)}/${target}`, undefined, "POST");
        },
        dispatch: (workflow: string, ref: string, inputs: Record<string, string>) =>
          json<null>(
            "dispatchWorkflow",
            `${path}/actions/workflows/${segment(workflow)}/dispatches`,
            undefined,
            "POST",
            { ref, inputs },
          ),
      };
    }

    return {
      host,
      user: () => json<GiteaUser>("getAuthenticatedUser", "user"),
      version: () => json<{ version: string }>("getVersion", "version"),
      repositories: () => pages<GiteaRepository>("listRepositories", "user/repos"),
      searchIssues: (query: GiteaIssueSearch) => pages<GiteaIssue>("searchIssues", "repos/issues/search", query),
      repo: repoApi,
    };
  }
  return { session, invalidateConnection: client.clearCacheScope };
}

function giteaError(status: number) {
  return new GiteaHttpError(status, GITEA_STATUS_DETAILS.get(status) ?? "The instance could not complete the request.");
}

const GITEA_STATUS_DETAILS = new Map([
  [401, "Check the access token."],
  [403, "The token or account does not have permission for this action."],
  [404, "The resource is unavailable or the token cannot access it."],
  [405, "The action is unavailable for this resource."],
  [409, "The resource changed or the operation conflicts with its current state."],
  [422, "The instance rejected the provided values."],
  [423, "The resource is locked."],
  [429, "The instance is rate limiting requests."],
]);
