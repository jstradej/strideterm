/* eslint-disable @typescript-eslint/no-explicit-any -- state-store mutations follow the runtime's existing typed-draft boundary. */
import { type JiraConnection } from "./jira-manager.js";
import type { getLogger } from "../logger.js";
import {
  jiraSmartFilterClause,
  jiraSmartFilterNeedsIdentity,
  normalizeJiraSmartFilters,
  type JiraSmartFilterId,
} from "../../shared/jira-smart-filters.js";
import { jiraErrorFields } from "./jira-request-error.js";
import { logJiraFailure, logJiraRecovered } from "./jira-failure-log.js";
import {
  appendJiraJqlClause,
  applyJiraProjectScope,
  JiraRequestError,
  normalizeJiraProjectKeys,
} from "./jira-manager.js";
import type {
  JiraSavedWorkspaceView,
  JiraWorkspaceViewInput,
  JiraWorkspaceViewsSnapshot,
  JiraWorkspaceViewsState,
} from "../../shared/types/jira-workspace-views.js";
import { randomUUID } from "node:crypto";
import { jiraOwnIssuesQueryDtoSchema, jiraMyIssuesDtoSchema } from "../ipc-schemas.js";

export interface JiraWorkspaceViewsDeps {
  ctx: any;
  log: ReturnType<typeof getLogger>;
  manager: any;
}

export function createJiraWorkspaceViews(deps: JiraWorkspaceViewsDeps) {
  const { ctx, log, manager } = deps;
  const viewSyncStates = new Map<string, JiraWorkspaceViewsState>();
  const viewFlights = new Map<string, Promise<void>>();
  const viewFlightForceRefresh = new Map<string, boolean>();
  const queuedForceRefresh = new Set<string>();
  // The view version (updatedAt) each idle status was synced for; comparing it to syncedAt misses an edit made in the same millisecond.
  const syncedViewVersions = new Map<string, number>();
  let viewSyncDisposed = false;
  const VIEW_SYNC_FRESH_MS = 5 * 60_000;
  const viewStateKey = (profileId: string, workspaceId: string) => `${profileId}:${workspaceId}`;
  const sameViewData = (a: JiraSavedWorkspaceView, b: JiraSavedWorkspaceView) =>
    a.connectionId === b.connectionId &&
    a.kind === b.kind &&
    a.boardId === b.boardId &&
    a.mode === b.mode &&
    a.sprintId === b.sprintId &&
    JSON.stringify(a.quickFilterIds) === JSON.stringify(b.quickFilterIds) &&
    JSON.stringify(a.assignee) === JSON.stringify(b.assignee) &&
    a.doneWithinDays === b.doneWithinDays &&
    (a.personalScope ?? "open") === (b.personalScope ?? "open") &&
    JSON.stringify(a.projectKeys ?? null) === JSON.stringify(b.projectKeys ?? null);
  const refreshFailure = (refresh: { code: string; message: string; retryAfterMs?: number }) =>
    new JiraRequestError(refresh.code as any, refresh.message, refresh.retryAfterMs);
  const viewError = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 240);
  const isSavedWorkspaceView = (value: unknown): value is JiraSavedWorkspaceView => {
    if (!value || typeof value !== "object") return false;
    const view = value as Partial<JiraSavedWorkspaceView>;
    const assignee = view.assignee;
    const validAssignee =
      assignee === null ||
      (assignee !== undefined &&
        typeof assignee === "object" &&
        (assignee.kind === "unassigned" ||
          (assignee.kind === "user" && typeof assignee.id === "string" && assignee.id.length <= 200)));
    const validDoneWindow =
      view.doneWithinDays === null ||
      view.doneWithinDays === 7 ||
      view.doneWithinDays === 14 ||
      view.doneWithinDays === 30 ||
      view.doneWithinDays === 90;
    return (
      typeof view.viewId === "string" &&
      view.viewId.length > 0 &&
      view.viewId.length <= 200 &&
      (view.kind === "board" || view.kind === "personal") &&
      typeof view.connectionId === "string" &&
      view.connectionId.length > 0 &&
      view.connectionId.length <= 200 &&
      (view.kind === "personal"
        ? view.boardId === null
        : Number.isSafeInteger(view.boardId) && Number(view.boardId) > 0) &&
      typeof view.boardName === "string" &&
      view.boardName.length <= 200 &&
      typeof view.title === "string" &&
      view.title.length <= 200 &&
      (view.mode === "issues" || view.mode === "backlog" || view.mode === "sprints") &&
      (view.sprintId === null || (Number.isSafeInteger(view.sprintId) && Number(view.sprintId) > 0)) &&
      Array.isArray(view.quickFilterIds) &&
      view.quickFilterIds.length <= 50 &&
      view.quickFilterIds.every((id) => Number.isSafeInteger(id) && id >= 0) &&
      validAssignee &&
      validDoneWindow &&
      (view.presentation === undefined || view.presentation === "board" || view.presentation === "list") &&
      (view.statusFilter === undefined ||
        view.statusFilter === null ||
        (typeof view.statusFilter === "string" && view.statusFilter.length <= 200)) &&
      (view.personalScope === undefined || view.personalScope === "open" || view.personalScope === "all") &&
      (view.projectKeys === undefined ||
        (Array.isArray(view.projectKeys) &&
          view.projectKeys.length <= 50 &&
          view.projectKeys.every((key) => typeof key === "string" && /^[A-Z][A-Z0-9_]{0,19}$/.test(key)))) &&
      Number.isFinite(view.createdAt) &&
      Number.isFinite(view.updatedAt)
    );
  };
  const ownIssuesJql = (
    identity: NonNullable<JiraConnection["ownIdentity"]>,
    baseJql = "",
    personalScope: "open" | "all" = "open",
  ) => {
    const value = identity.kind === "cloud" ? identity.accountId : identity.name;
    const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const ownClause = `assignee = "${escaped}"`;
    let jql = baseJql.trim();
    if (personalScope === "open" && !/statusCategory\s*!=\s*Done\b/i.test(jql))
      jql = appendJiraJqlClause(jql, "statusCategory != Done");
    return appendJiraJqlClause(jql, ownClause);
  };
  const smartFiltersJql = (
    identity: JiraConnection["ownIdentity"] | undefined,
    baseJql: string,
    smartFilters: readonly JiraSmartFilterId[],
  ) => {
    const filters = normalizeJiraSmartFilters(smartFilters);
    const hasIdentity = !!identity && (identity.kind === "cloud" ? !!identity.accountId : !!identity.name);
    if (filters.some(jiraSmartFilterNeedsIdentity) && !hasIdentity)
      throw new Error("Choose and verify a personal Jira identity before using these filters.");
    const person = !identity ? "" : identity.kind === "cloud" ? identity.accountId : identity.name;
    const escaped = person.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    let jql = baseJql.trim();
    for (const id of filters) jql = appendJiraJqlClause(jql, jiraSmartFilterClause(id, escaped));
    return /\border\s+by\b/i.test(jql) ? jql : `${jql} ORDER BY updated DESC`;
  };
  const smartFilterQuery = (
    connection: JiraConnection,
    input: { baseJql?: string; projectKeys?: string[]; smartFilters?: JiraSmartFilterId[] },
  ) =>
    jiraOwnIssuesQueryDtoSchema.parse({
      jql: applyJiraProjectScope(
        smartFiltersJql(connection.ownIdentity, input.baseJql ?? "", input.smartFilters ?? []),
        input.projectKeys === undefined ? connection.projectKeys : input.projectKeys,
      ),
      identityLabel: connection.ownIdentity?.displayName ?? "",
    });
  const connections = () => (ctx.getState().settings.integrations.jira?.connections || []) as JiraConnection[];
  const getViewerProfileId = (windowId?: string): string => {
    if (!windowId) throw new Error("Jira access requires a trusted desktop window context.");
    const profileId = ctx.getViewerProfileId?.(windowId);
    if (!profileId) throw new Error("Could not resolve this window's Jira profile.");
    return profileId;
  };
  const get = (id: string, windowId?: string) => {
    const connection = connections().find((item) => item.id === id && item.enabled);
    if (!connection) throw new Error("Jira connection was not found or is disabled.");
    const viewerProfile = getViewerProfileId(windowId);
    if (connection.profileId !== viewerProfile) throw new Error("Jira connection belongs to another profile.");
    return connection;
  };
  const getForProfile = (id: string, profileId: string) => {
    if (!profileId) throw new Error("Jira remote read requires an authenticated profile.");
    const connection = connections().find((item) => item.id === id && item.enabled && item.profileId === profileId);
    if (!connection) throw new Error("Jira connection was not found in this profile.");
    return connection;
  };
  const workspaceForProfile = (workspaceId: string, profileId: string) => {
    const workspace = ctx
      .getState()
      .workspaces.find((item: any) => item.id === workspaceId && (item.profileId || "default") === profileId);
    if (!workspace || !["jira", "jira-board"].includes(workspace.kind))
      throw new Error("Jira workspace was not found in this profile.");
    return workspace;
  };
  const savedViewsFor = (workspaceId: string, profileId: string): JiraSavedWorkspaceView[] => {
    const workspace = workspaceForProfile(workspaceId, profileId);
    const stored = ctx.jiraCache?.listSavedViews?.(profileId, workspaceId) || [];
    let views: JiraSavedWorkspaceView[] = stored.map((row: any) => row.value).filter(isSavedWorkspaceView);
    views = views.map((view) => {
      let canonical = view;
      if (view.mode !== "sprints" && view.sprintId !== null) canonical = { ...canonical, sprintId: null };
      if (view.projectKeys !== undefined) {
        const projectKeys = normalizeJiraProjectKeys(view.projectKeys);
        if (JSON.stringify(projectKeys) !== JSON.stringify(view.projectKeys)) canonical = { ...canonical, projectKeys };
      }
      if (canonical !== view)
        ctx.jiraCache?.saveView?.({ profileId, workspaceId, viewId: view.viewId, value: canonical, active: false });
      return canonical;
    });
    if (workspace.kind === "jira-board" && workspace.jiraBoard && workspace.jiraBoard.projectKeys !== undefined) {
      const pinnedView = views.find((view) => view.kind === "board");
      if (pinnedView && pinnedView.projectKeys === undefined) {
        const canonical = { ...pinnedView, projectKeys: normalizeJiraProjectKeys(workspace.jiraBoard.projectKeys) };
        ctx.jiraCache?.saveView?.({
          profileId,
          workspaceId,
          viewId: canonical.viewId,
          value: canonical,
          active: false,
        });
        views = views.map((view) => (view.viewId === canonical.viewId ? canonical : view));
      }
    }
    if (workspace.kind === "jira-board" && workspace.jiraBoard && !views.some((view) => view.kind === "board")) {
      const boardId = Number(workspace.jiraBoard.boardId);
      const view: JiraSavedWorkspaceView = {
        viewId: `pinned-${workspace.id}`,
        kind: "board",
        connectionId: String(workspace.jiraBoard.connectionId),
        boardId: Number.isFinite(boardId) ? boardId : null,
        boardName: String(workspace.jiraBoard.boardName || workspace.name || "Jira board").slice(0, 200),
        title: String(workspace.jiraBoard.boardName || workspace.name || "Jira board").slice(0, 200),
        mode: "issues",
        sprintId: null,
        quickFilterIds: [],
        assignee: null,
        doneWithinDays: null,
        ...(workspace.jiraBoard.projectKeys !== undefined
          ? { projectKeys: normalizeJiraProjectKeys(workspace.jiraBoard.projectKeys) }
          : {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      if (view.boardId !== null && view.connectionId) {
        ctx.jiraCache?.saveView?.({ profileId, workspaceId, viewId: view.viewId, value: view, active: true });
        views = [view];
      }
    }
    return views.filter((view) => view && typeof view.viewId === "string" && view.connectionId);
  };
  const makeWorkspaceViewsState = (workspaceId: string, profileId: string): JiraWorkspaceViewsState => {
    workspaceForProfile(workspaceId, profileId);
    const views = savedViewsFor(workspaceId, profileId);
    const activeViewId = ctx.jiraCache?.getActiveView?.(profileId, workspaceId) || "issues";
    const state: JiraWorkspaceViewsState = {
      workspaceId,
      profileId,
      views: [{ viewId: "issues", kind: "issues", title: "Jira" }, ...views],
      activeViewId:
        views.some((view) => view.viewId === activeViewId) || activeViewId === "issues" ? activeViewId : "issues",
      syncByViewId: {},
    };
    const key = viewStateKey(profileId, workspaceId);
    const previous = viewSyncStates.get(key);
    for (const view of views) {
      const sync = previous?.syncByViewId[view.viewId];
      if (sync) state.syncByViewId[view.viewId] = sync;
    }
    viewSyncStates.set(key, state);
    return state;
  };
  const snapshotWorkspaceViews = (): JiraWorkspaceViewsSnapshot => {
    // A Jira workspace nobody has opened yet still shows its saved-view tabs: built from local state, no Jira call.
    for (const workspace of ctx.getState().workspaces as Array<{ id: string; kind?: string; profileId?: string }>) {
      if (workspace.kind !== "jira" && workspace.kind !== "jira-board") continue;
      const profileId = workspace.profileId || "default";
      if (!viewSyncStates.has(viewStateKey(profileId, workspace.id))) makeWorkspaceViewsState(workspace.id, profileId);
    }
    const snapshot: JiraWorkspaceViewsSnapshot = {};
    for (const state of viewSyncStates.values()) {
      const polling = ctx.getJiraPollingStatus?.(state.profileId);
      snapshot[state.workspaceId] =
        polling && Object.keys(polling).length ? { ...state, pollingByQueryId: polling } : state;
    }
    return snapshot;
  };
  const setViewSyncStatus = (
    profileId: string,
    workspaceId: string,
    viewId: string,
    status: JiraWorkspaceViewsState["syncByViewId"][string],
    expectedUpdatedAt?: number,
  ) => {
    if (viewSyncDisposed) return;
    const currentView = savedViewsFor(workspaceId, profileId).find((view) => view.viewId === viewId);
    if (!currentView || (expectedUpdatedAt !== undefined && currentView.updatedAt !== expectedUpdatedAt)) return;
    const state = makeWorkspaceViewsState(workspaceId, profileId);
    const previousSync = state.syncByViewId[viewId];
    state.syncByViewId[viewId] =
      status.state !== "idle" && previousSync?.syncedAt !== undefined
        ? { ...status, syncedAt: previousSync.syncedAt }
        : status;
    if (status.state === "idle" && expectedUpdatedAt !== undefined)
      syncedViewVersions.set(`${viewStateKey(profileId, workspaceId)}:${viewId}`, expectedUpdatedAt);
    ctx.broadcastState?.();
  };
  const syncWorkspaceView = async (
    profileId: string,
    workspaceId: string,
    view: JiraSavedWorkspaceView,
    forceRefresh = true,
  ) => {
    if (viewSyncDisposed) return;
    const currentView = savedViewsFor(workspaceId, profileId).find((item) => item.viewId === view.viewId);
    if (!currentView || currentView.updatedAt !== view.updatedAt) return;
    const flightKey = `${viewStateKey(profileId, workspaceId)}:${view.viewId}`;
    const previousStatus = viewSyncStates.get(viewStateKey(profileId, workspaceId))?.syncByViewId[view.viewId];
    const shouldForceRefresh = forceRefresh || previousStatus?.state === "error";
    const existing = viewFlights.get(flightKey);
    if (existing) {
      if (shouldForceRefresh && !viewFlightForceRefresh.get(flightKey)) {
        queuedForceRefresh.add(flightKey);
        setViewSyncStatus(
          profileId,
          workspaceId,
          view.viewId,
          { state: "syncing", startedAt: Date.now() },
          view.updatedAt,
        );
        await existing;
        const latest = savedViewsFor(workspaceId, profileId).find((saved) => saved.viewId === view.viewId);
        queuedForceRefresh.delete(flightKey);
        if (!viewSyncDisposed && latest?.updatedAt === view.updatedAt)
          return syncWorkspaceView(profileId, workspaceId, latest, true);
      }
      return existing;
    }
    const flight = (async () => {
      setViewSyncStatus(
        profileId,
        workspaceId,
        view.viewId,
        { state: "syncing", startedAt: Date.now() },
        view.updatedAt,
      );
      try {
        const connection = getForProfile(view.connectionId, profileId);
        if (view.kind === "personal") {
          const identity = connection.ownIdentity;
          if (
            !identity ||
            (identity.kind === "cloud" && !identity.accountId) ||
            (identity.kind === "data-center" && !identity.name)
          )
            throw new Error("Choose and verify a personal Jira identity before syncing this view.");
          const result = await manager.searchPage(
            connection,
            ownIssuesJql(identity, "", view.personalScope ?? "open"),
            50,
            undefined,
            {
              forceRefresh: shouldForceRefresh,
              projectKeys: view.projectKeys,
            },
          );
          if (!result) throw new Error("Jira personal issue refresh returned no result.");
          if (result.cache.refreshError) throw refreshFailure(result.cache.refreshError);
        } else if (view.boardId !== null) {
          const result = await manager.boardView(
            connection,
            view.boardId,
            view.mode,
            undefined,
            view.mode === "sprints" ? (view.sprintId ?? undefined) : undefined,
            {
              quickFilterIds: view.quickFilterIds,
              assignee:
                view.assignee?.kind === "user" ? { kind: "user", id: view.assignee.id } : view.assignee || undefined,
              doneWithinDays: view.doneWithinDays ?? undefined,
              forceRefresh: shouldForceRefresh,
              projectKeys: view.projectKeys,
            },
          );
          if (!result) throw new Error("Jira board refresh returned no result.");
          if (result.cache?.refreshError) throw refreshFailure(result.cache.refreshError);
        }
        logJiraRecovered(connection.id, `view-sync:${view.viewId}`);
        if (!queuedForceRefresh.has(flightKey))
          setViewSyncStatus(
            profileId,
            workspaceId,
            view.viewId,
            { state: "idle", syncedAt: Date.now() },
            view.updatedAt,
          );
      } catch (error) {
        const failure = jiraErrorFields(error);
        logJiraFailure(
          { connectionId: view.connectionId, scope: `view-sync:${view.viewId}`, code: failure.code },
          { workspaceId, ...failure },
        );
        if (!queuedForceRefresh.has(flightKey))
          setViewSyncStatus(
            profileId,
            workspaceId,
            view.viewId,
            {
              state: "error",
              error: viewError(error),
              failedAt: Date.now(),
              ...(error instanceof JiraRequestError
                ? {
                    code: error.code,
                    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
                  }
                : {}),
            },
            view.updatedAt,
          );
      }
    })();
    viewFlights.set(flightKey, flight);
    viewFlightForceRefresh.set(flightKey, shouldForceRefresh);
    try {
      await flight;
    } finally {
      if (viewFlights.get(flightKey) === flight) {
        viewFlights.delete(flightKey);
        viewFlightForceRefresh.delete(flightKey);
      }
      if (!viewSyncDisposed) {
        const latest = savedViewsFor(workspaceId, profileId).find((saved) => saved.viewId === view.viewId);
        if (latest && latest.updatedAt !== view.updatedAt)
          runBackgroundViewSync(syncWorkspaceView(profileId, workspaceId, latest, shouldForceRefresh));
      }
    }
  };
  const syncSavedViewsForWorkspace = async (
    profileId: string,
    workspaceId: string,
    selectedViewId?: string,
    forceRefresh = true,
  ) => {
    const views = savedViewsFor(workspaceId, profileId);
    const syncByViewId = viewSyncStates.get(viewStateKey(profileId, workspaceId))?.syncByViewId;
    const now = Date.now();
    const selected = (selectedViewId ? views.filter((view) => view.viewId === selectedViewId) : views).filter(
      (view) => {
        if (forceRefresh) return true;
        const sync = syncByViewId?.[view.viewId];
        if (sync?.state !== "idle" || sync.syncedAt === undefined) return true;
        return (
          syncedViewVersions.get(`${viewStateKey(profileId, workspaceId)}:${view.viewId}`) !== view.updatedAt ||
          now - sync.syncedAt >= VIEW_SYNC_FRESH_MS
        );
      },
    );
    // Shared manager scheduler bounds individual Jira requests; this worker caps concurrent view work as well.
    let next = 0;
    const workers = Array.from({ length: Math.min(3, selected.length) }, async () => {
      while (next < selected.length) {
        if (viewSyncDisposed) return;
        await syncWorkspaceView(profileId, workspaceId, selected[next++], forceRefresh);
      }
    });
    await Promise.all(workers);
    return makeWorkspaceViewsState(workspaceId, profileId);
  };
  const runBackgroundViewSync = (operation: Promise<unknown>) => {
    void operation.catch((error) => {
      if (!viewSyncDisposed) log.warn("jira workspace view sync could not be scheduled", jiraErrorFields(error));
    });
  };
  /**
   * The profile's open issues assigned to its verified Jira identity, per enabled connection: the same
   * scope as the inbox's My issues. `cache-only` never reaches Jira. A connection that fails reports its
   * code and leaves the others standing; the failure is logged once per change of code.
   */
  const myIssuesForProfile = async (profileId: string, refresh: "cache-only" | "if-stale" | "force") => {
    const owned = connections().filter((connection) => connection.enabled && connection.profileId === profileId);
    const rows = await Promise.all(
      owned.map(async (connection) => {
        const identity = connection.ownIdentity;
        if (!identity || (identity.kind === "cloud" ? !identity.accountId : !identity.name)) return null;
        const base = { connectionId: connection.id, label: connection.label };
        try {
          const page = await manager.searchPage(
            connection,
            `${ownIssuesJql(identity)} ORDER BY updated DESC`,
            50,
            undefined,
            refresh === "cache-only" ? { cacheOnly: true } : { forceRefresh: refresh === "force" },
          );
          if (page?.cache.refreshError) throw refreshFailure(page.cache.refreshError);
          if (page && refresh !== "cache-only") logJiraRecovered(connection.id, "my-issues");
          return page
            ? { ...base, issues: page.issues, hasMore: page.hasMore, cache: page.cache }
            : { ...base, issues: [], hasMore: false, cache: null };
        } catch (error) {
          const failure = jiraErrorFields(error);
          logJiraFailure({ connectionId: connection.id, scope: "my-issues", code: failure.code }, failure);
          return { ...base, issues: [], hasMore: false, cache: null, error: { code: failure.code } };
        }
      }),
    );
    return jiraMyIssuesDtoSchema.parse({ connections: rows.filter((row) => row !== null) });
  };
  // No periodic sync: a view refreshes when somebody opens or switches to it, returns to it, or asks for it.
  const stopJiraWorkspaceViewSync = () => {
    viewSyncDisposed = true;
    queuedForceRefresh.clear();
  };
  const saveWorkspaceView = async (profileId: string, input: { workspaceId: string; view: JiraWorkspaceViewInput }) => {
    const workspace = workspaceForProfile(input.workspaceId, profileId);
    const draft = input.view;
    const connection = getForProfile(draft.connectionId, profileId);
    if (draft.kind !== "board" && draft.kind !== "personal") throw new Error("Jira view kind is invalid.");
    if (draft.kind === "personal" && draft.boardId != null)
      throw new Error("Personal Jira views cannot target a board.");
    if (draft.kind === "board" && (!Number.isInteger(draft.boardId) || Number(draft.boardId) < 1))
      throw new Error("Jira board view requires a valid board ID.");
    if (draft.kind === "personal" && !connection.ownIdentity) throw new Error("Verify a personal Jira identity first.");
    const existing = savedViewsFor(input.workspaceId, profileId);
    const stable = existing.find(
      (item) =>
        item.connectionId === connection.id && item.kind === draft.kind && item.boardId === (draft.boardId ?? null),
    );
    const requested =
      typeof draft.viewId === "string" ? existing.find((item) => item.viewId === draft.viewId) : undefined;
    if (!stable && !requested && existing.length >= 50)
      throw new Error("A Jira workspace can contain at most 50 saved views.");
    const viewId = stable?.viewId || requested?.viewId || randomUUID();
    const prior = stable || requested;
    const now = Date.now();
    const nextBoardName = String(
      draft.boardName || prior?.boardName || (draft.kind === "personal" ? "My issues" : "Jira board"),
    )
      .trim()
      .slice(0, 200);
    const incomingTitle = String(
      draft.title || draft.boardName || prior?.title || (draft.kind === "personal" ? "My issues" : "Jira board"),
    )
      .trim()
      .slice(0, 200);
    const keepCustomTitle = !!prior && prior.title !== prior.boardName && incomingTitle === nextBoardName;
    const view: JiraSavedWorkspaceView = {
      viewId,
      kind: draft.kind,
      connectionId: connection.id,
      boardId: draft.boardId ?? null,
      boardName: nextBoardName,
      title: keepCustomTitle ? prior.title : incomingTitle,
      mode: draft.mode || prior?.mode || "issues",
      sprintId: (draft.mode || prior?.mode || "issues") === "sprints" ? (draft.sprintId ?? null) : null,
      quickFilterIds: Array.isArray(draft.quickFilterIds)
        ? [...new Set(draft.quickFilterIds.filter((id) => Number.isInteger(id) && id >= 0))].slice(0, 50)
        : prior?.quickFilterIds || [],
      assignee: "assignee" in draft ? (draft.assignee ?? null) : (prior?.assignee ?? null),
      doneWithinDays: "doneWithinDays" in draft ? (draft.doneWithinDays ?? null) : (prior?.doneWithinDays ?? null),
      ...(draft.presentation !== undefined || prior?.presentation !== undefined
        ? { presentation: draft.presentation ?? prior?.presentation }
        : {}),
      ...(Object.hasOwn(draft, "statusFilter") || prior?.statusFilter !== undefined
        ? { statusFilter: Object.hasOwn(draft, "statusFilter") ? (draft.statusFilter ?? null) : prior?.statusFilter }
        : {}),
      ...(Object.hasOwn(draft, "personalScope") || prior?.personalScope !== undefined
        ? { personalScope: Object.hasOwn(draft, "personalScope") ? draft.personalScope : prior?.personalScope }
        : {}),
      ...(Object.hasOwn(draft, "projectKeys")
        ? draft.projectKeys === null
          ? {}
          : { projectKeys: normalizeJiraProjectKeys(draft.projectKeys ?? undefined) }
        : prior?.projectKeys !== undefined
          ? { projectKeys: prior.projectKeys }
          : {}),
      createdAt: prior?.createdAt || now,
      updatedAt: now,
    };
    view.updatedAt = prior && sameViewData(prior, view) ? prior.updatedAt : Math.max(now, (prior?.updatedAt || 0) + 1);
    if (
      !ctx.jiraCache?.saveView?.({
        profileId,
        workspaceId: input.workspaceId,
        viewId,
        value: view,
        active: !prior,
      })
    )
      throw new Error("Jira workspace view could not be saved to the local database.");
    if (
      workspace.kind === "jira-board" &&
      workspace.jiraBoard &&
      view.kind === "board" &&
      workspace.jiraBoard.connectionId === view.connectionId &&
      workspace.jiraBoard.boardId === String(view.boardId)
    ) {
      await ctx.store.mutate((stateDraft: any) => {
        const pinnedWorkspace = stateDraft.workspaces.find(
          (item: any) => item.id === input.workspaceId && (item.profileId || "default") === profileId,
        );
        if (!pinnedWorkspace?.jiraBoard) return;
        if (view.projectKeys === undefined) delete pinnedWorkspace.jiraBoard.projectKeys;
        else pinnedWorkspace.jiraBoard.projectKeys = view.projectKeys;
      });
    }
    ctx.broadcastState?.();
    if (!prior || view.updatedAt !== prior.updatedAt)
      runBackgroundViewSync(syncSavedViewsForWorkspace(profileId, input.workspaceId, viewId, false));
    return makeWorkspaceViewsState(input.workspaceId, profileId);
  };
  const renameWorkspaceView = (profileId: string, input: { workspaceId: string; viewId: string; title: string }) => {
    workspaceForProfile(input.workspaceId, profileId);
    const view = savedViewsFor(input.workspaceId, profileId).find((item) => item.viewId === input.viewId);
    if (!view) throw new Error("Jira workspace view was not found.");
    const renamed = { ...view, title: input.title.trim() };
    if (!ctx.jiraCache?.renameSavedView?.(profileId, input.workspaceId, input.viewId, renamed))
      throw new Error("Jira workspace view could not be renamed.");
    ctx.broadcastState?.();
    return makeWorkspaceViewsState(input.workspaceId, profileId);
  };
  const reorderWorkspaceViews = (profileId: string, input: { workspaceId: string; viewIds: string[] }) => {
    workspaceForProfile(input.workspaceId, profileId);
    const views = savedViewsFor(input.workspaceId, profileId);
    if (
      input.viewIds.length !== views.length ||
      new Set(input.viewIds).size !== views.length ||
      views.some((view) => !input.viewIds.includes(view.viewId))
    )
      throw new Error("Jira workspace view order must include every saved view exactly once.");
    if (!ctx.jiraCache?.reorderSavedViews?.(profileId, input.workspaceId, input.viewIds))
      throw new Error("Jira workspace view order could not be saved.");
    ctx.broadcastState?.();
    return makeWorkspaceViewsState(input.workspaceId, profileId);
  };
  const refreshPersonalViewsForConnection = (profileId: string, connectionId: string) => {
    const workspaces = ctx
      .getState()
      .workspaces.filter(
        (workspace: any) =>
          (workspace.profileId || "default") === profileId && ["jira", "jira-board"].includes(workspace.kind),
      );
    for (const workspace of workspaces) {
      for (const view of savedViewsFor(workspace.id, profileId)) {
        if (view.kind === "personal" && view.connectionId === connectionId)
          runBackgroundViewSync(syncWorkspaceView(profileId, workspace.id, view, false));
      }
    }
  };
  const authModeFor = (connection: JiraConnection) =>
    connection.auth.kind === "cloud-api-token"
      ? "cloud-api-token"
      : connection.auth.kind === "dc-apim"
        ? "apim"
        : "pat";
  return {
    viewSyncStates,
    viewStateKey,
    ownIssuesJql,
    smartFilterQuery,
    connections,
    getViewerProfileId,
    get,
    getForProfile,
    workspaceForProfile,
    savedViewsFor,
    makeWorkspaceViewsState,
    snapshotWorkspaceViews,
    syncWorkspaceView,
    syncSavedViewsForWorkspace,
    runBackgroundViewSync,
    myIssuesForProfile,
    stopJiraWorkspaceViewSync,
    saveWorkspaceView,
    renameWorkspaceView,
    reorderWorkspaceViews,
    refreshPersonalViewsForConnection,
    authModeFor,
  };
}
