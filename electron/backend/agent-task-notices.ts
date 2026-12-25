import { writeFile } from "node:fs/promises";
import path from "node:path";
import { TASK_LOG_FILE, taskDir } from "./agent-task-utils.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import { log, sessionIdFor } from "./agent-task-runner-support.js";
import type { TaskWorkspaceState } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

/**
 * Stop the Worker's current activity when the task ends (completed or failed).
 *
 * Sends Ctrl+C to interrupt, then a clear stop message. The conversation
 * context is preserved so the user can still ask the Worker questions
 * about what it did. Background/scheduled tasks are prevented by
 * CLAUDE_CODE_DISABLE_BACKGROUND_TASKS env var set at session startup.
 */
export function _notifyWorkerTaskEnded(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  kind: "completed" | "failed",
): void {
  if (!this._writeToSession) return;
  const operation = this._captureTaskOperation(workspace, `worker-task-${kind}-notice`, {
    // Best-effort courtesy to a task that has already ended: any refusal
    // (Resume, the user typing into the Worker) makes it moot, and a task in
    // a terminal state has nothing left to be stranded.
    expectedRefusal: { reason: "task-already-ended" },
  });
  const expectedState = new Set([kind]);
  const workerSessionId = sessionIdFor(workspace, "worker");
  if (!this._currentTaskOperation(operation, expectedState)) return;

  const reason =
    kind === "completed"
      ? "The Judge has approved your work. The task is complete."
      : "The task runner has stopped (max rounds or error).";
  const message = `\nThe task has ended: ${reason} Do not start new work or continue the previous task. Wait for the user.`;
  // The user is working in the Worker panel: no Ctrl+C under their hands —
  // the notice goes in like any other runner write, once they are done.
  if (this._politeWaitReason(workerSessionId) !== null) {
    void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
    return;
  }

  log.info("sending stop signal to Worker", { workspaceId: workspace.id, kind });

  // 1. Ctrl+C to interrupt any running tool/command
  this._writeToSession(workerSessionId, "\x03");

  // 2. After pause (agent needs time to cancel and return to prompt), write the stop message
  setTimeout(() => {
    if (!this._currentTaskOperation(operation, expectedState)) return;
    if (this._politeWaitReason(workerSessionId) !== null) {
      void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
      return;
    }
    const inputMark = this._sessionActivity.get(workerSessionId)?.lastInputAt ?? 0;
    this._writeToSession!(workerSessionId, message);
    // Send Enter separately after text is written (same pattern as _injectPrompt)
    setTimeout(() => {
      if (!this._currentTaskOperation(operation, expectedState)) return;
      // The user typed into our half-written notice, or a dialog came up
      // that the Enter would answer: start over politely.
      if (this._userTypedSince(workerSessionId, inputMark) || this._screenNotAtPrompt(workerSessionId)) {
        this._activityFor(workerSessionId).pending = true;
        log.info("task injection restarted: the user typed during the runner's write", {
          sessionId: workerSessionId,
          restarts: 1,
          ...this._politeLogContext(workerSessionId),
        });
        void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
        return;
      }
      this._writeToSession!(workerSessionId, "\r");
      log.debug("stop message sent to Worker", { workspaceId: workspace.id });
    }, 200);
  }, 2000);
}

export async function _deliverTaskEndedNoticePolitely(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  sessionId: string,
  message: string,
): Promise<void> {
  const current = this._findTaskWorkspace(workspace.id);
  if (!current) return;
  const generation = this._beginSessionInjection(sessionId, current);
  if (!generation) return;
  const strategy = this._resolveInjectionStrategy(sessionId, current);
  await this._writeAndSubmit(sessionId, message, strategy, generation, generation.signal);
  if (this._isCurrentInjection(sessionId, generation)) {
    log.debug("stop message sent to Worker", { workspaceId: workspace.id });
  }
}

/**
 * Answer an on-screen dialog with Enter (Claude's rate-limit options, whose
 * default is "wait for the limit to reset") — the one deliberate exception
 * to the rule in _politeWaitReason. Only the user's hands have to be off
 * the keyboard (step a): the agent is not idle while the dialog is up, so
 * waiting for its turn to end would wait forever. A dialog the agent
 * reported, or an uncertain screen, still holds it back.
 */
export function _pressDialogEnter(this: AgentTaskRunner, workspace: TaskWorkspaceState, sessionId: string): void {
  if (!this._writeToSession) return;
  if (this._politeWaitReason(sessionId, { quietOnly: true }) === null) {
    this._writeToSession(sessionId, "\r");
    return;
  }
  const generation = this._beginSessionInjection(sessionId, workspace, true);
  if (!generation) return;
  void this._awaitPoliteWindow(sessionId, generation, { quietOnly: true }).then((ready) => {
    if (ready && this._isCurrentInjection(sessionId, generation)) {
      this._writeToSession!(sessionId, "\r", generation.signal);
    }
  });
}

export function _formatElapsed(this: AgentTaskRunner, ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Raise a user-visible alert for a task event.
 */
export function _raiseTaskAlert(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  kind: "completed" | "failed",
  reason?: string,
): void {
  if (!this._raiseAlert) return;
  const task = workspace.task;
  const rounds = task.currentRound || 0;
  const roundLabel = rounds ? `${rounds} round${rounds !== 1 ? "s" : ""}` : "";
  const endTime = task.finishedAt ? (task.finishedAt as unknown as number) : Date.now();
  const elapsedMs = task.startedAt
    ? Math.max(0, endTime - (task.startedAt as unknown as number) - (task.totalPausedMs || 0))
    : 0;
  const elapsedLabel = elapsedMs ? this._formatElapsed(elapsedMs) : "";
  const statsInfo = [roundLabel, elapsedLabel].filter(Boolean).join(", ");
  const base = reason ? `task-${kind}: ${reason}` : `task-${kind}`;
  const detail = statsInfo ? `${base} — ${statsInfo}` : base;
  // Task completed = normal urgency (you can check it later).
  // Task failed/crashed = urgent — otherwise a broken task sits silent
  // and defeats the point of running it unattended.
  const urgency = kind === "completed" ? "normal" : "urgent";
  log.info("raising task alert", { workspaceId: workspace.id, kind, detail, urgency });
  this._raiseAlert({
    projectId: workspace.id,
    panelId: task.workerPanelId,
    // Attached-aware: the alert must point at wherever the Primary
    // session actually lives, not always this task workspace's own id.
    sessionId: sessionIdFor(workspace, "worker"),
    title: formatWorkspaceDisplayName(workspace),
    kind: kind === "completed" ? "completed" : "waiting",
    tier: 1,
    urgency,
    detail,
  });
}

/**
 * Append a user-facing event to TASK_LOG.jsonl in the task directory.
 * This is NOT the system log (winston) — it's a human-readable audit trail
 * that the user can review in the Dashboard Files tab.
 *
 * Each line is a JSON object: { ts, event, round?, detail? }
 */
export async function _logTaskEvent(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  event: string,
  detail?: string,
): Promise<void> {
  const task = workspace?.task;
  if (!workspace?.cwd || !task?.taskId) return;

  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    event,
    round: task.currentRound || 0,
    ...(detail ? { detail } : {}),
  };

  const logPath = path.join(taskDir(workspace.cwd, task.taskId), TASK_LOG_FILE);
  try {
    await writeFile(logPath, JSON.stringify(entry) + "\n", { encoding: "utf8", flag: "a" });
  } catch (err: unknown) {
    log.debug("failed to write task event log", { logPath, err: (err as Error)?.message });
  }
}
