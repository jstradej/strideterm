/**
 * Pure builder for ExternalNotificationEvent (plan §10.1).
 *
 * Every call site that currently forwards an alert to Telegram (the
 * raiseAlert() wrapper, PR review activity forwarding, pipeline check
 * forwarding — all in the runtime-*.ts modules) builds exactly ONE ExternalNotificationEvent
 * from the same local data it already uses for the Telegram payload, via this
 * single function. That is what keeps Telegram and Mobile from growing
 * parallel, time-diverging classification logic: there is one mapping table,
 * used everywhere, not one per adapter.
 *
 * Pure function — no side effects, safe to unit test without a runtime.
 */
import { createHash } from "node:crypto";
import type {
  ExternalNotificationEvent,
  ExternalNotificationPriority,
  MobileReviewProvider,
  MobileCommandType,
} from "../../shared/types/notifications.js";
import type { ReviewNotificationCommentTarget } from "../../shared/review-notification-target.js";
import type { WorkspaceState } from "../../shared/types/state.js";
import { truncateUtf8Head } from "./notification-context.js";
import { sanitizeTerminalText } from "./terminal-text.js";

const OPAQUE_EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function normalizeEventId(eventId: string): string {
  if (OPAQUE_EVENT_ID.test(eventId)) return eventId;
  const digest = createHash("sha256").update(eventId, "utf8").digest("hex");
  return `evt-${digest}`;
}

export interface BuildExternalNotificationEventInput {
  eventId: string;
  /** Stable runtime alert identity; absent for forwarded events without an attention alert. */
  alertId?: string | null;
  /** Distinct events without a terminal session may supply a stable source identity. */
  dedupeKey?: string;
  profileId: string;
  workspaceId: string;
  sessionId?: string | null;
  panelId?: string | null;
  kind: string;
  /** Same urgency signal already computed for the Telegram payload — reused, not reclassified. */
  urgency?: "normal" | "urgent";
  /** A known short deadline requires immediate mobile notification. */
  timeCritical?: boolean;
  passiveTerminalWait?: boolean;
  title: string;
  detail?: string;
  workspaceName?: string;
  taskId?: string;
  tab?: string;
  activity?: string;
  prompt?: string;
  exitCode?: number | null;
  durationMs?: number;
  /** PR notification routing/display context; copied into the encrypted mobile payload. */
  provider?: MobileReviewProvider;
  connectionId?: string;
  issueId?: string;
  issueKey?: string;
  prKey?: string;
  reviewWorkspaceId?: string;
  commentTarget?: ReviewNotificationCommentTarget;
  draftState?: "draft" | "ready";
  pullRequestTitle?: string;
  pullRequestNumber?: number;
  repositoryName?: string;
  /** Completion detail for an accepted review.start operation. */
  operationId?: string;
  reviewStatus?: "started" | "failed";
  agentName?: string;
  createdAt?: number;
}

function displayText(value: string | undefined, maxLength: number): string | undefined {
  const text = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  let result = "";
  for (const char of text) {
    if (result.length + char.length > maxLength) break;
    result += char;
  }
  return result || undefined;
}

function boundedId(value: string | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;
}

export function findReviewNotificationWorkspace(
  workspaces: WorkspaceState[],
  identity: {
    profileId: string;
    provider: MobileReviewProvider;
    connectionId: string;
    prKey: string;
    preferredId?: string;
  },
): WorkspaceState | undefined {
  const matches = workspaces.filter(
    (workspace) =>
      (workspace.profileId || "default") === identity.profileId &&
      workspace.review?.provider === identity.provider &&
      workspace.review.connectionId === identity.connectionId &&
      workspace.review.prKey === identity.prKey,
  );
  return matches.find((workspace) => workspace.id === identity.preferredId) || matches[0];
}

function normalizeCommentTarget(
  provider: MobileReviewProvider | undefined,
  target: ReviewNotificationCommentTarget | undefined,
): ReviewNotificationCommentTarget | undefined {
  if (!provider || !target) return undefined;
  if (
    provider === "gitlab" &&
    (target.kind === "gitlab-discussion-note" || target.kind === "gitlab-overview-note") &&
    boundedId(target.discussionId) &&
    boundedId(target.noteId)
  ) {
    return { kind: target.kind, discussionId: target.discussionId, noteId: target.noteId };
  }
  if (!("commentId" in target) || !boundedId(target.commentId)) return undefined;
  if (provider === "azure-devops" && target.kind === "azure-thread-comment" && boundedId(target.threadId)) {
    return { kind: target.kind, threadId: target.threadId, commentId: target.commentId };
  }
  if (provider === "gitea" && (target.kind === "gitea-issue-comment" || target.kind === "gitea-review-comment")) {
    return { kind: target.kind, commentId: target.commentId };
  }
  if (provider === "github" && target.kind === "github-issue-comment") {
    return { kind: target.kind, commentId: target.commentId };
  }
  if (provider === "github" && target.kind === "github-review-comment") {
    const threadId = target.threadId ? boundedId(target.threadId) : undefined;
    return { kind: target.kind, commentId: target.commentId, ...(threadId ? { threadId } : {}) };
  }
  return undefined;
}

/**
 * Priority mapping (plan §7): urgency "urgent" always wins (permission
 * prompts, failed pipeline checks, ...). Otherwise "waiting" is high because
 * an agent is blocked on the user; "info"/"subagent_done" are low (routine
 * progress pings); everything else (completed/review/pipeline-succeeded/
 * unknown kinds) is normal.
 */
function resolvePriority(kind: string, urgency: "normal" | "urgent"): ExternalNotificationPriority {
  if (urgency === "urgent") return "high";
  if (kind === "waiting" || kind === "error") return "high";
  if (kind === "info" || kind === "subagent_done") return "low";
  return "normal";
}

/**
 * Which mobile command types a client may offer as a quick action for this
 * event kind. Only "waiting" exposes reply-style actions (the agent is
 * blocked on the user right now); every other kind only offers acknowledge —
 * task lifecycle changes (resume/stop/reset/updateDescription) are left to
 * the mobile task detail screen, not a notification quick action, per the
 * plan's example in §10.1 ("a waiting event exposes task.sendInstruction /
 * task.pause etc.").
 */
function resolveActions(
  input: Pick<
    BuildExternalNotificationEventInput,
    "kind" | "provider" | "prKey" | "draftState" | "reviewStatus" | "operationId"
  >,
): MobileCommandType[] {
  if (
    input.kind === "review" &&
    input.provider &&
    input.prKey &&
    input.draftState === "ready" &&
    !input.reviewStatus &&
    !input.operationId
  ) {
    return ["review.start", "notification.acknowledge"];
  }
  if (input.kind === "waiting") {
    return ["task.sendInstruction", "task.pause", "notification.acknowledge"];
  }
  return ["notification.acknowledge"];
}

export function buildExternalNotificationEvent(input: BuildExternalNotificationEventInput): ExternalNotificationEvent {
  const kind = input.kind || "info";
  const urgency = input.urgency === "urgent" ? "urgent" : "normal";
  const priority = resolvePriority(kind, urgency);
  const workspaceId = input.workspaceId || "";
  const sessionId = input.sessionId || null;
  const panelId = input.panelId || null;
  const connectionId = boundedId(input.connectionId);
  const issueId = kind === "jira" && /^[A-Za-z0-9_-]{1,200}$/.test(input.issueId || "") ? input.issueId : undefined;
  const issueKey =
    kind === "jira" &&
    (input.issueKey || "").length <= 64 &&
    /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i.test(input.issueKey || "")
      ? displayText(input.issueKey, 64)
      : undefined;
  const canRouteToJira = Boolean(connectionId && issueId && issueKey);
  const activity =
    kind === "jira"
      ? canRouteToJira
        ? issueKey
        : undefined
      : displayText(sanitizeTerminalText(input.activity || ""), 200);
  const reviewWorkspaceId = boundedId(input.reviewWorkspaceId);
  const commentTarget = normalizeCommentTarget(input.provider, input.commentTarget);
  const canRouteToComment =
    kind === "review" && Boolean(input.provider && connectionId && input.prKey && reviewWorkspaceId && commentTarget);
  const dedupeKey =
    boundedId(input.dedupeKey) ||
    (input.operationId
      ? `${workspaceId}:review-start:${input.operationId}`
      : kind === "jira" && canRouteToJira
        ? `${workspaceId}:jira:${connectionId}:${issueId}:${kind}`
        : input.prKey
          ? `${workspaceId}:review:${input.provider || "unknown"}:${input.prKey}:${kind}`
          : `${workspaceId}:${sessionId || panelId || ""}:${kind}`);

  return {
    eventId: normalizeEventId(input.eventId),
    ...(input.alertId ? { alertId: input.alertId } : {}),
    profileId: input.profileId || "default",
    workspaceId,
    sessionId,
    panelId,
    kind,
    priority,
    ...(input.timeCritical ? { timeCritical: true } : {}),
    ...(input.passiveTerminalWait ? { passiveTerminalWait: true } : {}),
    title: truncateUtf8Head(
      kind === "jira" ? (issueKey ? `${issueKey} changed` : "Jira issue changed") : displayText(input.title, 500) || "",
      500,
    ),
    detail:
      kind === "jira" ? "Jira issue changed in an opted-in saved query." : truncateUtf8Head(input.detail || "", 1500),
    ...(displayText(input.workspaceName, 120) ? { workspaceName: displayText(input.workspaceName, 120) } : {}),
    ...(input.taskId && input.taskId.length <= 200 ? { taskId: input.taskId } : {}),
    ...(displayText(input.tab, 120) ? { tab: displayText(input.tab, 120) } : {}),
    ...(activity ? { activity } : {}),
    ...(input.prompt && kind !== "jira" ? { prompt: truncateUtf8Head(input.prompt, 500) } : {}),
    ...(Number.isInteger(input.exitCode) ? { exitCode: input.exitCode! } : {}),
    ...(Number.isInteger(input.durationMs) && input.durationMs! >= 0 ? { durationMs: input.durationMs! } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(canRouteToJira ? { connectionId, issueId, issueKey } : {}),
    ...(canRouteToComment ? { connectionId, reviewWorkspaceId, commentTarget } : {}),
    ...(input.prKey ? { prKey: input.prKey } : {}),
    ...(input.draftState ? { draftState: input.draftState } : {}),
    ...(input.pullRequestTitle ? { pullRequestTitle: displayText(input.pullRequestTitle, 500) } : {}),
    ...(Number.isInteger(input.pullRequestNumber) ? { pullRequestNumber: input.pullRequestNumber } : {}),
    ...(input.repositoryName ? { repositoryName: displayText(input.repositoryName, 200) } : {}),
    ...(input.operationId ? { operationId: displayText(input.operationId, 200) } : {}),
    ...(input.reviewStatus ? { reviewStatus: input.reviewStatus } : {}),
    ...(input.agentName ? { agentName: displayText(input.agentName, 80) } : {}),
    dedupeKey,
    // Only low-priority events collapse — waiting/error/normal events must
    // never silently disappear behind a later one (plan §7/§11.5).
    collapseKey: priority === "low" ? dedupeKey : null,
    createdAt: typeof input.createdAt === "number" ? input.createdAt : Date.now(),
    actions: resolveActions(input),
  };
}
