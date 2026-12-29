/**
 * Notification center state — session-grouped (Plan § 3.3.1).
 *
 * One "attention thread" per (workspaceId, panelId). Events fire over time
 * into that thread; the latest-kind determines the thread's current state.
 *
 * State machine (§ 3.3.3):
 *   waiting   — latest event is a live waiting alert, user hasn't acted
 *   finished  — latest event is a completed/exit alert, user hasn't ack'd
 *   resolved  — user clicked Jump / Dismiss, or backend cleared the alert
 *   snoozed   — (soft) user hit Snooze, thread hidden until snoozedUntil
 */

export type NotificationState = "waiting" | "finished" | "resolved" | "snoozed";
export type NotificationUrgency = "normal" | "urgent";
export type NotificationKind =
  "waiting" | "question" | "completed" | "subagent_done" | "info" | "review" | "error" | "warning" | string;

export interface NotificationEvent {
  id: string;
  title: string;
  body: string;
  details?: { rawError?: string; workspaceTitle?: string; path?: string };
  dedupeKey?: string;
  kind: NotificationKind;
  tier: number;
  urgency: NotificationUrgency;
  /**
   * When the event happened. For a backend attention alert this is the
   * alert's own `at` — NOT the renderer's capture time, which varies per
   * window and would make the same source event look like several.
   */
  at: string;
  /**
   * Backend `alertId` this event was captured from, when it came from an
   * attention alert. The store's exactly-once guarantee keys on it.
   * Absent on events persisted before V2 and on non-alert sources
   * (review/pipeline notifications, app errors) — those are never
   * retroactively deduplicated, since their identity cannot be recovered.
   */
  sourceAlertId?: string;
  /**
   * Stable rank the SOURCE assigned this event, used only to break a tie when
   * two events share `at` — for a back-filled approval it is the audit row id.
   * A burst of auto-approvals inside one turn shares a millisecond, so the
   * timestamp alone cannot order them; the durable log's own order can.
   * Absent on live events, which arrive in order and need no tiebreak.
   */
  historyRank?: number;
  /** This result has been offered for review in Alerts. */
  reviewable?: boolean;
  reviewed?: boolean;
}

export interface NotificationSession {
  id: string;
  workspaceId: string;
  workspaceName: string;
  tabName: string;
  viewId: string;
  state: NotificationState;
  tier: number;
  urgency: NotificationUrgency;
  category: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  meta: Record<string, any> | null;
  firstAt: string;
  latestAt: string;
  events: NotificationEvent[];
  snoozedUntil: number;
}

const WAITING_NOTIFICATION_CATEGORIES = ["terminal", "task", "rate-limit", "sandbox", "review-trust", "usage-limit"];

/**
 * Whether the current thread is an unresolved decision or an explicitly
 * identified failure. This intentionally describes classification only;
 * callers apply `isNotificationSnoozed` separately so snoozing never changes
 * the underlying meaning of a thread.
 */
export function needsNotificationAttention(session: NotificationSession): boolean {
  return notificationAttentionPriority(session) !== null;
}

/** A completed turn or task result the user has not opened or acknowledged yet. */
export function needsNotificationReview(session: NotificationSession): boolean {
  const latest = session.events[0];
  return latest?.reviewable === true && !latest.reviewed && !needsNotificationAttention(session);
}

/** True only when the current unresolved event is an explicit user decision. */
export function isPendingNotificationQuestion(session: NotificationSession): boolean {
  if (session.state !== "waiting" || !session.viewId || !WAITING_NOTIFICATION_CATEGORIES.includes(session.category)) {
    return false;
  }
  if (["sandbox", "review-trust"].includes(session.category)) return true;
  const newest = session.events[0];
  if (newest?.kind === "question") return true;
  // Some CLI integrations expose AskUserQuestion in the event text rather
  // than the structured kind. Prefer the body; title is only a fallback when
  // no body exists, matching the notification headline source.
  const body = newest?.body?.trim() || "";
  const source = body || newest?.title?.trim() || "";
  return /^AskUserQuestion$/i.test(source);
}

/** Queue bucket for actionable threads: explicit decisions, waits, then review failures. */
export function notificationAttentionPriority(session: NotificationSession): 0 | 1 | 2 | null {
  if (
    session.state === "waiting" &&
    Boolean(session.viewId) &&
    WAITING_NOTIFICATION_CATEGORIES.includes(session.category)
  ) {
    if (isPendingNotificationQuestion(session)) return 0;
    return 1;
  }
  const meta = session.meta;
  // Older stores recorded failed runs as waiting because their dashboard has a viewId.
  if (session.category === "automation")
    return session.state !== "resolved" && meta?.automationFailure === true ? 2 : null;
  if (session.state !== "finished") return null;
  // A failed check is a concrete outstanding failure with its own destination.
  // Later success is a separate check/thread; resolved state is the user's ack.
  return (meta?.kind === "pipeline" && meta.checkState === "failed") ||
    (session.category === "review" && meta?.kind === "connection-error")
    ? 2
    : null;
}

/** Snooze is a time gate over classification, not a lifecycle state. */
export function isNotificationSnoozed(session: Pick<NotificationSession, "snoozedUntil">, now = Date.now()): boolean {
  return Number.isFinite(session.snoozedUntil) && session.snoozedUntil > now;
}

/**
 * A thread is one tab of one workspace. An event that belongs to no tab (an app error, a sign-in alert) names its own
 * thread with `threadKey`: they used to share one per workspace, so unrelated failures piled into a single entry
 * whose header kept the name of whatever arrived first.
 */
export function threadId(workspaceId: string, viewId: string, threadKey = ""): string {
  return `${workspaceId || ""}:${viewId || ""}${threadKey ? `#${threadKey}` : ""}`;
}

export function kindToState(kind: NotificationKind, viewId: string, category?: string): NotificationState {
  // A tabless event has no terminal waiting for input. Its source metadata
  // determines whether a failure needs attention.
  if (!viewId || category === "automation" || category === "operation") return "finished";
  // Review activity and info/completed events don't block on user input —
  // they land in "Finished" so the user can ack them at their convenience.
  // SubagentStop is treated the same: a sub-agent finishing within a turn
  // never expects user input, so it shouldn't sit in "Waiting" tying up
  // attention.
  //
  // `question` falls through to "waiting" (the default): the agent is blocked
  // on the user, which is exactly what the Waiting section is for.
  return kind === "completed" || kind === "info" || kind === "review" || kind === "jira" || kind === "subagent_done"
    ? "finished"
    : "waiting";
}
