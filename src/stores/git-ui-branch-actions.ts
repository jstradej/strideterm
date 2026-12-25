import type { Ref } from "vue";
import type { Transport, CallableTransport } from "../transport.js";
import { rlog } from "../lib/renderer-log.js";
import {
  FRESH_TTL_MS,
  buildConfirmMessage,
  buildDestructiveConfirm,
  computeSnapshotHash,
  markGitReadPayload,
  type GitSnapshot,
  type GitUiState,
  type PendingGitAction,
} from "./git-ui-support.js";

export interface GitUiBranchActionsCtx {
  getApi: () => Transport | null;
  state: Ref<Record<string, GitUiState>>;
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
  confirmRemoveWorktreeDeleteBranch: (
    workspaceId: string,
    target: { worktreePath: string; branch: string; branchMerged: boolean },
    snapshot?: GitSnapshot | null,
  ) => void;
}

export function createGitUiBranchActions(ctx: GitUiBranchActionsCtx) {
  const {
    getApi,
    state,
    ensure,
    getActiveRoot,
    readGeneration,
    nextReadGeneration,
    runGitAction,
    runLongGitAction,
    confirmRemoveWorktreeDeleteBranch,
  } = ctx;

  const GRAPH_FIRST_PAGE = 100;

  async function gitListBranches(workspaceId: string, opts: { force?: boolean } = {}): Promise<void> {
    if (!getApi()) return;
    const ui = ensure(workspaceId);
    const rootPath = getActiveRoot(workspaceId);
    const now = Date.now();
    if (
      !opts.force &&
      !ui.branchesLoading &&
      ui.branchList &&
      ui.branchListKey === rootPath &&
      typeof ui.branchListFetchedAt === "number" &&
      now - (ui.branchListFetchedAt as number) < FRESH_TTL_MS
    ) {
      return;
    }
    const requestId = nextReadGeneration(`${workspaceId}:branches`);
    ui.branchesLoading = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = (await (getApi() as CallableTransport).gitListBranches({ workspaceId, rootPath })) as any;
      if (requestId !== readGeneration.get(`${workspaceId}:branches`) || getActiveRoot(workspaceId) !== rootPath)
        return;
      if (result?.ok) {
        ui.branchList = markGitReadPayload({
          current: result.current || "",
          upstream: result.upstream || "",
          local: result.local || [],
          remotes: result.remotes || [],
          defaultBranch: result.defaultBranch || "",
          defaultRemote: result.defaultRemote || "",
        });
        ui.branchesError = "";
        ui.branchListKey = rootPath;
        ui.branchListFetchedAt = Date.now();
      } else {
        ui.branchList = { current: "", upstream: "", local: [], remotes: [], defaultBranch: "", defaultRemote: "" };
        ui.branchesError = result?.error || "Failed to load branches.";
        ui.branchListKey = undefined;
        ui.branchListFetchedAt = undefined;
      }
    } catch (error) {
      if (requestId !== readGeneration.get(`${workspaceId}:branches`) || getActiveRoot(workspaceId) !== rootPath)
        return;
      ui.branchList = { current: "", upstream: "", local: [], remotes: [], defaultBranch: "", defaultRemote: "" };
      ui.branchesError = (error as Error)?.message || "Failed to load branches.";
      ui.branchListKey = undefined;
      ui.branchListFetchedAt = undefined;
    } finally {
      if (requestId === readGeneration.get(`${workspaceId}:branches`)) ui.branchesLoading = false;
    }
  }

  async function gitDeleteBranch(workspaceId: string, branch: string, force: boolean): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "delete-branch",
      () => (getApi() as CallableTransport).gitDeleteBranch({ workspaceId, branch, force, rootPath }),
      { requireRefreshBeforeRetry: true },
    );
    // Race-net: branchList may have been stale (worktree created since the
    // last refresh). When the backend rejects with the structured code, fall
    // through to the worktree-aware confirm so the user has a one-click path
    // forward instead of just a red error banner.
    const last = state.value[workspaceId]?.lastResult as Record<string, unknown> | null | undefined;
    if (last && last.ok === false && last.code === "branch-in-worktree" && typeof last.worktreePath === "string") {
      confirmRemoveWorktreeDeleteBranch(workspaceId, {
        worktreePath: last.worktreePath,
        branch,
        // force=true means the caller already knew the branch had unmerged
        // commits; force=false means merged. Use that as the best-effort hint.
        branchMerged: !force,
      });
      return;
    }
    await gitListBranches(workspaceId);
  }

  async function gitDeleteRemoteBranch(workspaceId: string, branch: string, remote: string): Promise<void> {
    await runLongGitAction(
      workspaceId,
      "delete-remote-branch",
      "delete-remote-branch",
      `${remote}/${branch}`,
      ({ workspaceId, rootPath, idempotencyKey }) =>
        (getApi() as CallableTransport).gitDeleteRemoteBranch({
          workspaceId,
          branch,
          remote,
          rootPath,
          idempotencyKey,
        }),
    );
    await gitListBranches(workspaceId);
  }

  async function gitRenameBranch(workspaceId: string, branch: string, newName: string): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "rename-branch",
      () => (getApi() as CallableTransport).gitRenameBranch({ workspaceId, branch, newName, rootPath }),
      { requireRefreshBeforeRetry: true },
    );
    await gitListBranches(workspaceId);
  }

  async function gitCheckoutRemoteBranch(
    workspaceId: string,
    remoteBranch: string,
    { reset = false }: { reset?: boolean } = {},
  ): Promise<void> {
    const rootPath = getActiveRoot(workspaceId);
    await runGitAction(
      workspaceId,
      "checkout-remote",
      () => (getApi() as CallableTransport).gitCheckoutRemoteBranch({ workspaceId, remoteBranch, reset, rootPath }),
      { requireRefreshBeforeRetry: true },
    );
    const last = state.value[workspaceId]?.lastResult as Record<string, unknown> | null | undefined;
    if (!reset && last && last.ok === false && last.code === "local-branch-exists") {
      confirmResetLocalToRemote(workspaceId, {
        localBranch: String(last.localBranch || ""),
        remoteBranch,
        upstream: String(last.upstream || ""),
        localOnlyCommits: Number(last.localOnlyCommits) || 0,
      });
      return;
    }
    await gitListBranches(workspaceId);
  }

  function confirmResetLocalToRemote(
    workspaceId: string,
    {
      localBranch,
      remoteBranch,
      upstream,
      localOnlyCommits,
    }: { localBranch: string; remoteBranch: string; upstream: string; localOnlyCommits: number },
  ): void {
    const tracking = upstream ? `tracks \`${upstream}\`` : "has no upstream";
    const loss =
      localOnlyCommits > 0
        ? ` ${localOnlyCommits} commit(s) that exist only on local \`${localBranch}\` will no longer be on any branch.`
        : "";
    setPendingDestructiveAction(
      workspaceId,
      buildDestructiveConfirm({
        action: "checkoutRemoteReset",
        severity: localOnlyCommits > 0 ? "danger" : "warn",
        title: `Local branch ${localBranch} already exists`,
        body:
          `Local \`${localBranch}\` ${tracking}. Reset it to \`${remoteBranch}\`, make it track \`${remoteBranch}\` and check it out?${loss} ` +
          `To keep it as it is, cancel and check out local \`${localBranch}\` instead.`,
        confirmLabel: `Reset ${localBranch}`,
        payload: { remoteBranch, localBranch },
      }),
    );
  }

  async function gitLoadGraph(
    workspaceId: string,
    opts: {
      limit?: number;
      includeRemotes?: boolean;
      branch?: string;
      sinceDate?: string;
      untilDate?: string;
      paths?: string[];
      topoOrder?: boolean;
      author?: string;
      force?: boolean;
    } = {},
  ): Promise<void> {
    if (!getApi()) return;
    const ui = ensure(workspaceId);
    const rootPath = getActiveRoot(workspaceId);
    const payload = {
      workspaceId,
      rootPath,
      limit: opts.limit || 300,
      includeRemotes: opts.includeRemotes !== false,
      branch: opts.branch || "",
      sinceDate: opts.sinceDate || "",
      untilDate: opts.untilDate || "",
      paths: Array.isArray(opts.paths) ? opts.paths.filter(Boolean) : [],
      topoOrder: opts.topoOrder === true,
      author: opts.author || "",
    };
    // Cache key includes every param that influences the git log walk — any
    // change of these means a different commit set and we must re-fetch.
    // workspaceId is the bucket itself so we don't include it in the key.
    const { workspaceId: _ignored, ...payloadForKey } = payload;
    void _ignored;
    const cacheKey = JSON.stringify(payloadForKey);
    if (!opts.force && (ui.graphLoading || ui.graphLoadingMore) && ui.graphInflightKey === cacheKey) return;
    const requestId = Number(ui.graphRequestId || 0) + 1;
    ui.graphRequestId = requestId;
    const now = Date.now();
    if (
      !opts.force &&
      !ui.graphLoading &&
      ui.graph &&
      Array.isArray(ui.graph.commits) &&
      ui.graphKey === cacheKey &&
      typeof ui.graphFetchedAt === "number" &&
      now - (ui.graphFetchedAt as number) < FRESH_TTL_MS
    ) {
      return;
    }
    ui.graphLoading = true;
    ui.graphLoadingMore = false;
    ui.graphInflightKey = cacheKey;
    const progressive = !payload.topoOrder && payload.limit > GRAPH_FIRST_PAGE;
    try {
      const result = (await (getApi() as CallableTransport).gitLogGraph(
        progressive ? { ...payload, limit: GRAPH_FIRST_PAGE, skip: 0 } : payload,
      )) as {
        ok?: boolean;
        head?: string;
        commits?: unknown[];
        refs?: Record<string, string>;
        error?: string;
      };
      if (ui.graphRequestId !== requestId || getActiveRoot(workspaceId) !== rootPath) return;
      if (result?.ok) {
        const firstCommits = result.commits || [];
        ui.graph = markGitReadPayload({
          head: result.head || "",
          commits: firstCommits,
          refs: result.refs || {},
        });
        ui.graphError = "";
        if (progressive && firstCommits.length >= GRAPH_FIRST_PAGE) {
          ui.graphLoading = false;
          ui.graphLoadingMore = true;
          try {
            const more = (await (getApi() as CallableTransport).gitLogGraph({
              ...payload,
              limit: payload.limit - GRAPH_FIRST_PAGE,
              skip: GRAPH_FIRST_PAGE,
            })) as { ok?: boolean; commits?: unknown[]; refs?: Record<string, string>; error?: string };
            if (ui.graphRequestId !== requestId || getActiveRoot(workspaceId) !== rootPath) return;
            if (more?.ok) {
              const seen = new Set(firstCommits.map((c) => (c as { hash?: string }).hash));
              const extra = (more.commits || []).filter((c) => !seen.has((c as { hash?: string }).hash));
              ui.graph = markGitReadPayload({
                head: ui.graph?.head || "",
                commits: [...firstCommits, ...extra],
                refs: { ...(more.refs || {}), ...(result.refs || {}) },
              });
              ui.graphKey = cacheKey;
              ui.graphFetchedAt = Date.now();
            } else {
              rlog("warn", "[git-ui] gitLoadGraph background page failed", { workspaceId, error: more?.error });
            }
          } catch (error) {
            if (ui.graphRequestId !== requestId) return;
            rlog("warn", "[git-ui] gitLoadGraph background page threw", { workspaceId, error: String(error) });
          }
          return;
        }
        ui.graphKey = cacheKey;
        ui.graphFetchedAt = Date.now();
      } else {
        ui.graph = { head: "", commits: [], refs: {} };
        ui.graphError = result?.error || "Failed to load graph.";
        ui.graphKey = undefined;
        ui.graphFetchedAt = undefined;
        if (ui.graphError) console.warn(`[git-ui] gitLoadGraph(${workspaceId}) reported error:`, ui.graphError);
      }
    } catch (error) {
      if (ui.graphRequestId !== requestId || getActiveRoot(workspaceId) !== rootPath) return;
      ui.graph = { head: "", commits: [], refs: {} };
      ui.graphError = (error as Error)?.message || "Failed to load graph.";
      ui.graphKey = undefined;
      ui.graphFetchedAt = undefined;
      console.error(`[git-ui] gitLoadGraph(${workspaceId}) threw:`, error);
    } finally {
      if (ui.graphRequestId === requestId) {
        ui.graphLoading = false;
        ui.graphLoadingMore = false;
        ui.graphInflightKey = undefined;
      }
    }
  }

  async function bulkFetch(workspaceId: string): Promise<void> {
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    const workspace = appStore.filteredWorkspaces?.find((w: { id: string }) => w.id === workspaceId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws = workspace as any;
    const roots: string[] = ws?.gitRoots?.length ? ws.gitRoots : [ws?.cwd].filter(Boolean);
    for (const rootPath of roots) {
      await runLongGitAction(
        workspaceId,
        `bulk-fetch:${rootPath}`,
        "fetch",
        "bulk",
        ({ workspaceId, rootPath, idempotencyKey }) =>
          (getApi() as Transport & { gitFetch: (p: unknown) => Promise<unknown> }).gitFetch!({
            workspaceId,
            rootPath,
            idempotencyKey,
          }),
        rootPath,
      );
    }
  }

  async function bulkPull(workspaceId: string): Promise<void> {
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    const workspace = appStore.filteredWorkspaces?.find((w: { id: string }) => w.id === workspaceId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws = workspace as any;
    const roots: string[] = ws?.gitRoots?.length ? ws.gitRoots : [ws?.cwd].filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entry = appStore.getGitWorkspaceEntry(workspaceId) as any;
    for (const rootPath of roots) {
      // Skip dirty repos
      const snap = entry?.roots?.[rootPath] || (entry?.rootPath === rootPath ? entry : null);
      if (snap?.dirty) continue;
      await runLongGitAction(
        workspaceId,
        `bulk-pull:${rootPath}`,
        "pull",
        "bulk",
        ({ workspaceId, rootPath, idempotencyKey }) =>
          (getApi() as Transport & { gitPull: (p: unknown) => Promise<unknown> }).gitPull!({
            workspaceId,
            rootPath,
            idempotencyKey,
          }),
        rootPath,
      );
    }
  }

  function setPendingGitAction(
    workspaceId: string,
    {
      type,
      baseBranch,
      snapshot,
      fetchFirst = false,
    }: { type: string; baseBranch: string; snapshot: GitSnapshot | null; fetchFirst?: boolean },
  ): void {
    const ui = ensure(workspaceId);
    ui.pendingAction = {
      type,
      baseBranch,
      fetchFirst,
      stashDirty: snapshot?.dirty || false,
      message: buildConfirmMessage({ type, snapshot, baseBranch, fetchFirst }),
      severity: "info",
      isDestructive: false,
      snapshotHash: computeSnapshotHash(snapshot),
    };
  }

  function setPendingDestructiveAction(
    workspaceId: string,
    confirm: PendingGitAction,
    snapshot: GitSnapshot | null = null,
  ): void {
    const ui = ensure(workspaceId);
    ui.pendingAction = { ...confirm, snapshotHash: computeSnapshotHash(snapshot) };
  }

  return {
    gitListBranches,
    gitDeleteBranch,
    gitDeleteRemoteBranch,
    gitRenameBranch,
    gitCheckoutRemoteBranch,
    gitLoadGraph,
    bulkFetch,
    bulkPull,
    setPendingGitAction,
    setPendingDestructiveAction,
  };
}
