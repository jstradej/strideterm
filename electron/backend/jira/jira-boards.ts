/* eslint-disable @typescript-eslint/no-explicit-any -- Jira Cloud/DC payload shapes are versioned and normalized at this boundary. */
import { JiraRequestError } from "./jira-request-error.js";
import {
  jqlStringLiteral,
  normalizeJiraProjectKeys,
  applyJiraProjectScope,
  jiraDoneWithinJql,
} from "./jira-manager-support.js";
import type {
  JiraCacheMetadata,
  JiraReadOptions,
  JiraConnection,
  JiraIssue,
  JiraBoard,
  JiraBoardQuickFilter,
} from "./jira-manager-support.js";
import type { JiraManager } from "./jira-manager.js";

export async function boards(
  this: JiraManager,
  connection: JiraConnection,
  projectKeys?: string[],
  options: { maxDurationMs?: number } = {},
): Promise<JiraBoard[]> {
  if (options.maxDurationMs !== undefined && (!Number.isFinite(options.maxDurationMs) || options.maxDurationMs <= 0))
    throw new Error("Invalid Jira board catalog read budget.");
  const totalDurationMs = Math.min(20_000, Math.max(1, options.maxDurationMs ?? 20_000));
  const deadlineAt = Date.now() + totalDurationMs;
  const remainingBudget = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new JiraRequestError("network", "Jira board catalog exceeded its time limit.");
    return remaining;
  };
  const effectiveProjectKeys = normalizeJiraProjectKeys(
    projectKeys === undefined ? connection.projectKeys : projectKeys,
    projectKeys === undefined ? 100 : 50,
  );
  if (effectiveProjectKeys.length > 1) {
    if (effectiveProjectKeys.length > 8)
      throw new Error("Choose up to 8 projects to find boards, or search within one project.");
    const projectBoards = await Promise.all(
      effectiveProjectKeys.map(async (projectKey) => {
        const boards: JiraBoard[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 5; page++) {
          const result = await this.searchBoards(connection, {
            cursor,
            limit: 100,
            projectKeys: [projectKey],
            maxDurationMs: remainingBudget(),
          });
          boards.push(...result.boards);
          if (!result.hasMore || !result.nextCursor) break;
          cursor = result.nextCursor;
        }
        return boards;
      }),
    );
    const unique = new Map<number, JiraBoard>();
    for (const boards of projectBoards) for (const board of boards) unique.set(board.id, board);
    return [...unique.values()].sort((left, right) => left.id - right.id).slice(0, 500);
  }

  const all: JiraBoard[] = [];
  for (let startAt = 0; startAt < 500; startAt += 50) {
    let page: Awaited<ReturnType<JiraManager["searchBoards"]>>;
    try {
      page = await this.searchBoards(connection, {
        cursor: String(startAt),
        limit: 50,
        projectKeys: effectiveProjectKeys,
        maxDurationMs: remainingBudget(),
      });
    } catch (error) {
      if (error instanceof JiraRequestError && error.code === "permission-denied")
        throw new JiraRequestError(
          "permission-denied",
          "Jira denied access to board data.",
          error.retryAfterMs,
          error.statusCode,
        );
      throw error;
    }
    all.push(...page.boards);
    if (!page.hasMore) break;
  }
  return all;
}

export async function boardMetadata(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
): Promise<JiraBoard> {
  if (!Number.isSafeInteger(boardId) || boardId < 1) throw new Error("Invalid Jira board id.");
  const result = await this.cachedRead(
    connection,
    `board-metadata:v1:${boardId}`,
    {},
    async () => {
      const response = await this.fetchAuthenticated(
        connection,
        new URL(`board/${boardId}`, this.agileRoot(connection)),
        4_000,
      );
      const value = (await this.readJson(response)) as Record<string, any>;
      const id = Number(value.id);
      const name = String(value.name || "").slice(0, 500);
      if (id !== boardId || !name) throw new JiraRequestError("unknown", "Jira returned invalid board metadata.");
      return {
        board: {
          id,
          name,
          type: value.type === "scrum" ? ("scrum" as const) : ("kanban" as const),
          ...(value.location && typeof value.location === "object"
            ? {
                location: {
                  ...((value.location as Record<string, unknown>).projectKey !== undefined
                    ? { projectKey: String((value.location as Record<string, unknown>).projectKey) }
                    : {}),
                  ...((value.location as Record<string, unknown>).projectName !== undefined
                    ? { projectName: String((value.location as Record<string, unknown>).projectName) }
                    : {}),
                },
              }
            : {}),
        },
      };
    },
    5 * 60_000,
  );
  if (!result) throw new JiraRequestError("network", "Jira board metadata did not return a result.");
  return result.board;
}

export async function searchBoards(
  this: JiraManager,
  connection: JiraConnection,
  input: { query?: string; cursor?: string; limit?: number; projectKeys?: string[]; maxDurationMs?: number } = {},
): Promise<{ boards: JiraBoard[]; hasMore: boolean; nextCursor?: string; truncated: boolean }> {
  const query = String(input.query || "").trim();
  const limit = input.limit ?? 50;
  const startAt = input.cursor === undefined ? 0 : Number(input.cursor);
  if (query.length > 255) throw new Error("Jira board search is too long.");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid Jira board page size.");
  if (!Number.isSafeInteger(startAt) || startAt < 0 || startAt > 99_999_999)
    throw new Error("Invalid Jira board cursor.");
  if (input.maxDurationMs !== undefined && (!Number.isFinite(input.maxDurationMs) || input.maxDurationMs <= 0))
    throw new Error("Invalid Jira board read budget.");
  const deadlineAt = Date.now() + Math.min(25_000, Math.max(1, input.maxDurationMs ?? 25_000));

  const projectKeys = normalizeJiraProjectKeys(
    input.projectKeys === undefined ? connection.projectKeys : input.projectKeys,
    input.projectKeys === undefined ? 100 : 50,
  );
  if (projectKeys.length > 8) throw new Error("Choose up to 8 projects to find boards, or search within one project.");
  if (projectKeys.length > 1 && startAt > 0)
    throw new Error("Narrow board discovery to one project before loading another page.");
  const cacheKey = `board-search:v1:${JSON.stringify([query, startAt, limit, projectKeys])}`;
  const result = await this.cachedRead(
    connection,
    cacheKey,
    {},
    async () => {
      const fetchPage = async (pageStartAt: number, pageLimit: number, projectKey?: string) => {
        const url = new URL("board", this.agileRoot(connection));
        url.searchParams.set("startAt", String(pageStartAt));
        url.searchParams.set("maxResults", String(pageLimit));
        if (query) url.searchParams.set("name", query);
        if (projectKey) url.searchParams.set("projectKeyOrId", projectKey);
        const response = await this.fetchAuthenticated(connection, url, Math.max(1, deadlineAt - Date.now()));
        const body = (await this.readJson(response)) as {
          values?: Array<Record<string, any>>;
          isLast?: boolean;
          total?: number;
        };
        const values = Array.isArray(body.values) ? body.values.slice(0, pageLimit) : [];
        const boards = values.flatMap((item) => {
          const id = Number(item.id);
          if (!Number.isSafeInteger(id) || id < 1) return [];
          return [
            {
              id,
              name: String(item.name || "Board"),
              type: item.type === "scrum" ? ("scrum" as const) : ("kanban" as const),
              ...(item.location
                ? { location: { projectKey: item.location.projectKey, projectName: item.location.projectName } }
                : {}),
            },
          ];
        });
        const total = Number(body.total);
        const hasMore =
          values.length > 0 &&
          body.isLast !== true &&
          (Number.isFinite(total) && total >= 0 ? pageStartAt + values.length < total : values.length >= pageLimit);
        return { boards, hasMore };
      };

      if (projectKeys.length > 1) {
        const pages = await Promise.all(projectKeys.map((projectKey) => fetchPage(0, limit, projectKey)));
        const uniqueBoards = new Map<number, JiraBoard>();
        for (const page of pages) for (const board of page.boards) uniqueBoards.set(board.id, board);
        const allBoards = [...uniqueBoards.values()].sort((a, b) => a.id - b.id);
        const boards = allBoards.slice(0, limit);
        const truncated = allBoards.length > limit || pages.some((page) => page.hasMore);
        return { boards, hasMore: false, truncated };
      }

      const page = await fetchPage(startAt, limit, projectKeys[0]);
      const nextCursor = page.hasMore ? String(startAt + page.boards.length) : undefined;
      return { ...page, ...(nextCursor ? { nextCursor } : {}), truncated: page.hasMore };
    },
    5 * 60_000,
  );
  if (!result) throw new JiraRequestError("network", "Jira board search did not return a page.");
  const { cache: _cache, ...page } = result;
  return page;
}

export async function boardQuickFilters(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
  input: {
    cursor?: string;
    limit?: number;
    cacheOnly?: boolean;
    forceRefresh?: boolean;
    maxDurationMs?: number;
  } = {},
): Promise<{
  filters: JiraBoardQuickFilter[];
  hasMore: boolean;
  nextCursor?: string;
  truncated: boolean;
  capability: "available" | "unknown" | "unsupported" | "permission-denied";
  cache?: JiraCacheMetadata;
} | null> {
  const { cacheOnly, forceRefresh, ...request } = input;
  const key = `board-quick-filters:${JSON.stringify({ boardId, cursor: request.cursor || "", limit: request.limit || 50, schema: 1 })}`;
  return this.cachedRead(
    connection,
    key,
    { cacheOnly, forceRefresh },
    () => this.fetchBoardQuickFilters(connection, boardId, request),
    5 * 60_000,
  );
}

export async function fetchBoardQuickFilters(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
  input: { cursor?: string; limit?: number; maxDurationMs?: number } = {},
): Promise<{
  filters: JiraBoardQuickFilter[];
  hasMore: boolean;
  nextCursor?: string;
  truncated: boolean;
  capability: "available" | "unknown" | "unsupported" | "permission-denied";
}> {
  if (!Number.isSafeInteger(boardId) || boardId < 1) throw new Error("Invalid Jira board id.");
  const startAt = input.cursor === undefined ? 0 : Number(input.cursor);
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(startAt) || startAt < 0 || startAt > 10_000)
    throw new Error("Invalid quick-filter cursor.");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid quick-filter page size.");
  const url = new URL(`board/${boardId}/quickfilter`, this.agileRoot(connection));
  url.searchParams.set("startAt", String(startAt));
  url.searchParams.set("maxResults", String(limit));
  try {
    const response = await this.fetchAuthenticated(connection, url, input.maxDurationMs);
    const body = (await this.readJson(response)) as {
      values?: Array<Record<string, any>>;
      total?: number;
      isLast?: boolean;
    };
    const rows = Array.isArray(body.values) ? body.values.slice(0, limit) : [];
    const filters = rows.flatMap((row, rowIndex) => {
      const id = Number(row.id);
      if (!Number.isSafeInteger(id) || id < 1 || typeof row.jql !== "string" || row.jql.length > 2000) return [];
      return [
        {
          id,
          name: String(row.name || id).slice(0, 256),
          ...(typeof row.description === "string" && row.description
            ? { description: row.description.slice(0, 1000) }
            : {}),
          jql: row.jql,
          position: Number.isFinite(Number(row.position)) ? Number(row.position) : startAt + rowIndex,
        },
      ];
    });
    const hasMore =
      body.isLast !== true &&
      (Number.isFinite(Number(body.total)) ? startAt + rows.length < Number(body.total) : rows.length >= limit);
    return {
      filters,
      hasMore,
      ...(hasMore ? { nextCursor: String(startAt + rows.length) } : {}),
      truncated: hasMore,
      capability: "available",
    };
  } catch (error) {
    if (error instanceof JiraRequestError && ["permission-denied", "not-found", "unsupported"].includes(error.code))
      return {
        filters: [],
        hasMore: false,
        truncated: false,
        capability: error.code === "permission-denied" ? "permission-denied" : "unsupported",
      };
    throw error;
  }
}

export async function boardView(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
  mode: "issues" | "backlog" | "sprints" = "issues",
  cursor?: string,
  sprintId?: number,
  options: JiraReadOptions & {
    quickFilterIds?: number[];
    assignee?: { kind: "user"; id: string } | { kind: "unassigned" };
    doneWithinDays?: number;
    projectKeys?: string[];
  } = {},
): Promise<{
  boardId: number;
  mode: string;
  issues: JiraIssue[];
  filter?: { id: number | string; name: string; jql?: string };
  owner?: { displayName: string; accountId?: string };
  columns?: Array<{ name: string; statuses: Array<{ id: string; name: string }> }>;
  sprints?: Array<{ id: string; name: string; state: string; startDate?: string; endDate?: string }>;
  capability?: string;
  hasMore: boolean;
  nextCursor?: string;
  truncated: boolean;
  sprintsHasMore?: boolean;
  sprintsNextCursor?: string;
  selectedSprintId?: number;
  cache?: JiraCacheMetadata;
  capabilities: {
    configuration: "available" | "unknown" | "unsupported" | "permission-denied";
    quickFilters: "available" | "unknown" | "unsupported" | "permission-denied";
    issues: "available" | "unknown" | "unsupported" | "permission-denied";
    backlog: "available" | "unknown" | "unsupported" | "permission-denied";
    sprints: "available" | "unknown" | "unsupported" | "permission-denied";
  };
} | null> {
  const { cacheOnly, forceRefresh, refreshInBackground, projectKeys: requestedProjectKeys, ...filters } = options;
  const projectKeys = normalizeJiraProjectKeys(
    requestedProjectKeys === undefined ? connection.projectKeys : requestedProjectKeys,
    requestedProjectKeys === undefined ? 100 : 50,
  );
  // One budget for resolving the quick filters AND fetching the board: a remote caller is cancelled at 30 s.
  const deadlineAt = Date.now() + 25_000;
  const selectedFilters = await this.resolveQuickFilterJql(
    connection,
    boardId,
    filters.quickFilterIds || [],
    Boolean(cacheOnly),
    deadlineAt,
  );
  if (!selectedFilters) return null;
  const validatedJql = [...selectedFilters.jql];
  if (filters.assignee?.kind === "unassigned") validatedJql.push("assignee IS EMPTY");
  else if (filters.assignee?.kind === "user") {
    const assigneeId = filters.assignee.id.trim();
    if (!assigneeId || assigneeId.length > 255 || /[\r\n\0]/.test(assigneeId))
      throw new Error("Invalid Jira assignee id.");
    validatedJql.push(`assignee = ${jqlStringLiteral(assigneeId)}`);
  }
  const doneWithinJql = jiraDoneWithinJql(mode, filters.doneWithinDays);
  if (doneWithinJql) validatedJql.push(doneWithinJql);
  if (validatedJql.join(" AND ").length > 2000)
    throw new Error("The selected Jira quick filters and assignee make the JQL too long.");
  const key = `board:${JSON.stringify({ boardId, mode, cursor: cursor || "", sprintId: sprintId || 0, quickFilterIds: [...(filters.quickFilterIds || [])].sort((a, b) => a - b), quickFilterJql: selectedFilters.jql, assignee: filters.assignee || null, doneWithinDays: doneWithinJql ? filters.doneWithinDays : null, projectKeys, fields: "summary,status,issuetype,project,updated,assignee,priority,created,reporter,labels,components,fixVersions", schema: 3 })}`;
  return this.cachedRead(
    connection,
    key,
    { cacheOnly, forceRefresh, refreshInBackground },
    () =>
      this.fetchBoardView(connection, boardId, mode, cursor, sprintId, {
        ...filters,
        quickFilterJql: selectedFilters.jql,
        projectKeys,
        quickFiltersCapability: selectedFilters.capability,
        deadlineAt,
      }),
    30_000,
  );
}

export async function resolveQuickFilterJql(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
  selectedIds: number[],
  cacheOnly = false,
  sharedDeadlineAt = Number.POSITIVE_INFINITY,
): Promise<{ jql: string[]; capability: "available" | "unknown" | "unsupported" | "permission-denied" } | undefined> {
  if (!selectedIds.length) return { jql: [], capability: "unknown" };
  const ids = [...new Set(selectedIds)];
  if (ids.length > 50 || ids.some((id) => !Number.isSafeInteger(id) || id < 1))
    throw new Error("Invalid Jira quick-filter selection.");
  const byId = new Map<number, JiraBoardQuickFilter>();
  const deadlineAt = Math.min(sharedDeadlineAt, Date.now() + 10_000);
  let capability: "available" | "unknown" | "unsupported" | "permission-denied" = "unknown";
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await this.boardQuickFilters(connection, boardId, {
      limit: 100,
      cursor,
      maxDurationMs: Math.max(1, deadlineAt - Date.now()),
      ...(cacheOnly ? { cacheOnly: true } : {}),
    });
    if (!result) {
      if (cacheOnly) return undefined;
      throw new JiraRequestError("unknown", "Jira quick filters were not available in the local cache.");
    }
    capability = result.capability;
    for (const filter of result.filters) byId.set(filter.id, filter);
    if (result.capability !== "available" || !result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
    if (ids.every((id) => byId.has(id))) break;
  }
  const jql = ids.map((id) => {
    const filter = byId.get(id);
    if (!filter) throw new JiraRequestError("not-found", "A selected Jira quick filter is unavailable.");
    return `(${filter.jql})`;
  });
  return { jql, capability };
}

export async function fetchBoardView(
  this: JiraManager,
  connection: JiraConnection,
  boardId: number,
  mode: "issues" | "backlog" | "sprints" = "issues",
  cursor?: string,
  sprintId?: number,
  options: {
    quickFilterIds?: number[];
    assignee?: { kind: "user"; id: string } | { kind: "unassigned" };
    doneWithinDays?: number;
    quickFilterJql?: string[];
    projectKeys?: string[];
    quickFiltersCapability?: "available" | "unknown" | "unsupported" | "permission-denied";
    /** The caller's overall deadline; the request never outlives it. */
    deadlineAt?: number;
  } = {},
): Promise<{
  boardId: number;
  mode: string;
  issues: JiraIssue[];
  filter?: { id: number | string; name: string; jql?: string };
  owner?: { displayName: string; accountId?: string };
  columns?: Array<{ name: string; statuses: Array<{ id: string; name: string }> }>;
  sprints?: Array<{ id: string; name: string; state: string; startDate?: string; endDate?: string }>;
  capability?: string;
  hasMore: boolean;
  nextCursor?: string;
  truncated: boolean;
  sprintsHasMore?: boolean;
  sprintsNextCursor?: string;
  selectedSprintId?: number;
  capabilities: {
    configuration: "available" | "unknown" | "unsupported" | "permission-denied";
    quickFilters: "available" | "unknown" | "unsupported" | "permission-denied";
    issues: "available" | "unknown" | "unsupported" | "permission-denied";
    backlog: "available" | "unknown" | "unsupported" | "permission-denied";
    sprints: "available" | "unknown" | "unsupported" | "permission-denied";
  };
}> {
  const deadlineAt = Math.min(options.deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + 25_000);
  if (!Number.isSafeInteger(boardId) || boardId < 1) throw new Error("Invalid Jira board id.");
  const startAt = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(startAt) || startAt < 0 || startAt > 10_000) throw new Error("Invalid Jira board cursor.");
  const base = this.agileRoot(connection);
  if (mode !== "sprints" && sprintId !== undefined) throw new Error("A sprint can only be selected in sprint mode.");
  if (sprintId !== undefined && (!Number.isSafeInteger(sprintId) || sprintId < 1))
    throw new Error("Invalid Jira sprint id.");
  const requestPage = async (path: string, pageStartAt = startAt, params?: Record<string, string>) => {
    const url = new URL(path, base);
    url.searchParams.set("maxResults", "100");
    url.searchParams.set("startAt", String(pageStartAt));
    for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, value);
    return this.fetchAuthenticated(connection, url, this.remainingBudget(deadlineAt));
  };
  const filterJql: string[] = [...(options.quickFilterJql || [])];
  const quickFiltersCapability = options.quickFiltersCapability || "unknown";
  if (options.assignee?.kind === "unassigned") filterJql.push("assignee IS EMPTY");
  else if (options.assignee?.kind === "user") {
    const assigneeId = options.assignee.id.trim();
    if (!assigneeId || assigneeId.length > 255 || /[\r\n\0]/.test(assigneeId))
      throw new Error("Invalid Jira assignee id.");
    filterJql.push(`assignee = ${jqlStringLiteral(assigneeId)}`);
  }
  const doneWithinJql = jiraDoneWithinJql(mode, options.doneWithinDays);
  if (doneWithinJql) filterJql.push(doneWithinJql);
  const extraJql = applyJiraProjectScope(
    filterJql.join(" AND "),
    options.projectKeys === undefined ? connection.projectKeys : options.projectKeys,
  );
  const capabilityFromError = (error: unknown): "unsupported" | "permission-denied" | undefined => {
    if (!(error instanceof JiraRequestError)) return undefined;
    if (error.code === "not-found" || error.code === "unsupported") return "unsupported";
    if (error.code === "permission-denied") return "permission-denied";
    return undefined;
  };
  let config: Record<string, any> = {};
  let configurationCapability: "available" | "unknown" | "unsupported" | "permission-denied" = "available";
  try {
    const boardRes = await this.fetchAuthenticated(
      connection,
      new URL(`board/${boardId}/configuration`, base),
      this.remainingBudget(deadlineAt),
    );
    config = (await this.readJson(boardRes)) as Record<string, any>;
  } catch (error) {
    const capability = capabilityFromError(error);
    if (!capability) throw error;
    configurationCapability = capability;
  }
  const columnStatuses: Array<Record<string, any>> = Array.isArray(config.columnConfig?.columns)
    ? config.columnConfig.columns.flatMap((col: any) => col.statuses || [])
    : [];
  const statusNamesPending = columnStatuses.some((status) => !status?.name)
    ? this.statusNames(connection, deadlineAt)
    : Promise.resolve(new Map<string, string>());
  let issueBody: { issues?: Array<Record<string, any>>; total?: number; isLast?: boolean } = {
    issues: [],
    total: 0,
    isLast: true,
  };
  let issueCapability: "available" | "unknown" | "unsupported" | "permission-denied" =
    mode === "issues" ? "available" : "unknown";
  if (mode !== "sprints") {
    try {
      const issueRes = await requestPage(`board/${boardId}/${mode === "backlog" ? "backlog" : "issue"}`, startAt, {
        fields:
          "summary,status,issuetype,project,updated,assignee,priority,created,reporter,labels,components,fixVersions",
        ...(extraJql ? { jql: extraJql } : {}),
      });
      issueBody = (await this.readJson(issueRes)) as {
        issues?: Array<Record<string, any>>;
        total?: number;
        isLast?: boolean;
      };
      issueCapability = "available";
    } catch (error) {
      const capability = capabilityFromError(error);
      if (!capability) throw error;
      issueCapability = capability;
    }
  } else if (sprintId !== undefined) {
    try {
      // Use the board-scoped endpoint so Jira applies the board's own issue membership/filter.
      const issueRes = await requestPage(`board/${boardId}/sprint/${sprintId}/issue`, startAt, {
        fields:
          "summary,status,issuetype,project,updated,assignee,priority,created,reporter,labels,components,fixVersions",
        ...(extraJql ? { jql: extraJql } : {}),
      });
      issueBody = (await this.readJson(issueRes)) as {
        issues?: Array<Record<string, any>>;
        total?: number;
        isLast?: boolean;
      };
      issueCapability = "available";
    } catch (error) {
      const capability = capabilityFromError(error);
      if (!capability) throw error;
      issueCapability = capability;
    }
  }
  const pageIssues = issueBody.issues || [];
  const statusNames = await statusNamesPending;
  const hasMore =
    issueBody.isLast === true
      ? false
      : typeof issueBody.total === "number"
        ? startAt + pageIssues.length < issueBody.total
        : pageIssues.length >= 100;
  const result: {
    boardId: number;
    mode: string;
    issues: JiraIssue[];
    filter?: { id: number | string; name: string; jql?: string };
    owner?: { displayName: string; accountId?: string };
    columns?: Array<{ name: string; statuses: Array<{ id: string; name: string }> }>;
    sprints?: Array<{ id: string; name: string; state: string; startDate?: string; endDate?: string }>;
    capability?: string;
    hasMore: boolean;
    nextCursor?: string;
    truncated: boolean;
    sprintsHasMore?: boolean;
    sprintsNextCursor?: string;
    selectedSprintId?: number;
    capabilities: {
      configuration: "available" | "unknown" | "unsupported" | "permission-denied";
      quickFilters: "available" | "unknown" | "unsupported" | "permission-denied";
      issues: "available" | "unknown" | "unsupported" | "permission-denied";
      backlog: "available" | "unknown" | "unsupported" | "permission-denied";
      sprints: "available" | "unknown" | "unsupported" | "permission-denied";
    };
  } = {
    boardId,
    mode,
    issues: pageIssues.slice(0, 100).map((issue) => this.normalizeIssue(connection, issue)),
    hasMore: mode === "sprints" && sprintId === undefined ? false : hasMore,
    ...(hasMore ? { nextCursor: String(startAt + pageIssues.length) } : {}),
    truncated: hasMore,
    capabilities: {
      configuration: configurationCapability,
      quickFilters: quickFiltersCapability,
      issues: mode === "issues" || (mode === "sprints" && sprintId !== undefined) ? issueCapability : "unknown",
      backlog: mode === "backlog" ? issueCapability : "unknown",
      sprints: mode === "sprints" ? "available" : "unknown",
    },
    ...(Array.isArray(config.columnConfig?.columns)
      ? {
          columns: config.columnConfig.columns.map((col: any) => ({
            name: String(col.name || ""),
            statuses: (col.statuses || []).map((status: any) => ({
              id: String(status.id),
              name: String(status.name || statusNames.get(String(status.id)) || ""),
            })),
          })),
        }
      : {}),
    ...(config.filter && config.filter.id != null
      ? {
          filter: {
            id: typeof config.filter.id === "number" ? config.filter.id : String(config.filter.id),
            name: String(config.filter.name || "Jira filter").slice(0, 256),
            ...(typeof config.filter.jql === "string" ? { jql: config.filter.jql.slice(0, 2000) } : {}),
          },
        }
      : {}),
    ...(config.owner && typeof config.owner.displayName === "string"
      ? {
          owner: {
            displayName: config.owner.displayName.slice(0, 256),
            ...(typeof config.owner.accountId === "string" ? { accountId: config.owner.accountId.slice(0, 255) } : {}),
          },
        }
      : {}),
  };
  if (mode === "sprints") {
    try {
      const toSprint = (item: any) => ({
        id: String(item.id || ""),
        name: String(item.name || ""),
        state: String(item.state || "unknown"),
        ...(typeof item.startDate === "string" ? { startDate: item.startDate } : {}),
        ...(typeof item.endDate === "string" ? { endDate: item.endDate } : {}),
      });
      const isOpenSprint = (sprint: { state: string }) => sprint.state === "active" || sprint.state === "future";
      const sprintStartAt = sprintId === undefined ? startAt : 0;
      const sprintRes = await requestPage(`board/${boardId}/sprint`, sprintStartAt);
      const sprintBody = (await this.readJson(sprintRes)) as { values?: unknown[]; total?: number; isLast?: boolean };
      const page = (sprintBody.values || []).slice(0, 100).map(toSprint);
      result.sprintsHasMore =
        sprintBody.isLast === true
          ? false
          : typeof sprintBody.total === "number"
            ? sprintStartAt + page.length < sprintBody.total
            : page.length >= 100;
      let consumed = page.length;
      if (sprintStartAt === 0) {
        // Jira lists a board's sprints oldest first, and a board can run several sprints in parallel: every open
        // sprint goes on the first page, ahead of the history, so none is left behind a "load more".
        const openRes = await requestPage(`board/${boardId}/sprint`, 0, { state: "active,future" });
        const openBody = (await this.readJson(openRes)) as { values?: unknown[] };
        const open = (openBody.values || []).slice(0, 100).map(toSprint).filter(isOpenSprint);
        open.sort((a, b) => Number(b.state === "active") - Number(a.state === "active"));
        const openIds = new Set(open.map((sprint) => sprint.id));
        const rest = page.filter((sprint) => !openIds.has(sprint.id));
        const room = Math.max(0, 100 - open.length);
        if (rest.length > room) {
          consumed = page.indexOf(rest[room]!);
          result.sprintsHasMore = true;
        }
        result.sprints = [...open, ...rest.slice(0, room)];
      } else {
        result.sprints = page.filter((sprint) => !isOpenSprint(sprint));
      }
      if (result.sprintsHasMore) result.sprintsNextCursor = String(sprintStartAt + consumed);
      // Jira lists a board's sprints oldest first, so on a board with a long history the selected sprint is often
      // not on the first page; without it the UI cannot name it.
      if (sprintId !== undefined && !result.sprints.some((sprint) => sprint.id === String(sprintId))) {
        try {
          const selectedRes = await this.fetchAuthenticated(
            connection,
            new URL(`sprint/${sprintId}`, base),
            this.remainingBudget(deadlineAt),
          );
          const selected = (await this.readJson(selectedRes)) as Record<string, unknown>;
          if (String(selected.id ?? "") === String(sprintId))
            result.sprints.unshift({
              id: String(selected.id),
              name: String(selected.name || ""),
              state: String(selected.state || "unknown"),
              ...(typeof selected.startDate === "string" ? { startDate: selected.startDate } : {}),
              ...(typeof selected.endDate === "string" ? { endDate: selected.endDate } : {}),
            });
        } catch (error) {
          // The name is a convenience; the board itself has loaded, so a failed lookup only leaves it unnamed.
          if (!(error instanceof JiraRequestError)) throw error;
        }
      }
      if (sprintId !== undefined) result.selectedSprintId = sprintId;
      else {
        result.hasMore = result.sprintsHasMore;
        result.truncated = result.sprintsHasMore;
        if (result.sprintsNextCursor) result.nextCursor = result.sprintsNextCursor;
      }
    } catch (error) {
      if (
        error instanceof JiraRequestError &&
        error.code !== "not-found" &&
        error.code !== "permission-denied" &&
        error.code !== "unsupported"
      )
        throw error;
      result.capability = error instanceof JiraRequestError ? error.code : "sprints-unavailable";
      result.capabilities = {
        ...result.capabilities,
        sprints:
          error instanceof JiraRequestError && error.code === "permission-denied" ? "permission-denied" : "unsupported",
      };
    }
  }
  return result;
}
