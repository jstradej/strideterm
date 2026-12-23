import type { NotificationInboxSession } from "../stores/notifications.js";

export interface CompletedTask {
  taskId: string;
  state: string;
  verifiedHead?: string;
  startedAt?: string | number;
  finishedAt?: string | number;
  description?: string;
  companionFocus?: string;
  rounds?: {
    judgeReason?: string;
    checks?: { label: string; passed: boolean; exitCode?: number; outputTail?: string }[];
  }[];
  lastCompanionVerdict?: { reason?: string; verificationReview?: { evidenceReviewed?: string[] } };
}

export function completedTaskForAlert(
  session: NotificationInboxSession,
  tasks?: Record<string, unknown>,
): CompletedTask | null {
  if (session.category !== "task" || session.events[0]?.kind !== "completed") return null;
  const task = tasks?.[session.workspaceId] as CompletedTask | undefined;
  if (!task?.taskId || task.state !== "completed") return null;
  // A reset or retry reuses the task id. An older alert must never present the new run.
  const eventAt = Date.parse(session.latestAt);
  const started = typeof task.startedAt === "number" ? task.startedAt : Date.parse(task.startedAt || "");
  if (Number.isFinite(started) && started > eventAt) return null;
  return task;
}
