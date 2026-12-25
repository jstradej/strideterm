import { createHash } from "node:crypto";
import { GitHubHttpError } from "./github-http-error.js";
import { readGitHubThreadReplies } from "./github-review-threads.js";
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
import type { SavedGitHubProject, GitHubProjectFieldChange } from "../shared/github-project.js";
import { createGitHubIssue, searchGitHubIssues, setGitHubIssueStatus, updateGitHubIssue } from "./github-issues.js";
import { createGitHubIssueAttachmentReader } from "./github-issue-attachment-fetch.js";
import type { GitHubIssueAttachmentResult } from "../shared/github-issue-attachments.js";
import type {
  GitHubIssueActivityComment,
  GitHubIssueActivityEvent,
  GitHubIssueActivityIssue,
  GitHubIssueActivityMarkers,
} from "./automations/github-issue-activity.js";
import type { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import type { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { type Connection, type RequestJsonOptions } from "./github-api-support.js";

export interface GitHubApiIssuesCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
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
  buildGraphqlUrl(connection: Connection): string;
  fetchImpl: typeof globalThis.fetch;
  graphQLReader: ReturnType<typeof createGitHubApiPullRequests>["graphQLReader"];
  resolvedProjects: ReturnType<typeof createGitHubApiPullRequests>["resolvedProjects"];
  getIssueViewerPermissions: ReturnType<typeof createGitHubApiReviewThreads>["getIssueViewerPermissions"];
}

export function createGitHubApiIssues(ctx: GitHubApiIssuesCtx) {
  const {
    requestJson,
    sessionOptions,
    paginate,
    buildApiBase,
    buildGraphqlUrl,
    graphQLReader,
    resolvedProjects,
    getIssueViewerPermissions,
    fetchImpl,
  } = ctx;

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

  return {
    getProjectBoard,
    verifyProjectDraftCard,
    setProjectCardField,
    getReviewThreadReplies,
    searchIssues,
    readIssueActivityMarkers,
    listRepositoryIssueEvents,
    listRepositoryIssueComments,
    listRepositoryIssuesSince,
    getRepositoryIssueMetadata,
    updateIssue,
    setIssueStatus,
    fetchIssueAttachment,
    createIssue,
    listIssueFilterOptions,
  };
}
