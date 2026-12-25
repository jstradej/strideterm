import { access, writeFile } from "node:fs/promises";
import { watch as fsWatch } from "node:fs";
import type { FSWatcher } from "node:fs";
import path from "node:path";
import { WORK_LOCK_FILE, taskDir } from "./agent-task-utils.js";
import { readCompanionVerdict, readVerdict, taskHasWorkerFile, validateCaptureFiles } from "./agent-task-files.js";
import type { TaskState } from "../shared/types/task.js";
import { log, TASK_ADVANCED_CHECKS, sessionIdFor } from "./agent-task-runner-support.js";
import type { TaskWorkspaceState, TaskOperationContext, TaskRound } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

export async function _startTaskDirWatcher(this: AgentTaskRunner, workspace: TaskWorkspaceState): Promise<void> {
  const workspaceId = workspace.id;
  if (this._taskDirWatchers.has(workspaceId)) return; // already watching
  const taskId = workspace.task.taskId;
  const cwd = workspace.cwd;
  const taskOperation = {
    ...this._captureTaskOperation(workspace, "task-dir-watcher-start", {
      // Started on every move into an active state; a task that left the
      // active states while the dir was probed simply needs no watcher.
      expectedRefusal: { reason: "task-left-active-state", checks: TASK_ADVANCED_CHECKS },
    }),
    sessionEpochs: {},
  };
  const dir = taskDir(workspace.cwd, workspace.task.taskId);
  try {
    await access(dir);
  } catch {
    return; // task dir not initialized — hooks + resume reconcile cover it
  }
  const currentWorkspace = this._currentTaskOperation(
    taskOperation,
    new Set(["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"]),
  );
  if (
    this._disposed ||
    !currentWorkspace ||
    currentWorkspace.task.taskId !== taskId ||
    currentWorkspace.cwd !== cwd ||
    this._taskDirWatchers.has(workspaceId)
  )
    return;

  let debounceTimer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let watcher: FSWatcher | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let closed = false;
  let watcherEntry: { close: () => void } | null = null;

  const isCurrent = (): boolean => {
    if (this._disposed || closed || !watcherEntry || this._taskDirWatchers.get(workspaceId) !== watcherEntry)
      return false;
    const current = this._findTaskWorkspace(workspaceId);
    return current?.task.taskId === taskId && current.cwd === cwd;
  };

  const reconcile = () => {
    if (!isCurrent()) return;
    const current = this._findTaskWorkspace(workspaceId);
    if (!current) return;
    const operation = this._captureTaskOperation(current, "task-dir-watcher-reconcile", {
      round: true,
      evaluationAttempt: current.task.mode === "attached",
      // A backstop for a hook that never comes. When the hook does come, the
      // step it drives advances the task during the grace window, and this
      // operation is refused — the normal outcome. A session or binding
      // change still warns: then the backstop is gone too.
      expectedRefusal: { reason: "hook-handled-first", checks: TASK_ADVANCED_CHECKS },
    });
    void this._reconcileFromWatcher(operation, armGrace, isCurrent);
  };

  const armGrace = (delayMs: number, fire: () => Promise<void>) => {
    if (!isCurrent()) return;
    if (graceTimer) return; // one grace window at a time
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!isCurrent()) return;
      void fire().catch((err: unknown) =>
        log.debug("watcher grace fire failed", { workspaceId, err: (err as Error)?.message }),
      );
    }, delayMs);
    if (typeof graceTimer.unref === "function") graceTimer.unref();
  };

  const onChange = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      reconcile();
    }, 500);
    if (typeof debounceTimer.unref === "function") debounceTimer.unref();
  };

  try {
    watcher = fsWatch(dir, { recursive: false }, () => onChange());
    if (typeof watcher.unref === "function") watcher.unref();
    watcher.on("error", (err: unknown) => {
      log.debug("task dir watcher error — falling back to poll", { workspaceId, err: (err as Error)?.message });
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      watcher = null;
      if (!closed && !pollTimer) {
        pollTimer = setInterval(onChange, this.limits.WATCH_POLL_INTERVAL_MS);
        if (typeof pollTimer.unref === "function") pollTimer.unref();
      }
    });
  } catch (err: unknown) {
    log.debug("fs.watch unavailable — polling task dir", { workspaceId, err: (err as Error)?.message });
    pollTimer = setInterval(onChange, this.limits.WATCH_POLL_INTERVAL_MS);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  watcherEntry = {
    close: () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
    },
  };
  this._taskDirWatchers.set(workspaceId, watcherEntry);
}

export function _stopTaskDirWatcher(this: AgentTaskRunner, workspaceId: string): void {
  const entry = this._taskDirWatchers.get(workspaceId);
  if (!entry) return;
  entry.close();
  this._taskDirWatchers.delete(workspaceId);
}

/**
 * Krok 8 — a watcher event fired. Re-verify disk and, if a hook-driven handler
 * should have run but didn't, arm a grace timer that fires the handler only if
 * the situation still holds after the grace (a hook may handle it first).
 */
export async function _reconcileFromWatcher(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  armGrace: (delayMs: number, fire: () => Promise<void>) => void,
  isCurrentWatcher: () => boolean,
): Promise<void> {
  let workspace = this._currentTaskOperation(operation);
  if (!workspace || !isCurrentWatcher()) return;
  const workspaceId = operation.workspaceId;
  let task = workspace.task;

  if (task.state === "judge-evaluating" && task.mode === "attached") {
    // Attached tasks use a completely different verdict schema/handler —
    // never let the standard verdictSchema/handleJudgeVerdict path near
    // them (it would misparse the companion verdict and, worse, could
    // send a "task ended" stop signal into the externally-owned Primary).
    const result = await readCompanionVerdict(workspace.cwd, task.taskId, this._companionVerdictExpectation(task), log);
    workspace = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
    if (!workspace || !isCurrentWatcher()) return;
    task = workspace.task;
    if (result.status !== "valid") return;
    // Per-evaluation marker, not lastRound.judgeVerdict: the same round is
    // evaluated again after a needs-input answer or a withheld completion,
    // and the chip still carries the previous evaluation's verdict — reading
    // that as "already processed" stranded the task in judge-evaluating
    // forever whenever the idle hook was the one that went missing.
    if (this._companionVerdictAlreadyHandled(task)) return;
    armGrace(this.limits.WATCH_VERDICT_GRACE_MS, async () => {
      const ws = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
      if (!ws || !isCurrentWatcher()) return;
      if (this._companionVerdictAlreadyHandled(ws.task)) return; // a hook handled it during the grace
      log.warn("watcher backstop: companion verdict on disk but no idle hook — handling", { workspaceId });
      void this._logTaskEvent(
        ws,
        "watcher-verdict",
        "Companion verdict detected by watcher (no idle hook) — handling it.",
      );
      await this._handleCompanionVerdict(ws, "watcher");
    });
    return;
  }

  if (task.state === "judge-evaluating") {
    const verdict = await readVerdict(workspace.cwd, task.taskId, log);
    workspace = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
    if (!workspace || !isCurrentWatcher()) return;
    task = workspace.task;
    if (verdict.reason === "Judge did not produce a verdict file.") return;
    const rounds = task.rounds as unknown as TaskRound[];
    const lastRound = rounds?.[rounds.length - 1];
    if (lastRound && lastRound.judgeVerdict) return; // already processed
    armGrace(this.limits.WATCH_VERDICT_GRACE_MS, async () => {
      let ws = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
      if (!ws || !isCurrentWatcher()) return;
      const r = ws.task.rounds as unknown as TaskRound[];
      const lr = r?.[r.length - 1];
      if (lr && lr.judgeVerdict) return; // a hook handled it during the grace
      const v = await readVerdict(ws.cwd, ws.task.taskId, log);
      ws = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
      if (!ws || !isCurrentWatcher()) return;
      if (v.reason === "Judge did not produce a verdict file.") return;
      log.warn("watcher backstop: verdict on disk but no judge hook — handling", { workspaceId });
      void this._logTaskEvent(ws, "watcher-verdict", "Verdict detected by watcher (no idle hook) — handling it.");
      await this._handleJudgeVerdict(ws, "watcher");
    });
    return;
  }

  if (task.state === "capturing-context") {
    // Same backstop idea as the verdict branch above: a lost/missed idle
    // hook during capture must not permanently strand the task (plan
    // §8.3). Only arm the grace once the files are ACTUALLY complete —
    // never let the watcher fire a premature nudge for a still-in-progress
    // capture.
    const validation = await validateCaptureFiles(workspace.cwd, task.taskId, {
      sinceIso: task.captureStartedAt || null,
    });
    workspace = this._currentTaskOperation(operation, new Set(["capturing-context"]));
    if (!workspace || !isCurrentWatcher()) return;
    if (!validation.ok) return;
    armGrace(this.limits.WATCH_VERDICT_GRACE_MS, async () => {
      let ws = this._currentTaskOperation(operation, new Set(["capturing-context"]));
      if (!ws || !isCurrentWatcher()) return;
      const revalidation = await validateCaptureFiles(ws.cwd, ws.task.taskId, {
        sinceIso: ws.task.captureStartedAt || null,
      });
      ws = this._currentTaskOperation(operation, new Set(["capturing-context"]));
      if (!ws || !isCurrentWatcher()) return;
      if (!revalidation.ok) return; // a hook already handled it during the grace
      log.warn("watcher backstop: capture files complete but no idle hook — handling", { workspaceId });
      void this._logTaskEvent(
        ws,
        "watcher-capture",
        "CONTEXT.md/HANDOFF.md complete detected by watcher (no idle hook) — handling it.",
      );
      await this._checkCaptureReadiness(ws, sessionIdFor(ws, "worker"));
    });
    return;
  }

  if (task.state === "running" && task.mode === "attached") {
    // Attached Primary hooks are the app's normal terminal hooks — this is
    // just a backstop for a missed one, same idea as the standard branch
    // below but routed to the companion round gate, never built-in checks.
    if (!(await this.isWorkerCompleted(workspaceId))) return;
    workspace = this._currentTaskOperation(operation, new Set(["running"]));
    if (!workspace || !isCurrentWatcher()) return;
    armGrace(this.limits.WATCH_WORKLOCK_GRACE_MS, async () => {
      let ws = this._currentTaskOperation(operation, new Set(["running"]));
      if (!ws || !isCurrentWatcher()) return;
      if (this._evaluating.has(workspaceId)) return;
      if (!(await this.isWorkerCompleted(workspaceId))) return;
      ws = this._currentTaskOperation(operation, new Set(["running"]));
      if (!ws || !isCurrentWatcher()) return;
      log.warn("watcher backstop: WORK_LOCK absent but no primary hook — evaluating", { workspaceId });
      void this._logTaskEvent(ws, "watcher-worklock", "WORK_LOCK absent (watcher, no idle hook) — evaluating.");
      await this._evaluateCompanionRound(ws);
    });
    return;
  }

  if (task.state === "running" && task.promptSent) {
    if (!(await this.isWorkerCompleted(workspaceId))) return;
    workspace = this._currentTaskOperation(operation, new Set(["running"]));
    if (!workspace || !workspace.task.promptSent || !isCurrentWatcher()) return;
    armGrace(this.limits.WATCH_WORKLOCK_GRACE_MS, async () => {
      let ws = this._currentTaskOperation(operation, new Set(["running"]));
      if (!ws || !isCurrentWatcher() || !ws.task.promptSent) return;
      if (this._evaluating.has(workspaceId)) return; // a hook started eval already
      if (!(await this.isWorkerCompleted(workspaceId))) return; // lock came back
      ws = this._currentTaskOperation(operation, new Set(["running"]));
      if (!ws || !isCurrentWatcher() || !ws.task.promptSent) return;
      log.warn("watcher backstop: WORK_LOCK absent but no worker hook — evaluating", { workspaceId });
      void this._logTaskEvent(ws, "watcher-worklock", "WORK_LOCK absent (watcher, no idle hook) — evaluating.");
      await this._evaluateWorker(ws);
    });
  }
}

/**
 * Whether the worker has signaled completion. WORK_LOCK is the single
 * authoritative bit: the worker is instructed to delete it ONLY when the
 * task is genuinely done. Used by the runtime confirmation timer to skip
 * setting a rate-limit hold when the silence is actually "task finished",
 * and by the in-runner override check that recovers from a hold that was
 * set on a false-positive match. File-system based — no in-memory cache,
 * since the worker writes to disk asynchronously and we want the live state.
 *
 * Requires the task dir itself to exist before we trust the WORK_LOCK
 * absence as a "done" signal. Otherwise a workspace whose cwd has never
 * been initialized (or a unit test pointing at a fake path) would always
 * look "completed" because the dir doesn't exist either.
 */
export async function isWorkerCompleted(this: AgentTaskRunner, workspaceId: string): Promise<boolean> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  const task = workspace.task;
  if (!task?.taskId) return false;
  const dir = taskDir(workspace.cwd, task.taskId);
  try {
    await access(dir);
  } catch {
    return false; // task dir missing => can't decide => stay safe
  }
  try {
    await access(path.join(dir, WORK_LOCK_FILE));
    return false; // lock present => worker still has work
  } catch {
    return true; // ENOENT => worker signaled done
  }
}

/**
 * Recreate WORK_LOCK before re-prompting the worker for another round.
 *
 * The protocol is: WORK_LOCK present == work remains; worker deletes it ONLY
 * when verification passes. Because the worker removed the file at the end of
 * the previous round, the runtime must put it back before the next round
 * starts — otherwise the worker reads an absent lock at round 2 start and
 * concludes the task is already done. Runtime-owned (not worker-owned) so the
 * "WORK_LOCK absent" check stays a meaningful completion signal.
 */
// Ensures task.useWorkerFile reflects what's on disk. Probes once per task
// lifetime — once we know the format we cache it on the task object so
// subsequent prompt builds in the same round trip skip the fs.access.
export async function _ensureFormatFlag(
  this: AgentTaskRunner,
  task: TaskState,
  workspace: TaskWorkspaceState,
): Promise<boolean> {
  if (task.useWorkerFile !== undefined) return task.useWorkerFile;
  return taskHasWorkerFile(workspace.cwd, task.taskId);
}

export async function _recreateWorkLock(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  context: string,
): Promise<boolean> {
  try {
    const dir = taskDir(workspace.cwd, workspace.task.taskId);
    await writeFile(
      path.join(dir, WORK_LOCK_FILE),
      "Work remains. Remove this file only when the task is complete and all verification steps pass.\n",
      "utf8",
    );
    log.debug("WORK_LOCK recreated", { workspaceId: workspace.id, context });
    return true;
  } catch (err: unknown) {
    log.warn("failed to recreate WORK_LOCK", {
      workspaceId: workspace.id,
      context,
      err: (err as Error)?.message,
    });
    return false;
  }
}

export function _clearWorkLockOverrideTimer(this: AgentTaskRunner, workspaceId: string): void {
  const timer = this._workLockOverrideTimers.get(workspaceId);
  if (!timer) return;
  clearTimeout(timer);
  this._workLockOverrideTimers.delete(workspaceId);
}

/**
 * Periodically poll WORK_LOCK for a workspace under a rate-limit hold so a
 * false-positive that survived all earlier checks doesn't permanently block
 * the judge. The single-shot override fired by onAgentIdle handles the
 * common case (worker hits idle, hook lands, override runs). The periodic
 * probe handles the long tail where no idle hook arrives between
 * "rate-limit confirmed" and "worker actually finished".
 *
 * Self-cancels on every tick when the hold has cleared or the task has
 * moved out of "running", so manual cleanup is only needed when the
 * lifecycle path doesn't trigger another probe tick first.
 */
export function _startPeriodicWorkLockProbe(this: AgentTaskRunner, workspaceId: string): void {
  this._stopPeriodicWorkLockProbe(workspaceId);
  const interval = setInterval(() => {
    const ws = this._findTaskWorkspace(workspaceId);
    if (!ws || !ws.task.rateLimitedUntil || ws.task.state !== "running") {
      this._stopPeriodicWorkLockProbe(workspaceId);
      return;
    }
    void this._performWorkLockOverrideCheck(workspaceId, sessionIdFor(ws, "worker"));
  }, this.limits.PERIODIC_WORK_LOCK_PROBE_MS);
  if (typeof interval.unref === "function") interval.unref();
  this._periodicWorkLockProbeTimers.set(workspaceId, interval);
}

export function _stopPeriodicWorkLockProbe(this: AgentTaskRunner, workspaceId: string): void {
  const t = this._periodicWorkLockProbeTimers.get(workspaceId);
  if (!t) return;
  clearInterval(t);
  this._periodicWorkLockProbeTimers.delete(workspaceId);
}

/**
 * Schedule a deferred WORK_LOCK check that, if the worker has signalled
 * completion, overrides the rate-limit hold and runs evaluation. The
 * 2 s delay both lets imminent state changes settle (resume timer firing,
 * user pause, etc.) and keeps tests stable — they assert sync state and
 * never wait long enough for the timer to fire.
 */
export function _scheduleWorkLockOverrideCheck(this: AgentTaskRunner, workspaceId: string, sessionId: string): void {
  if (this._workLockOverrideTimers.has(workspaceId)) return;
  const timer = setTimeout(() => {
    void this._performWorkLockOverrideCheck(workspaceId, sessionId);
  }, 2000);
  if (typeof timer.unref === "function") timer.unref();
  this._workLockOverrideTimers.set(workspaceId, timer);
}

export async function _performWorkLockOverrideCheck(
  this: AgentTaskRunner,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  this._workLockOverrideTimers.delete(workspaceId);
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return;
  const task = workspace.task;
  if (sessionId !== sessionIdFor(workspace, "worker")) return;
  const operation = this._captureTaskOperation(workspace, "work-lock-rate-limit-override", { round: true });
  // All of these must still hold for the override to be the right action;
  // otherwise the hold either already cleared, the task moved to a state
  // where evaluation isn't appropriate (paused/completed/failed), or the
  // worker is genuinely still working and will keep the lock around.
  if (!task.rateLimitedUntil) return;
  if (task.state !== "running") return;
  if (!(await this.isWorkerCompleted(workspaceId))) return;
  const fresh = this._currentTaskOperation(operation, new Set(["running"]));
  if (!fresh || !fresh.task.rateLimitedUntil) return;

  log.warn("rate-limit override: WORK_LOCK absent — worker signaled completion", {
    workspaceId,
    sessionId,
  });
  fresh.task.rateLimitedUntil = null;
  this._clearRateLimitResumeTimer(workspaceId, "worker");
  this._rateLimitCtx.delete(this._rlKey(workspaceId, "worker"));
  this._stopPeriodicWorkLockProbe(workspaceId);
  void this._logTaskEvent(
    fresh,
    "worker-rate-limit-overridden",
    "WORK_LOCK absent — worker signaled completion. Clearing rate-limit hold and starting evaluation.",
  );
  this._broadcastState!();

  try {
    if (!this._currentTaskOperation(operation, new Set(["running"]))) return;
    await this._evaluateWorker(fresh);
  } catch (err: unknown) {
    if (!this._currentTaskOperation(operation)) return;
    log.error("evaluateWorker error during rate-limit override", {
      workspaceId,
      err: (err as Error)?.message,
    });
  }
}
