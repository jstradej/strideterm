import { ref } from "vue";
import type { Transport, CallableTransport } from "../transport.js";
import { rlog } from "../lib/renderer-log.js";
import { loadDiffPreview, markGitReadPayload, type GitSnapshot, type GitUiState } from "./git-ui-support.js";

export interface GitUiHistoryCtx {
  getApi: () => Transport | null;
  ensure: (workspaceId: string) => GitUiState;
  getActiveRoot: (workspaceId: string) => string;
  readGeneration: Map<string, number>;
  nextReadGeneration: (key: string) => number;
  runGitAction: (
    workspaceId: string,
    busyAction: string,
    runner: () => Promise<unknown>,
    opts?: { label?: string; timeoutMs?: number; rootPath?: string; requireRefreshBeforeRetry?: boolean },
  ) => Promise<unknown>;
  runLongGitAction: (
    workspaceId: string,
    busyAction: string,
    operationKind: string,
    variant: string,
    start: (input: { workspaceId: string; rootPath: string; idempotencyKey: string }) => Promise<unknown>,
    rootPathOverride?: string,
  ) => Promise<unknown>;
  runIndexAction: (workspaceId: string, action: string, runner: () => Promise<unknown>) => Promise<boolean>;
}

export function createGitUiHistory(ctx: GitUiHistoryCtx) {
  const {
    getApi,
    ensure,
    getActiveRoot,
    readGeneration,
    nextReadGeneration,
    runGitAction,
    runLongGitAction,
    runIndexAction,
  } = ctx;

  const gitHistoryPreferences = ref<Record<string, { favorites: string[]; recent: string[] }>>({});

  type GitHistorySelection = {
    ref: string;
    commitSearch: string;
    showRemotes: boolean;
    userFilter: string;
    dateFilter: "all" | "today" | "week" | "month" | "custom";
    customSince: string;
    customUntil: string;
    pathsFilter: string[];
    topoOrder: boolean;
    graphLimit: number;
    compareBase: string;
    includeBaseUpdates: boolean;
    viewMode: "graph" | "flat";
  };

  const defaultGitHistorySelection = (): GitHistorySelection => ({
    ref: "",
    commitSearch: "",
    showRemotes: true,
    userFilter: "",
    dateFilter: "all",
    customSince: "",
    customUntil: "",
    pathsFilter: [],
    topoOrder: false,
    graphLimit: 500,
    compareBase: "",
    includeBaseUpdates: false,
    viewMode: "graph",
  });

  const gitHistorySelections = ref<Record<string, GitHistorySelection>>({});

  async function gitStageHunk(
    workspaceId: string,
    input: { path: string; action: "stage" | "unstage"; scope: "staged" | "unstaged"; diffToken: string; hunk: string },
  ): Promise<boolean> {
    const rootPath = getActiveRoot(workspaceId);
    return runIndexAction(workspaceId, "stage-hunk", () =>
      (getApi() as Transport & { gitStageHunk: (p: unknown) => Promise<unknown> }).gitStageHunk!({
        workspaceId,
        rootPath,
        ...input,
      }),
    );
  }

  async function gitCommitStaged(workspaceId: string, message: string): Promise<boolean> {
    if (!message.trim()) return false;
    const rootPath = getActiveRoot(workspaceId);
    return runIndexAction(workspaceId, "commit-staged", () =>
      (getApi() as Transport & { gitCommitStaged: (p: unknown) => Promise<unknown> }).gitCommitStaged!({
        workspaceId,
        rootPath,
        message,
      }),
    );
  }

  async function gitSelectCommit(workspaceId: string, hash: string): Promise<void> {
    if (!hash) return;
    const ui = ensure(workspaceId);
    ui.selectedCommit = hash;
    const rootPath = getActiveRoot(workspaceId);
    const requestKey = `${workspaceId}:commit-diff`;
    const requestId = nextReadGeneration(requestKey);
    await loadDiffPreview(
      ui,
      requestId,
      "commitDiffPreview",
      { hash },
      "Loading...",
      "Failed to load commit diff.",
      () =>
        requestId === readGeneration.get(requestKey) &&
        getActiveRoot(workspaceId) === rootPath &&
        ui.selectedCommit === hash,
      () =>
        (getApi() as Transport & { gitCommitDiff: (p: unknown) => Promise<unknown> }).gitCommitDiff!({
          workspaceId,
          hash,
          rootPath,
        }),
    );
  }

  async function gitSelectDiff(workspaceId: string, path: string, scope: string): Promise<void> {
    if (!path) return;
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    const rootPath = getActiveRoot(workspaceId);
    const snapshot = appStore.getGitSnapshot(workspaceId, rootPath) as GitSnapshot | null;
    const ui = ensure(workspaceId);
    ui.selectedDiff = { path, scope };
    const requestKey = `${workspaceId}:working-diff`;
    const requestId = nextReadGeneration(requestKey);
    await loadDiffPreview(
      ui,
      requestId,
      "diffPreview",
      { path, scope },
      "Loading diff preview...",
      "Diff preview failed to load.",
      () =>
        requestId === readGeneration.get(requestKey) &&
        getActiveRoot(workspaceId) === rootPath &&
        ui.selectedDiff?.path === path &&
        ui.selectedDiff?.scope === scope,
      () =>
        (getApi() as Transport & { gitDiffPreview: (p: unknown) => Promise<unknown> }).gitDiffPreview!({
          workspaceId,
          path,
          scope,
          baseBranch: snapshot?.baseBranch || snapshot?.compareWithBase?.baseBranch || "",
          rootPath,
        }),
    );
  }

  function gitSwitchTab(workspaceId: string, tab: string): void {
    ensure(workspaceId).activeTab = tab;
  }

  function gitViewKey(
    workspaceId: string,
    rootPath = getActiveRoot(workspaceId),
    profileId = "default",
    reviewKey = "",
  ): string {
    return [profileId, workspaceId, rootPath || "default-root", reviewKey || "no-review"]
      .map((part) => encodeURIComponent(part))
      .join("::");
  }

  function gitSwitchView(
    workspaceId: string,
    view: "history" | "changes" | "review",
    rootPath?: string,
    profileId = "default",
    reviewKey = "",
  ): void {
    const _api = getApi();
    const key = gitViewKey(workspaceId, rootPath, profileId, reviewKey);
    const ui = ensure(workspaceId);
    ui.gitViewsByRoot = {
      ...((ui.gitViewsByRoot as Record<string, "history" | "changes" | "review"> | undefined) || {}),
      [key]: view,
    };
    if (_api?.setWorkspaceUIState) {
      (_api.setWorkspaceUIState as (id: string, patch: Record<string, unknown>) => Promise<unknown>)(workspaceId, {
        gitViewPreferences: { [key]: view },
      }).catch((error) =>
        rlog("warn", "[git-ui] failed to persist Git view preference", { workspaceId, error: String(error) }),
      );
    }
  }

  function getGitView(
    workspaceId: string,
    rootPath?: string,
    profileId = "default",
    reviewKey = "",
  ): "history" | "changes" | undefined {
    const ui = ensure(workspaceId);
    const workspacePreferences =
      (ui.workspaceGitViewPreferences as Record<string, "history" | "changes" | "review"> | undefined) || {};
    const payloadPreferences =
      (ui.gitViewPreferences as Record<string, "history" | "changes" | "review"> | undefined) || {};
    const views = {
      ...workspacePreferences,
      ...payloadPreferences,
      ...((ui.gitViewsByRoot as Record<string, "history" | "changes" | "review"> | undefined) || {}),
    };
    const view = views?.[gitViewKey(workspaceId, rootPath, profileId, reviewKey)];
    return view === "review" ? "history" : view;
  }

  function gitHistoryPreferencesKey(workspaceId: string, rootPath: string, profileId: string): string {
    return `strideterm:git-history:${encodeURIComponent(profileId)}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(rootPath || "default-root")}`;
  }

  function gitHistorySelectionKey(workspaceId: string, rootPath: string, profileId: string): string {
    return `${encodeURIComponent(profileId)}::${encodeURIComponent(workspaceId)}::${encodeURIComponent(rootPath || "default-root")}`;
  }

  function getGitHistorySelection(workspaceId: string, rootPath = getActiveRoot(workspaceId), profileId = "default") {
    return {
      ...defaultGitHistorySelection(),
      ...(gitHistorySelections.value[gitHistorySelectionKey(workspaceId, rootPath, profileId)] || {}),
      pathsFilter: [
        ...(gitHistorySelections.value[gitHistorySelectionKey(workspaceId, rootPath, profileId)]?.pathsFilter || []),
      ],
    };
  }

  function setGitHistorySelection(
    workspaceId: string,
    rootPath: string,
    profileId: string,
    selection: Partial<GitHistorySelection>,
  ): void {
    const key = gitHistorySelectionKey(workspaceId, rootPath, profileId);
    const current = getGitHistorySelection(workspaceId, rootPath, profileId);
    gitHistorySelections.value = {
      ...gitHistorySelections.value,
      [key]: {
        ...current,
        ...selection,
        pathsFilter: selection.pathsFilter ? [...selection.pathsFilter] : current.pathsFilter,
      },
    };
  }

  function getGitHistoryPreferences(workspaceId: string, rootPath = getActiveRoot(workspaceId), profileId = "default") {
    const key = gitHistoryPreferencesKey(workspaceId, rootPath, profileId);
    const cached = gitHistoryPreferences.value[key];
    if (cached) return { favorites: [...cached.favorites], recent: [...cached.recent] };
    try {
      const stored = JSON.parse(globalThis.localStorage?.getItem(key) || "null");
      if (stored && Array.isArray(stored.favorites) && Array.isArray(stored.recent)) {
        const preferences = {
          favorites: stored.favorites.filter((ref: unknown) => typeof ref === "string").slice(0, 100),
          recent: stored.recent.filter((ref: unknown) => typeof ref === "string").slice(0, 20),
        };
        gitHistoryPreferences.value = { ...gitHistoryPreferences.value, [key]: preferences };
        return { favorites: [...preferences.favorites], recent: [...preferences.recent] };
      }
    } catch {
      // Storage is optional; refs remain usable if the browser blocks it.
    }
    const empty = { favorites: [] as string[], recent: [] as string[] };
    gitHistoryPreferences.value = { ...gitHistoryPreferences.value, [key]: empty };
    return { favorites: [], recent: [] };
  }

  function updateGitHistoryPreferences(
    workspaceId: string,
    rootPath: string,
    profileId: string,
    update: (preferences: { favorites: string[]; recent: string[] }) => { favorites: string[]; recent: string[] },
  ): void {
    const key = gitHistoryPreferencesKey(workspaceId, rootPath, profileId);
    const next = update(getGitHistoryPreferences(workspaceId, rootPath, profileId));
    const preferences = { favorites: next.favorites.slice(0, 100), recent: next.recent.slice(0, 20) };
    gitHistoryPreferences.value = { ...gitHistoryPreferences.value, [key]: preferences };
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify(preferences));
    } catch {
      rlog("warn", "[git-ui] failed to persist history references", { workspaceId, profileId });
    }
  }

  function toggleGitHistoryFavorite(
    workspaceId: string,
    ref: string,
    rootPath = getActiveRoot(workspaceId),
    profileId = "default",
  ): void {
    if (!ref) return;
    updateGitHistoryPreferences(workspaceId, rootPath, profileId, (preferences) => ({
      ...preferences,
      favorites: preferences.favorites.includes(ref)
        ? preferences.favorites.filter((item) => item !== ref)
        : [ref, ...preferences.favorites],
    }));
  }

  function recordGitHistoryRef(
    workspaceId: string,
    ref: string,
    rootPath = getActiveRoot(workspaceId),
    profileId = "default",
  ): void {
    if (!ref) return;
    updateGitHistoryPreferences(workspaceId, rootPath, profileId, (preferences) => ({
      ...preferences,
      recent: [ref, ...preferences.recent.filter((item) => item !== ref)],
    }));
  }

  function gitClearResult(workspaceId: string): void {
    ensure(workspaceId).lastResult = null;
  }

  function gitClearSelectedDiff(workspaceId: string): void {
    const ui = ensure(workspaceId);
    ui.selectedDiff = null;
    ui.diffPreview = null;
  }

  async function gitStashPop(workspaceId: string): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "stash-pop",
      () =>
        (getApi() as Transport & { gitStashPop: (p: unknown) => Promise<unknown> }).gitStashPop!({
          workspaceId,
          rootPath,
        }),
      { requireRefreshBeforeRetry: true },
    );
  }

  // --- Tag actions ---

  async function gitListTags(workspaceId: string): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    const ui = ensure(workspaceId);
    const requestId = nextReadGeneration(`${workspaceId}:tags`);
    ui.tagsLoading = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = (await (getApi() as CallableTransport).gitListTags({ workspaceId, rootPath })) as any;
      if (requestId !== readGeneration.get(`${workspaceId}:tags`) || getActiveRoot(workspaceId) !== rootPath) return;
      ui.tags = markGitReadPayload(result?.tags || []);
      ui.tagsError = result?.ok === false ? result.summary : "";
    } catch (error) {
      if (requestId !== readGeneration.get(`${workspaceId}:tags`) || getActiveRoot(workspaceId) !== rootPath) return;
      ui.tags = [];
      ui.tagsError = (error as Error)?.message || "Failed to load tags.";
    } finally {
      if (requestId === readGeneration.get(`${workspaceId}:tags`)) ui.tagsLoading = false;
    }
  }

  async function gitCreateTag(workspaceId: string, tagName: string, message: string, commit = ""): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "create-tag",
      () =>
        (getApi() as Transport & { gitCreateTag: (p: unknown) => Promise<unknown> }).gitCreateTag!({
          workspaceId,
          tagName,
          message: message || "",
          commit: commit || "",
          rootPath,
        }),
      { requireRefreshBeforeRetry: true },
    );
    await gitListTags(workspaceId);
  }

  async function gitDeleteTag(workspaceId: string, tagName: string): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "delete-tag",
      () =>
        (getApi() as Transport & { gitDeleteTag: (p: unknown) => Promise<unknown> }).gitDeleteTag!({
          workspaceId,
          tagName,
          rootPath,
        }),
      { requireRefreshBeforeRetry: true },
    );
    await gitListTags(workspaceId);
  }

  async function gitPushTag(workspaceId: string, tagName: string): Promise<void> {
    await runLongGitAction(workspaceId, "push-tag", "push-tag", tagName, ({ workspaceId, rootPath, idempotencyKey }) =>
      (getApi() as Transport & { gitPushTag: (p: unknown) => Promise<unknown> }).gitPushTag!({
        workspaceId,
        tagName,
        rootPath,
        idempotencyKey,
      }),
    );
    await gitListTags(workspaceId);
  }

  async function gitPushAllTags(workspaceId: string): Promise<void> {
    await runLongGitAction(
      workspaceId,
      "push-all-tags",
      "push-all-tags",
      "",
      ({ workspaceId, rootPath, idempotencyKey }) =>
        (getApi() as Transport & { gitPushAllTags: (p: unknown) => Promise<unknown> }).gitPushAllTags!({
          workspaceId,
          rootPath,
          idempotencyKey,
        }),
    );
    await gitListTags(workspaceId);
  }

  async function gitDeleteRemoteTag(workspaceId: string, tagName: string): Promise<void> {
    await runLongGitAction(
      workspaceId,
      "delete-remote-tag",
      "delete-remote-tag",
      tagName,
      ({ workspaceId, rootPath, idempotencyKey }) =>
        (getApi() as Transport & { gitDeleteRemoteTag: (p: unknown) => Promise<unknown> }).gitDeleteRemoteTag!({
          workspaceId,
          tagName,
          rootPath,
          idempotencyKey,
        }),
    );
    await gitListTags(workspaceId);
  }

  function gitSetBaseBranch(workspaceId: string, baseBranch: string): void {
    const ui = ensure(workspaceId);
    ui.overrideBaseBranch = baseBranch || "";
  }

  return {
    gitStageHunk,
    gitCommitStaged,
    gitSelectCommit,
    gitSelectDiff,
    gitSwitchTab,
    gitSwitchView,
    getGitView,
    getGitHistorySelection,
    setGitHistorySelection,
    getGitHistoryPreferences,
    toggleGitHistoryFavorite,
    recordGitHistoryRef,
    gitClearResult,
    gitClearSelectedDiff,
    gitStashPop,
    gitListTags,
    gitCreateTag,
    gitDeleteTag,
    gitPushTag,
    gitPushAllTags,
    gitDeleteRemoteTag,
    gitSetBaseBranch,
  };
}
