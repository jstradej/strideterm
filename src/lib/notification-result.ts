/** Use the latest event, since "finished" and "resolved" also include informational
 * messages and dismissed questions. Reviewing a result does not change its outcome. */
export function completedResultLabel(
  event: { kind?: string; reviewable?: boolean } | null | undefined,
  category?: string,
  meta?: {
    exitCode?: unknown;
    taskFailure?: unknown;
    kind?: unknown;
    automationOutcome?: unknown;
    automationFailure?: unknown;
  } | null,
): string | undefined {
  if (event?.kind !== "completed" || meta?.taskFailure || meta?.automationFailure || meta?.kind === "connection-error")
    return;
  if (meta?.exitCode != null && meta.exitCode !== 0) return;
  if (category === "operation") return "Operation completed";
  if (category === "automation" && meta?.automationOutcome === "succeeded") return "Automation succeeded";
  if (category !== "terminal" && category !== "task") return;
  if (meta?.exitCode === 0) return category === "task" ? "Task completed" : "Command succeeded";
  // Capture marks an agent Stop or a completed task as reviewable. Stop says
  // that the turn ended, without certifying what the agent did in that turn.
  if (event.reviewable === true) return category === "task" ? "Task completed" : "Agent turn completed";
}
