import { rm, access, rename } from "node:fs/promises";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import path from "node:path";
import { strideDataDir } from "./default-state.js";
import { removeReviewProjectSkills } from "./review-project-skills.js";
import {
  type NotificationTargetRemoved,
  NOTIFICATION_TARGET_REMOVED_CHANNEL,
} from "../shared/notification-lifecycle.js";
import { isProviderInboxKind, type ReviewProviderId } from "../shared/review-providers.js";
import { waitForHandleRelease, findWorkspace } from "./runtime-utils.js";
import { errorMessage } from "../shared/error-message.js";
import { COMPANION_ROLE_DISPLAY_NAMES, type AgentTaskRunner } from "./agent-task-runner.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { AutomationJournal } from "./automations/automation-journal.js";
import { getLogger } from "./logger.js";
import type { createRuntimePrCleanup } from "./runtime-pr-cleanup.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeWorkspaceRemovalLate {
  readonly clearProjectAlerts: ReturnType<typeof createRuntimeAttentionManager>["clearProjectAlerts"];
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly stopAutomationRuns: (workspaceId: string) => Promise<void>;
  readonly reportAutomationError: (workspaceId: string, error: unknown) => void;
  readonly taskRunner: AgentTaskRunner;
  readonly ensureVisibleSession: (workspaceId?: string) => string | null;
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly automationJournal: AutomationJournal;
}

export interface RuntimeWorkspaceRemovalCtx {
  late: RuntimeWorkspaceRemovalLate;
  rmPathImpl: ((dirPath: string) => Promise<void>) | null;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  shared: RuntimeSharedState;
  sessions: Untyped;
  clearWorkspaceTerminalReplay: (workspaceId: string) => void;
  userDataPath: string;
  getState: () => AppState;
  store: Untyped;
  broadcastState: () => void;
  assertCleanupPath: ReturnType<typeof createRuntimePrCleanup>["assertCleanupPath"];
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  findActiveCompanionSource: (state: Untyped, sourceWorkspaceId: string, sourcePanelId?: string) => Untyped;
  findAttachedCompanionsFor: (state: Untyped, sourceWorkspaceId: string, sourcePanelId?: string) => Untyped[];
  pendingTaskKey: (profileId: string, normalizedCwd: string) => string;
  normalizeTaskCwd: (cwd: string | undefined | null) => string;
  clearActivityFade: (sessionId: string) => void;
  retireSession: (sessionId: string) => void;
  git: Untyped;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  syncTreeDirWatchers: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  syncJiraPolling: () => Promise<void>;
}

export function createRuntimeWorkspaceRemoval(ctx: RuntimeWorkspaceRemovalCtx) {
  const {
    late,
    rmPathImpl,
    execFileTextImpl,
    shared,
    sessions,
    clearWorkspaceTerminalReplay,
    userDataPath,
    getState,
    store,
    broadcastState,
    assertCleanupPath,
    assertWorkspaceInViewerProfile,
    findActiveCompanionSource,
    findAttachedCompanionsFor,
    pendingTaskKey,
    normalizeTaskCwd,
    clearActivityFade,
    retireSession,
    git,
    refreshGit,
    syncTreeDirWatchers,
    getPayload,
    syncJiraPolling,
  } = ctx;
  // Platform-optimized recursive directory removal.
  // On Windows, Node's fs.rm is slow on NTFS due to per-file stat calls. The
  // built-in `rd /s /q` operates at the filesystem driver level and is much
  // faster for large trees.  Falls back to fs.rm on other platforms and when
  // `rd` fails (e.g. path too long, permissions).
  async function rmPath(dirPath: string): Promise<void> {
    if (rmPathImpl) return rmPathImpl(dirPath);
    // On Windows, try the fast native path first (once — if it fails due to
    // locked files, retrying it won't help; let the retry loop use fs.rm which
    // gives us proper EBUSY/EPERM error codes for the backoff logic).
    if (process.platform === "win32") {
      const t0 = Date.now();
      try {
        await execFileTextImpl("cmd.exe", ["/c", "rd", "/s", "/q", dirPath], { timeout: 30_000 });
        log.debug("rmPath: rd /s /q succeeded", { dirPath, ms: Date.now() - t0 });
        return;
      } catch (err) {
        // rd failed (e.g. locked files, long paths) — fall through to fs.rm with retries
        log.debug("rmPath: rd /s /q failed, falling back to fs.rm", {
          dirPath,
          ms: Date.now() - t0,
          err: (err as Error)?.message?.slice(0, 200) || String(err),
        });
      }
    }

    const retryDelays = [300, 600, 1200];
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      const t0 = Date.now();
      try {
        await rm(dirPath, { recursive: true, force: true });
        log.debug("rmPath: fs.rm succeeded", { dirPath, attempt, ms: Date.now() - t0 });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt < retryDelays.length && (code === "EBUSY" || code === "EPERM")) {
          log.debug("rmPath: fs.rm hit lock, retrying", {
            dirPath,
            attempt,
            code,
            ms: Date.now() - t0,
            backoffMs: retryDelays[attempt],
          });
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
          continue;
        }
        log.debug("rmPath: fs.rm gave up", {
          dirPath,
          attempt,
          code,
          ms: Date.now() - t0,
          err: (err as Error)?.message?.slice(0, 200),
        });
        throw err;
      }
    }
  }
  // Krok 6: background retry after a failed disk delete. When a worktree stays
  // locked longer than the foreground probe + rm retries (~7.5s — e.g. an
  // orphaned agent child or AV scan), the foreground delete gives up, shows the
  // error toast, and the directory used to stay on disk forever. We keep the
  // path in pendingWorktreeDeletions (so syncWorktrees doesn't resurrect it as a
  // workspace) and retry rmPath in the background with backoff. Touches ONLY the
  // already-failed branch — the happy path is unchanged.
  const BACKGROUND_DELETE_RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000];
  const backgroundDeleteRetries = new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> }>();
  function finishBackgroundDeleteRetry(diskPath: string): void {
    backgroundDeleteRetries.delete(diskPath);
    shared.pendingWorktreeDeletions.delete(diskPath);
  }
  function cancelBackgroundDeleteRetry(diskPath: string): void {
    const existing = backgroundDeleteRetries.get(diskPath);
    if (existing) {
      clearTimeout(existing.timer);
      backgroundDeleteRetries.delete(diskPath);
    }
  }
  function scheduleBackgroundDeleteRetry(diskPath: string, gitCwd: string): void {
    if (backgroundDeleteRetries.has(diskPath)) return; // one sequence per path
    const pruneIfPossible = () => {
      if (gitCwd) execFileTextImpl("git", ["worktree", "prune"], { cwd: gitCwd }).catch(() => {});
    };
    const armAttempt = (attempt: number) => {
      const timer = setTimeout(() => {
        void (async () => {
          try {
            await rmPath(diskPath);
            log.info("deleteWorkspace: background retry removed worktree", { diskPath, attempt: attempt + 1 });
            pruneIfPossible();
            finishBackgroundDeleteRetry(diskPath);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT") {
              // Someone (lazygit/CLI) already cleaned it up — treat as success.
              log.info("deleteWorkspace: background retry — path already gone", { diskPath });
              pruneIfPossible();
              finishBackgroundDeleteRetry(diskPath);
              return;
            }
            const next = attempt + 1;
            if (next < BACKGROUND_DELETE_RETRY_DELAYS_MS.length) {
              armAttempt(next);
            } else {
              // Exhausted — release the hold; state now matches the old behavior
              // (directory remains, user already got the toast).
              log.warn("deleteWorkspace: background retry exhausted, directory remains on disk", {
                diskPath,
                err: (err as Error)?.message?.slice(0, 200),
              });
              finishBackgroundDeleteRetry(diskPath);
            }
          }
        })();
      }, BACKGROUND_DELETE_RETRY_DELAYS_MS[attempt]);
      // Never keep the process alive for a cleanup retry.
      if (typeof timer.unref === "function") timer.unref();
      backgroundDeleteRetries.set(diskPath, { attempt, timer });
    };
    armAttempt(0);
  }
  /**
   * Remove `removeIds` from `draft.workspaces` and repoint anything that
   * referenced one of them: each window slot's `activeWorkspaceId` falls
   * back to a sibling in that slot's OWN profile (picking from
   * windowSlots[0]'s profile would push a wrong-profile workspace into the
   * other window's pane), and the legacy global `draft.activeWorkspaceId`
   * mirrors the most-recently-focused slot's pick so it tracks user
   * activity rather than slot order. Shared by pruneOrphanedWorkspaces and
   * syncWorktreesImpl, whose removal semantics are otherwise identical.
   */
  function removeWorkspacesFromDraft(draft: AppState, removeIds: Set<string>): void {
    if (removeIds.size === 0) return;
    draft.workspaces = draft.workspaces.filter((w) => !removeIds.has(w.id));
    for (const workspace of draft.workspaces) {
      const definition = workspace.kind === "automation" ? workspace.automation : undefined;
      if (!definition || !removeIds.has(definition.parentWorkspaceId)) continue;
      definition.enabled = false;
      definition.enabledAt = null;
      definition.disabledReason = "parent-removed";
      definition.updatedAt = new Date(Math.max(Date.now(), (Date.parse(definition.updatedAt) || 0) + 1)).toISOString();
    }
    for (const slot of draft.windowSlots || []) {
      if (removeIds.has(slot.activeWorkspaceId)) {
        const sibling = draft.workspaces.find(
          (w) => w.kind !== "group" && (w.profileId || "default") === slot.profileId,
        );
        slot.activeWorkspaceId = sibling?.id || "";
      }
    }
    if (removeIds.has(draft.activeWorkspaceId)) {
      const primarySlot = [...(draft.windowSlots || [])].sort(
        (a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0),
      )[0];
      const fallbackProfileId = primarySlot?.profileId || "default";
      const fallback = draft.workspaces.find(
        (w) => w.kind !== "group" && (w.profileId || "default") === fallbackProfileId,
      );
      draft.activeWorkspaceId = fallback?.id || draft.workspaces.find((w) => w.kind !== "group")?.id || "";
    }
  }
  /**
   * Tear down a removed workspace's live runtime state: end its PTY
   * sessions, drop its terminal replay buffer, clear its project alerts,
   * and cancel any pending shell-triggered git refresh for it (so the timer
   * can't outlive the removal and so git.exe never runs inside a worktree
   * that's about to disappear). Shared by deleteWorkspace and
   * pruneOrphanedWorkspaces. Returns the same "sessions fully exited"
   * promise sessions.removeWorkspaceSessions does — deleteWorkspace awaits
   * it before releasing its pending-delete flag; pruneOrphanedWorkspaces
   * discards it, matching its original fire-and-forget behavior.
   */
  function cleanupWorkspaceRuntimeState(workspaceId: string): Promise<void> {
    const sessionsExited = sessions.removeWorkspaceSessions(workspaceId);
    clearWorkspaceTerminalReplay(workspaceId);
    const pendingGitRefresh = shared.gitRefreshDebounceMap.get(workspaceId);
    if (pendingGitRefresh) clearTimeout(pendingGitRefresh);
    shared.gitRefreshDebounceMap.delete(workspaceId);
    shared.lastShellRefreshAt.delete(workspaceId);
    late.clearProjectAlerts(workspaceId);
    return sessionsExited;
  }
  /** Best-effort: the agent's downloaded Jira attachments must not outlive their workspace (or profile). */
  async function removeAgentData(profileId: string, workspaceId?: string): Promise<void> {
    const safeSegment = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
    if (!safeSegment.test(profileId) || (workspaceId !== undefined && !safeSegment.test(workspaceId))) return;
    const target = path.join(strideDataDir(), "agent-data", profileId, ...(workspaceId ? [workspaceId] : []));
    try {
      await rm(target, { recursive: true, force: true });
    } catch (err) {
      log.warn("could not remove the agent data folder", {
        profileId,
        workspaceId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  /**
   * Post-commit teardown for a workspace that has just been removed from
   * authoritative state: run the full runtime cleanup AND tell every connected
   * renderer to drop the workspace's notification history.
   *
   * Every workspace-removal path goes through here so the two can no longer
   * drift apart — the reason syncWorktreesImpl used to clear only the replay
   * buffer while direct deletion cleared sessions, timers and alerts too.
   *
   * Call it only AFTER `store.mutate` resolves. A mutation refused or thrown
   * before commit leaves the workspace in place, and a renderer that had
   * already purged its history could never recover it. Failures that happen
   * after the commit (disk cleanup, a git refresh) do not retract the removal.
   *
   * The descriptor must be captured BEFORE the mutation: afterwards the
   * workspace is gone from state and its owning profile is unresolvable, which
   * is exactly why `profileId` travels in the event payload.
   *
   * Returns the same "sessions fully exited" promise cleanupWorkspaceRuntimeState
   * does, so callers keep their existing await / fire-and-forget semantics.
   */
  function finalizeWorkspaceRemoval(workspace: Pick<WorkspaceState, "id" | "profileId">): Promise<void> {
    const sessionsExited = cleanupWorkspaceRuntimeState(workspace.id);
    void late.operations.removeForWorkspace(workspace.id);
    void removeReviewProjectSkills(userDataPath, workspace.id);
    if (!getState().workspaces.some((item) => item.id === workspace.id))
      void removeAgentData(workspace.profileId || "default", workspace.id);
    emitNotificationTargetRemoved({
      target: "workspace",
      workspaceId: workspace.id,
      profileId: workspace.profileId || "default",
    });
    return sessionsExited;
  }
  /**
   * Single typed emit site for the notification-lifecycle event, so every
   * removal path produces the same shape. Receivers validate at their own
   * transport boundary.
   */
  function emitNotificationTargetRemoved(event: NotificationTargetRemoved): void {
    shared.events.emit(NOTIFICATION_TARGET_REMOVED_CHANNEL, event);
  }
  /**
   * Drop workspaces whose `cwd` no longer exists on disk. Covers the orphan
   * case: user nuked the worktree externally (or a previous deleteFromDisk
   * left only stragglers behind), and the sidebar entry is now useless —
   * nothing in the workspace can be activated when its working directory
   * is gone. `syncWorktrees` already handles this for `notes: "Worktree of"`
   * children; this function extends the same hygiene to task-agent
   * workspaces and any other top-level entry whose cwd has gone missing.
   *
   * Skipped: inbox-only kinds (azure / github) and virtual Jira inbox / board
   * workspaces, whose cwd is display metadata and need not exist on disk;
   * workspaces with no cwd at all; paths currently being deleted by another
   * flow; and any workspace referenced by `_recoveryCandidates` (the user
   * gets the recovery dialog first; resolveTaskRecovery clears the candidate,
   * after which the next prune pass removes it).
   */
  async function pruneOrphanedWorkspaces(): Promise<number> {
    const state = getState();
    const recoveryIds = new Set(shared._recoveryCandidates.map((c) => c.workspaceId));
    const toRemove: WorkspaceState[] = [];
    const missingAutomations = new Set<string>();
    for (const ws of state.workspaces) {
      if (!ws.cwd) continue;
      if (isProviderInboxKind(ws.kind) || ws.kind === "jira" || ws.kind === "jira-board") continue;
      if (recoveryIds.has(ws.id)) continue;
      const resolvedCwd = path.resolve(ws.cwd);
      if (shared.pendingWorktreeDeletions.has(resolvedCwd)) continue;
      try {
        await access(ws.cwd);
      } catch {
        if (ws.kind === "automation") missingAutomations.add(ws.id);
        else toRemove.push(ws);
      }
    }
    if (toRemove.length === 0 && missingAutomations.size === 0) return 0;
    const removeIds = new Set(toRemove.map((w) => w.id));
    const affectedAutomations = new Set(missingAutomations);
    for (const workspace of getState().workspaces)
      if (workspace.kind === "automation" && removeIds.has(workspace.automation?.parentWorkspaceId || ""))
        affectedAutomations.add(workspace.id);
    await store.mutate((draft: AppState) => {
      removeWorkspacesFromDraft(draft, removeIds);
      for (const ws of draft.workspaces) {
        if (
          ws.kind === "automation" &&
          ws.automation &&
          missingAutomations.has(ws.id) &&
          !removeIds.has(ws.automation.parentWorkspaceId)
        ) {
          ws.automation.enabled = false;
          ws.automation.enabledAt = null;
          ws.automation.disabledReason = "cwd-missing";
          ws.automation.updatedAt = new Date(
            Math.max(Date.now(), (Date.parse(ws.automation.updatedAt) || 0) + 1),
          ).toISOString();
        }
      }
    });
    for (const workspaceId of affectedAutomations)
      await late.stopAutomationRuns(workspaceId).catch((error) => late.reportAutomationError(workspaceId, error));
    if (affectedAutomations.size)
      await shared.automationScheduler.refresh().catch((error) => late.reportAutomationError("scheduler", error));
    for (const ws of toRemove) {
      if (ws.kind === "task" && ws.task?.taskId) {
        try {
          late.taskRunner.stopTask(ws.id);
        } catch {
          /* best-effort; task may already be stopped */
        }
      }
      // Krok 2: same runtime-state cleanup as deleteWorkspace, plus the
      // notification-removal event. Discarded (not awaited) — matches this
      // function's original fire-and-forget behavior, per
      // cleanupWorkspaceRuntimeState's own doc comment.
      void finalizeWorkspaceRemoval(ws);
    }
    log.info("pruneOrphanedWorkspaces removed orphans", {
      count: toRemove.length,
      removed: toRemove.map((w) => ({ id: w.id, name: w.name, cwd: w.cwd, kind: w.kind })),
    });
    late.ensureVisibleSession();
    broadcastState();
    return toRemove.length;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function resolveDeleteRefreshTargets(deletedWorkspace: any, allWorkspaces: any[]): string[] {
    const targets = new Set<string>();

    // Explicit parentWorkspaceId fields
    for (const id of [
      deletedWorkspace.review?.parentWorkspaceId,
      deletedWorkspace.quickfix?.parentWorkspaceId,
      deletedWorkspace.task?.parentWorkspaceId,
    ]) {
      if (id) targets.add(id);
    }

    // Legacy "Worktree of <name>" — find the workspace with the same name in the same profile
    const notes = String(deletedWorkspace.notes || "");
    if (notes.startsWith("Worktree of ")) {
      const parentName = notes.slice("Worktree of ".length);
      const profileId = deletedWorkspace.profileId || "default";
      const parent = allWorkspaces.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (w: any) => w.name === parentName && (w.profileId || "default") === profileId,
      );
      if (parent) targets.add(parent.id);
    }

    // Workspaces sharing the same parent git repo (same cwd as the derived gitCwd)
    const cacheRepoPath = deletedWorkspace.review?.checkout?.cacheRepoPath || "";
    const taskWorktreeBase = deletedWorkspace.task?.worktreeBase || "";
    const mainWorktreePath = deletedWorkspace.cwd ? path.resolve(deletedWorkspace.cwd, "..", "..", "..") : "";
    const deletedGitCwd = cacheRepoPath || taskWorktreeBase || mainWorktreePath;
    if (deletedGitCwd) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const ws of allWorkspaces as any[]) {
        if (!ws.cwd || isProviderInboxKind(ws.kind)) continue;
        if (path.resolve(String(ws.cwd)) === deletedGitCwd) targets.add(ws.id);
      }
    }

    // Filter to IDs that actually exist in the current workspace list
    const existingIds = new Set(allWorkspaces.map((w: any) => w.id)); // eslint-disable-line @typescript-eslint/no-explicit-any
    return [...targets].filter((id) => existingIds.has(id));
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function resolveManagedDeletePath(workspace: any, requestedPath: string): string | null {
    if (!requestedPath || !path.isAbsolute(requestedPath)) return null;
    const res = (p: unknown) => path.resolve(String(p || "").trim());

    // Review managed-worktree
    if (workspace.review?.checkout?.mode === "managed-worktree" && workspace.review.checkout.rootPath) {
      if (requestedPath === res(workspace.review.checkout.rootPath)) return requestedPath;
    }

    // Quickfix — cwd is the managed checkout directory (quickfix.rootPath is not persisted)
    if (workspace.quickfix && workspace.cwd) {
      if (requestedPath === res(workspace.cwd)) return requestedPath;
    }

    // Task worktree: only the task's own checkout is managed. worktreeBase is
    // the parent repo and must never be deleted by workspace cleanup.
    if (workspace.task && workspace.task.worktreeBase && workspace.cwd) {
      const base = res(workspace.task.worktreeBase);
      const cwd = res(workspace.cwd);
      const underBase = cwd === base || cwd.startsWith(base + path.sep);
      if (underBase && requestedPath === cwd) {
        return requestedPath;
      }
    }

    // Legacy "Worktree of ..." — cwd is always inside .strideterm/tree/
    if ((workspace.notes || "").startsWith("Worktree of ") && workspace.cwd) {
      const cwd = res(workspace.cwd);
      if (requestedPath === cwd && cwd.includes(`.strideterm${path.sep}tree${path.sep}`)) return requestedPath;
    }

    return null;
  }
  /**
   * Delete a workspace's on-disk worktree, called from deleteWorkspace when
   * `options.deleteFromDisk` is set. Validates `requestedPath` is actually a
   * path this workspace manages (resolveManagedDeletePath), waits for its
   * PTY sessions to fully exit (Windows file-handle release probe), removes
   * the directory (rmPath, falling back to `git worktree remove --force`),
   * and arms a background retry on failure. Returns "" on success, or a
   * user-facing error string.
   */
  async function deleteWorkspaceFromDisk(
    workspace: WorkspaceState,
    workspaceId: string,
    requestedPath: string,
    sessionsExited: Promise<void> | null,
    cleanupRoot = "",
    cleanupExpected?: { provider: ReviewProviderId; parentWorkspaceId: string; connectionId: string; prKey: string },
  ): Promise<string> {
    const diskPath = resolveManagedDeletePath(workspace, requestedPath) ?? "";
    if (!diskPath) {
      return `Refused to delete unmanaged workspace path: ${requestedPath || "(empty)"}`;
    }
    let diskDeleteError = "";
    if (diskPath && path.isAbsolute(diskPath)) {
      shared.pendingWorktreeDeletions.add(diskPath);
      // Krok 6: a fresh delete on this exact path supersedes any armed
      // background retry — cancel it and take the synchronous path.
      cancelBackgroundDeleteRetry(diskPath);
      const tDelete0 = Date.now();
      log.debug("deleteWorkspace: starting disk delete", {
        workspaceId,
        workspaceName: workspace.name,
        diskPath,
        kind: workspace.kind,
        isReview: !!workspace.review,
        isTask: !!workspace.task,
        isQuickfix: !!workspace.quickfix,
      });
      // Resolve the git cwd up front (depends only on the workspace) so the
      // catch branch can prune / arm a background retry after a failure.
      const cacheRepoPath = workspace.review?.checkout?.cacheRepoPath || "";
      const taskWorktreeBase = workspace.task?.worktreeBase || "";
      const mainWorktreePath = workspace.cwd ? path.resolve(workspace.cwd, "..", "..", "..") : "";
      const gitCwd = cacheRepoPath || taskWorktreeBase || mainWorktreePath;
      try {
        const tWait0 = Date.now();
        await sessionsExited;
        if (cleanupRoot) {
          if (!cleanupExpected) throw new Error("Cleanup ownership metadata is missing.");
          await assertCleanupPath(workspace, diskPath, cleanupRoot, cleanupExpected, false);
        }
        log.debug("deleteWorkspace: PTY sessions exited", {
          workspaceId,
          waitMs: Date.now() - tWait0,
        });
        // On Windows, agent children (claude.exe, codex.exe, …) spawned by
        // the killed PTY shell may outlive their parent for hundreds of
        // milliseconds while still holding file handles inside the
        // worktree. fs/rd will fail with EBUSY/EPERM until those handles
        // are released. We don't taskkill the tree (too brutal — risks
        // truncated agent state), instead we wait by probing: try to
        // rename diskPath onto itself; on Windows this fails while any
        // handle is open and succeeds once they're all released. Cap the
        // wait at 5s; if it still locks, rmPath's own retry loop will
        // either eventually succeed or the git fallback will run.
        if (process.platform === "win32") {
          const tProbe0 = Date.now();
          // Krok 1: ENOENT short-circuits instead of spinning the full
          // timeout on an already-gone directory.
          const probe = await waitForHandleRelease(diskPath, { renameImpl: rename });
          log.debug("deleteWorkspace: handle-release probe finished", {
            workspaceId,
            diskPath,
            probeMs: Date.now() - tProbe0,
            released: probe.released,
            reason: probe.reason,
          });
        }

        log.debug("deleteWorkspace: resolved git cwd", { workspaceId, gitCwd, cacheRepoPath, taskWorktreeBase });
        // Fast path: nuke the directory at the filesystem level, then ask
        // git to prune stale metadata. `git worktree remove --force` walks
        // the tree itself with per-file stat calls — markedly slower than
        // platform-native `rd /s /q` (Windows) or fs.rm (POSIX) when the
        // worktree has a fat node_modules / build dir. The previous order
        // (git first, fs fallback) made every successful delete take the
        // slow path. Only fall back to `git worktree remove --force` if
        // rmPath couldn't finish (e.g. locked files held by AV).
        let rmFailed = false;
        let rmErr: unknown = null;
        const tRm0 = Date.now();
        try {
          if (cleanupRoot) {
            if (!cleanupExpected) throw new Error("Cleanup ownership metadata is missing.");
            await assertCleanupPath(workspace, diskPath, cleanupRoot, cleanupExpected, false);
          }
          await rmPath(diskPath);
          log.debug("deleteWorkspace: rmPath succeeded", { workspaceId, diskPath, ms: Date.now() - tRm0 });
        } catch (err) {
          rmFailed = true;
          rmErr = err;
          log.debug("deleteWorkspace: rmPath failed, trying git worktree remove --force", {
            workspaceId,
            diskPath,
            ms: Date.now() - tRm0,
            err: (err as Error)?.message?.slice(0, 200),
          });
        }
        if (gitCwd) {
          let gitFallbackErr: unknown = null;
          if (rmFailed) {
            const tGit0 = Date.now();
            try {
              if (cleanupRoot) {
                if (!cleanupExpected) throw new Error("Cleanup ownership metadata is missing.");
                await assertCleanupPath(workspace, diskPath, cleanupRoot, cleanupExpected, false);
              }
              await execFileTextImpl("git", ["worktree", "remove", "--force", diskPath], { cwd: gitCwd });
              log.debug("deleteWorkspace: git worktree remove --force succeeded", {
                workspaceId,
                diskPath,
                ms: Date.now() - tGit0,
              });
            } catch (err) {
              gitFallbackErr = err;
              log.warn("deleteWorkspace: git worktree remove --force also failed", {
                workspaceId,
                diskPath,
                ms: Date.now() - tGit0,
                err: (err as Error)?.message?.slice(0, 200),
                rmErr: (rmErr as Error)?.message?.slice(0, 200),
              });
            }
          }
          // Prune the .git/worktrees admin entry. Doesn't need to block
          // the response — it's just metadata cleanup.
          execFileTextImpl("git", ["worktree", "prune"], { cwd: gitCwd }).catch(() => {});
          if (rmFailed && gitFallbackErr) {
            const rmMsg = errorMessage(rmErr).slice(0, 200);
            const gitMsg = errorMessage(gitFallbackErr).slice(0, 200);
            throw new Error(`Failed to remove ${diskPath}: rm: ${rmMsg}; git: ${gitMsg}`);
          }
        } else if (rmFailed) {
          // No git cwd to prune from — surface the rm failure.
          throw new Error(`Failed to remove ${diskPath}`);
        }
        log.debug("deleteWorkspace: disk delete complete", {
          workspaceId,
          diskPath,
          totalMs: Date.now() - tDelete0,
          rmFailed,
        });
      } catch (err) {
        diskDeleteError = `Could not delete ${diskPath}: ${errorMessage(err)}`;
        log.warn("workspace disk delete failed", { diskPath, err: diskDeleteError });
        // Krok 6: the foreground attempt gave up (likely a lock held by an
        // orphaned agent child / AV). Keep the path held in
        // pendingWorktreeDeletions and retry in the background with backoff
        // (10s/30s/60s/120s); the retry owns the eventual release.
        if (cleanupRoot) shared.pendingWorktreeDeletions.delete(diskPath);
        else scheduleBackgroundDeleteRetry(diskPath, gitCwd);
      } finally {
        // On success no retry was armed → release the hold now. On failure
        // the background retry holds it until it succeeds or exhausts.
        if (!backgroundDeleteRetries.has(diskPath)) shared.pendingWorktreeDeletions.delete(diskPath);
      }
    }
    return diskDeleteError;
  }

  function stopRetries(): void {
    // Krok 6: cancel any armed background disk-delete retries. They're
    // unref()'d so they can't hold the process open, but clear them anyway so
    // a retry can't fire mid-shutdown.
    for (const { timer } of backgroundDeleteRetries.values()) clearTimeout(timer);
    backgroundDeleteRetries.clear();
  }

  return {
    removeWorkspacesFromDraft,
    finalizeWorkspaceRemoval,
    pruneOrphanedWorkspaces,
    emitNotificationTargetRemoved,
    removeAgentData,
    stopRetries,
    api: {
      // Exposed for tests and explicit maintenance flows. Removes workspaces
      // whose cwd no longer exists on disk and rewires per-window activeWorkspaceId
      // to a sibling in the same profile.
      async pruneOrphanedWorkspaces(): Promise<number> {
        return pruneOrphanedWorkspaces();
      },
      async deleteWorkspace(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        workspaceId: any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        options: any = {},
        windowId?: string,
        internal?: { profileId: string; parentId: string; assertGrant: () => void },
      ) {
        const state = getState();
        const workspace = findWorkspace(state, workspaceId);
        const deletedScratchpadId = (state.scratchpads || []).some((item) => item.workspaceId === String(workspaceId))
          ? String(workspaceId)
          : "";
        // Cross-profile delete is data loss in another profile. Refuse it.
        const assertInternalScope = (current: AppState) => {
          if (!internal) return;
          internal.assertGrant();
          const parent = current.workspaces.find((item) => item.id === internal.parentId);
          const target = current.workspaces.find((item) => item.id === workspaceId);
          if (
            !current.profiles.some((profile) => profile.id === internal.profileId) ||
            !parent ||
            parent.internalMcpEnabled !== true ||
            (parent.profileId || "default") !== internal.profileId ||
            target?.kind !== "automation" ||
            (target.profileId || "default") !== internal.profileId ||
            target.automation?.parentWorkspaceId !== internal.parentId
          )
            throw new Error("Automation is outside the agent grant");
        };
        if (internal) assertInternalScope(state);
        else assertWorkspaceInViewerProfile(String(workspaceId), windowId);
        if (options.cleanupRoot && workspace) {
          const cleanupPath = path.resolve(
            String(options.diskPath || workspace.review?.checkout?.rootPath || "").trim(),
          );
          const expected = options.cleanupExpected as
            | {
                provider: ReviewProviderId;
                parentWorkspaceId: string;
                connectionId: string;
                prKey: string;
                profileId: string;
              }
            | undefined;
          if (!expected) throw new Error("Cleanup ownership metadata is missing.");
          await assertCleanupPath(workspace, cleanupPath, path.resolve(String(options.cleanupRoot)), expected);
          // The profile the cleanup was authorized for — not the caller's current
          // one, which is free to change while a background cleanup runs.
          if ((workspace.profileId || "default") !== expected.profileId) {
            throw new Error("Workspace was moved to another profile before deletion.");
          }
        }

        const activeCompanionSource = findActiveCompanionSource(state, String(workspaceId));
        if (activeCompanionSource) {
          const roleLabel =
            COMPANION_ROLE_DISPLAY_NAMES[
              activeCompanionSource.task.companionRole as keyof typeof COMPANION_ROLE_DISPLAY_NAMES
            ] || "Companion";
          throw new Error(
            `Cannot delete: the Primary conversation is currently shown in the ${roleLabel} loop "${formatWorkspaceDisplayName(activeCompanionSource)}". Finish or delete that companion task first.`,
          );
        }
        // Inactive companion loops attached to this workspace are allowed to
        // outlive it, but must be told their Primary is gone — captured before
        // the deletion mutate, flagged after it.
        const orphanedCompanionIds = findAttachedCompanionsFor(state, String(workspaceId)).map((ws) => ws.id as string);

        // For task workspaces, mark (profile, cwd) as "being deleted" so a
        // parallel createTaskWorkspace in the SAME profile over the same
        // directory refuses with a clear "previous task still cleaning up"
        // message instead of racing into a half-broken duplicate. The flag is
        // held in a finally block all the way through sessions.removeWorkspaceSessions
        // — releasing it earlier would leak file handles to a fresh task agent
        // because the old worker/judge PTY processes outlive store.mutate.
        const taskProfileId = workspace?.kind === "task" ? workspace.profileId || "default" : "";
        const pendingKey =
          workspace?.kind === "task" && workspace.cwd
            ? pendingTaskKey(taskProfileId, normalizeTaskCwd(workspace.cwd))
            : "";
        if (pendingKey) shared.pendingTaskWorkspaceDeletions.add(pendingKey);

        // Krok 5: remember the task-file target now — after store.mutate the
        // workspace is gone from state, but this local ref survives. cleanupTaskFiles
        // is deferred to the finally block, run only AFTER the worker/judge PTYs
        // have exited, so we don't race the still-running agent (re-created files /
        // EBUSY on Windows).
        const taskCleanup =
          workspace?.kind === "task" && workspace.task?.taskId && workspace.cwd
            ? { cwd: workspace.cwd, taskId: workspace.task.taskId }
            : null;

        // Holds the session-removal promise across the try/finally. For task
        // workspaces, the finally awaits it before releasing the pending flag,
        // so the cwd stays locked until OS-level file handles are released.
        let sessionsExited: Promise<void> | null = null;

        try {
          // stopTask is synchronous (just flips state) and stays before mutate. A
          // throw here used to skip store.mutate entirely, leaving the workspace
          // stuck in state with no way to remove it short of restarting the app —
          // and blocking every future task workspace at the same cwd. Catch and
          // log so state is always cleared.
          if (
            workspace?.kind === "automation" ||
            getState().workspaces.some(
              (child) => child.kind === "automation" && child.automation?.parentWorkspaceId === workspaceId,
            )
          ) {
            await store.mutate((draft: AppState) => {
              assertInternalScope(draft);
              for (const child of draft.workspaces) {
                if (child.kind !== "automation" || !child.automation) continue;
                if (child.id !== workspaceId && child.automation.parentWorkspaceId !== workspaceId) continue;
                child.automation.enabled = false;
                child.automation.enabledAt = null;
                child.automation.disabledReason = child.id === workspaceId ? "user" : "parent-removed";
                child.automation.updatedAt = new Date(
                  Math.max(Date.now(), (Date.parse(child.automation.updatedAt) || 0) + 1),
                ).toISOString();
              }
            });
            await shared.automationScheduler.refresh();
          }
          if (workspace?.kind === "automation") await late.stopAutomationRuns(String(workspaceId));
          for (const child of getState().workspaces) {
            if (child.kind === "automation" && child.automation?.parentWorkspaceId === workspaceId)
              await late.stopAutomationRuns(child.id);
          }
          if (taskCleanup) {
            try {
              late.taskRunner.stopTask(workspaceId);
            } catch (err) {
              log.warn("deleteWorkspace: stopTask failed, continuing with state cleanup", {
                workspaceId,
                err: (err as Error)?.message,
              });
            }
          }

          await store.mutate((draft: AppState) => {
            assertInternalScope(draft);
            const ws = draft.workspaces.find((item) => item.id === workspaceId);
            draft.workspaces = draft.workspaces.filter((item) => item.id !== workspaceId);
            for (const child of draft.workspaces) {
              if (
                child.kind === "automation" &&
                child.automation &&
                child.automation.parentWorkspaceId === workspaceId
              ) {
                child.automation.enabled = false;
                child.automation.enabledAt = null;
                child.automation.disabledReason = "parent-removed";
              }
            }
            if (deletedScratchpadId) {
              draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== deletedScratchpadId);
            }
            // Members of a deleted group become ungrouped roots; they are never deleted with it.
            if (ws?.kind === "group") {
              for (const member of draft.workspaces) {
                if (member.groupId === workspaceId) delete member.groupId;
              }
            }
            if (draft.activeWorkspaceId === workspaceId) {
              // Pick next-best in same profile
              const profileId = ws ? ws.profileId || "default" : "default";
              const sibling = draft.workspaces.find(
                (w) => w.kind !== "group" && (w.profileId || "default") === profileId,
              );
              draft.activeWorkspaceId = sibling?.id || draft.workspaces.find((w) => w.kind !== "group")?.id || "";
            }
            // Clear workspace from all window slots
            for (const slot of draft.windowSlots || []) {
              if (slot.activeWorkspaceId === workspaceId) {
                const profileId = slot.profileId;
                const sibling = draft.workspaces.find(
                  (w) => w.kind !== "group" && (w.profileId || "default") === profileId,
                );
                slot.activeWorkspaceId = sibling?.id || "";
              }
            }
            // Clear workspace from per-profile grids and restore references
            for (const profile of draft.profiles) {
              if (profile.lastActiveWorkspaceId === workspaceId) {
                profile.lastActiveWorkspaceId = undefined;
                profile.lastActiveSessionId = undefined;
              } else if (profile.lastActiveSessionId?.startsWith(`${workspaceId}:`)) {
                profile.lastActiveSessionId = undefined;
              }
              if (!profile.workspaceGrid) continue;
              const ids = profile.workspaceGrid.cellWorkspaceIds;
              for (let i = 0; i < ids.length; i++) {
                if (ids[i] === workspaceId) ids[i] = null;
              }
              if (ids.every((id) => id === null)) profile.workspaceGrid = null;
            }
            // Clear from deprecated global grid
            if (draft.workspaceGrid) {
              const ids = draft.workspaceGrid.cellWorkspaceIds;
              for (let i = 0; i < ids.length; i++) {
                if (ids[i] === workspaceId) ids[i] = null;
              }
              if (ids.every((id) => id === null)) draft.workspaceGrid = null;
            }
          });

          for (const companionId of orphanedCompanionIds) {
            late.taskRunner.markAttachedSourceMissing(companionId);
          }

          sessionsExited = finalizeWorkspaceRemoval({
            id: String(workspaceId),
            profileId: workspace?.profileId || "default",
          });
          for (const sessionId of [...late.sessionSignals.keys()]) {
            if (sessionId.startsWith(`${workspaceId}:`)) {
              clearActivityFade(sessionId);
              retireSession(sessionId);
            }
          }
          late.ensureVisibleSession();
          broadcastState();

          // Delete worktree files from disk if requested
          let diskDeleteError = "";
          if (options.deleteFromDisk && workspace) {
            const primaryPath =
              workspace.review?.checkout?.rootPath || workspace.cwd || workspace.quickfix?.rootPath || "";
            const requestedPath = path.resolve(String(options.diskPath || primaryPath || "").trim());
            if (typeof options.removeGitHubReviewFiles === "function") {
              try {
                await sessionsExited;
                await options.removeGitHubReviewFiles();
              } catch (error) {
                diskDeleteError = errorMessage(error);
              }
            } else {
              diskDeleteError = await deleteWorkspaceFromDisk(
                workspace,
                String(workspaceId),
                requestedPath,
                sessionsExited,
                String(options.cleanupRoot || ""),
                options.cleanupExpected,
              );
            }
          }

          const refreshTargets = resolveDeleteRefreshTargets(workspace, getState().workspaces);
          if (options.skipGitRefresh === true) {
            // Batch cleanup performs one consolidated refresh after its sequential deletes.
          } else if (refreshTargets.length > 0) {
            for (const targetId of refreshTargets) {
              git.invalidateSnapshotCache?.(targetId);
              await refreshGit(targetId);
            }
          } else {
            await refreshGit(null, { useCache: true });
          }
          late.ensureVisibleSession();
          broadcastState();
          syncTreeDirWatchers(); // 6b: remove watcher for deleted parent's tree dir
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const result: any = getPayload();
          if (diskDeleteError) {
            result.deleteWorkspaceError = diskDeleteError;
          }
          return result;
        } finally {
          // Release the pending-delete flag only after the OS has finished
          // tearing down the worker/judge PTY processes. Without the await,
          // a fresh task at the same cwd could acquire it before claude.exe
          // / codex.exe released their file handles — exactly the symptom
          // the guard exists to prevent.
          if (sessionsExited) {
            try {
              await sessionsExited;
            } catch {
              // Session-removal failure shouldn't keep the cwd locked
              // forever; the workspace is already gone from state, so
              // releasing the flag is the safer choice (user can retry).
            }
          }
          // Krok 5: now the agents are gone — safe to remove their task files.
          // Best-effort; a failure here must not break the (already-completed)
          // delete. Runs in finally so it still happens if store.mutate threw,
          // matching the previous pre-mutate placement's "always runs" semantics.
          if (taskCleanup) {
            try {
              await late.taskRunner.cleanupTaskFiles(taskCleanup.cwd, taskCleanup.taskId);
            } catch (err) {
              log.warn("deleteWorkspace: cleanupTaskFiles failed", {
                workspaceId,
                err: (err as Error)?.message,
              });
            }
          }
          if (workspace?.kind === "automation" && !findWorkspace(getState(), String(workspaceId))) {
            try {
              await late.automationJournal.remove(String(workspaceId));
              if (workspace.cwd)
                await rm(path.join(workspace.cwd, ".strideterm", "automations", String(workspaceId)), {
                  recursive: true,
                  force: true,
                });
              await syncJiraPolling();
            } catch (error) {
              late.reportAutomationError(String(workspaceId), error);
            }
          }
          // Held the cwd locked across session teardown AND task-file cleanup, so
          // a fresh task at the same cwd can't appear until everything is gone.
          if (pendingKey) shared.pendingTaskWorkspaceDeletions.delete(pendingKey);
        }
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async deleteProject(projectId: any, options: any = {}, windowId?: string) {
        return this.deleteWorkspace(projectId, options, windowId);
      },
    },
  };
}
