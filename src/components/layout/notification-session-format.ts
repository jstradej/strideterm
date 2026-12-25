import {
  Bell,
  Bookmark,
  CircleAlert,
  CircleCheck,
  CircleQuestionMark,
  Clock3,
  FileText,
  MessageSquare,
  Plug,
  Smartphone,
} from "@lucide/vue";
import type { Ref } from "vue";
import {
  isPendingNotificationQuestion,
  needsNotificationAttention,
  needsNotificationReview,
  type useNotificationStore,
  type NotificationInboxSession as NotificationSession,
} from "../../stores/notifications.js";
import type { useGitUiStore } from "../../stores/git-ui.js";
import type { useAppStore } from "../../stores/app.js";
import type { useNotificationProfileScope } from "../../composables/useNotificationProfileScope.js";
import { type usePullRequestReviewAction, isStartReviewTarget } from "../../composables/usePullRequestReviewAction.js";
import type { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import type { Transport } from "../../transport.js";
import type { useNotificationJump } from "./useNotificationJump.js";
import { completedResultLabel } from "../../lib/notification-result.js";
import { reviewNotificationText, type ReviewNotificationText } from "../../lib/review-notification-text.js";
import { directQuestion, questionNotificationTitle } from "../../lib/notification-question-copy.js";
import { jiraIssueUrl } from "../../lib/jira-issue-links.js";
import { reviewProviderInfo } from "../../../electron/shared/review-providers.js";

export type TimelineRow =
  | { kind: "separator"; key: string; label: string; session?: undefined }
  | { kind: "snoozed"; key: string; session: NotificationSession }
  | { kind: "item"; key: string; session: NotificationSession; completionLabel?: string };

export function failedWorkResult(s: NotificationSession): boolean {
  if (s.meta?.taskFailure || s.meta?.automationFailure) return true;
  if (typeof s.meta?.exitCode === "number" && s.meta.exitCode !== 0) return true;
  return (
    s.events[0]?.kind === "error" &&
    s.meta?.kind !== "connection-error" &&
    ["terminal", "task", "automation", "operation"].includes(s.category)
  );
}

export function sessionIcon(s: NotificationSession) {
  if (s.state === "resolved" && isQuestionEvent(s)) return CircleCheck;
  if (isPendingNotificationQuestion(s)) return CircleQuestionMark;
  if (failedWorkResult(s)) return CircleAlert;
  if (needsNotificationReview(s)) return FileText;
  if (s.meta?.kind === "connection-error") return Plug;
  if (s.events[0]?.kind === "error" || s.category === "rate-limit") return CircleAlert;
  if (s.state === "waiting") return Clock3;
  if (s.category === "mobile") return Smartphone;
  if (s.category === "jira") return Bookmark;
  if (s.category === "review") return MessageSquare;
  if (s.state === "finished" || s.state === "resolved") return CircleCheck;
  return Bell;
}

export function sessionCompletionLabel(s: NotificationSession): string | undefined {
  if (needsNotificationAttention(s) || isQuestionEvent(s)) return undefined;
  return completedResultLabel(s.events[0], s.category, s.meta);
}

export function isPullRequestNotification(s: NotificationSession): boolean {
  const kind = s.meta?.reviewActionKind || s.meta?.kind;
  return s.category === "review" && (kind === "pr-new" || kind === "pr-ready");
}

export function providerLabel(s: NotificationSession): string {
  return reviewProviderInfo(s.meta?.provider)?.label || "";
}

export function providerPrNoun(s: NotificationSession): string {
  return reviewProviderInfo(s.meta?.provider)?.prNoun || "pull request";
}

export function pullRequestDraftState(s: NotificationSession): "draft" | "ready" | "" {
  return s.meta?.draftState === "draft" || s.meta?.draftState === "ready" ? s.meta.draftState : "";
}

export function isStartReviewAvailable(s: NotificationSession): boolean {
  return s.category === "review" && isStartReviewTarget(s.meta);
}

export function sessionContext(s: NotificationSession): string {
  const isHistoricalDecision =
    s.state === "resolved" && (isSourceOwnedDecision(s) || (s.category === "terminal" && isQuestionEvent(s)));
  if (!needsNotificationAttention(s) && !isHistoricalDecision) return "";
  const parts = [s.workspaceName, s.tabName].filter((part) => typeof part === "string" && part.trim());
  return parts.join(" · ");
}

export function snoozedSource(s: NotificationSession): string {
  const workspace = s.workspaceName || s.workspaceId;
  const source = [workspace, s.tabName].filter((part) => typeof part === "string" && part.trim());
  return source.join(" · ") || s.category.replaceAll("-", " ");
}

export function snoozedState(s: NotificationSession): string {
  if (s.state === "waiting") return "Still waiting";
  if (s.state === "finished") return "Finished";
  return "Resolved";
}

export function localReminderTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
}

export function pullRequestText(s: NotificationSession): ReviewNotificationText | null {
  if (s.category !== "review") return null;
  const latest = s.events?.[0];
  const text = reviewNotificationText(latest?.title, latest?.body, s.meta?.pullRequestTitle);
  return text.prTitle ? text : null;
}

export function sessionBody(s: NotificationSession): string {
  const latest = s.events?.[0];
  if (!latest) return "";
  // Terminal results already name their workspace, tab and failure code in the header.
  if (latest.reviewable && s.category === "terminal" && latest.kind === "completed") return "";
  const body = latest.body || latest.title || "";
  if (
    (s.state === "waiting" &&
      latest.kind === "waiting" &&
      body === `${s.tabName} in ${s.workspaceName} is waiting for input.`) ||
    isBareAskUserQuestion(s) ||
    /^(?:waiting for input|agent needs input|your agent is waiting for your answer in the terminal)\.?$/iu.test(
      body.trim(),
    )
  ) {
    return "";
  }
  return body;
}

export function hasLongTerminalPrompt(session: NotificationSession): boolean {
  if (!["terminal", "task"].includes(session.category) || !isPendingNotificationQuestion(session)) return false;
  const prompt = sessionBody(session);
  return prompt.length > 180 || prompt.includes("\n");
}

export function isBareAskUserQuestion(s: NotificationSession): boolean {
  return /^AskUserQuestion\s*$/iu.test(`${s.events?.[0]?.body || s.events?.[0]?.title || ""}`.trim());
}

export function isQuestionEvent(s: NotificationSession): boolean {
  return s.events?.[0]?.kind === "question" || isBareAskUserQuestion(s);
}

export function isSourceOwnedDecision(s: NotificationSession): boolean {
  return s.category === "sandbox" || s.category === "review-trust";
}

export function isActionableTerminalWait(s: NotificationSession): boolean {
  return (
    needsNotificationAttention(s) &&
    s.state === "waiting" &&
    ["terminal", "task", "rate-limit"].includes(s.category) &&
    !isSourceOwnedDecision(s)
  );
}

export function attentionDestinationLabel(s: NotificationSession): string {
  if (s.category === "review") return s.meta?.kind === "connection-error" ? "Open connection" : "Open review";
  if (s.category === "automation") return "Open automation";
  if (s.category === "usage-limit") return "Open tab";
  return "Open destination";
}

export function sessionDetails(s: NotificationSession): NotificationSession["events"][number]["details"] {
  return s.events?.[0]?.details;
}

/** What a timeline row takes from the panel: its formatting, its actions and the state its rows share. */
export type NotificationItemContext = Pick<
  ReturnType<typeof useNotificationSessionFormat>,
  | "relativeTime"
  | "jiraNotificationUrl"
  | "openJiraNotification"
  | "reviewActionLabel"
  | "startBasicReview"
  | "sessionTitle"
  | "sessionHeadline"
  | "canOpenAttentionDestination"
  | "sessionProfileLabel"
  | "copyNotificationPath"
> & {
  api: Transport | null;
  gitUiStore: ReturnType<typeof useGitUiStore>;
  reviewAction: ReturnType<typeof usePullRequestReviewAction>;
  jump: ReturnType<typeof useNotificationJump>["jump"];
  navigateToTarget: ReturnType<typeof useNotificationJump>["navigateToTarget"];
  openReviewTrustTerminal: ReturnType<typeof useNotificationJump>["openReviewTrustTerminal"];
  dismiss: (_s: NotificationSession) => Promise<void>;
  snooze: (_s: NotificationSession, _minutes?: number) => void;
  selectNotification: (_id: string) => void;
  clearFlash: (_id: string) => void;
  flashingIds: Ref<Set<string>>;
  keyboardActive: Ref<boolean>;
  selectedIndex: Ref<number>;
  displayedSessions: Ref<NotificationSession[]>;
  copiedPathId: Ref<string>;
};

/** The formatting helpers that need the panel's stores, clock or navigation. */
export function useNotificationSessionFormat(ctx: {
  api: Transport | null;
  appStore: ReturnType<typeof useAppStore>;
  notifStore: ReturnType<typeof useNotificationStore>;
  activeProfileId: ReturnType<typeof useNotificationProfileScope>["activeProfileId"];
  jiraLinkRoutes: ReturnType<typeof useJiraIssueLinkRoutes>;
  reviewAction: ReturnType<typeof usePullRequestReviewAction>;
  resolveJumpTarget: ReturnType<typeof useNotificationJump>["resolveJumpTarget"];
  reconcileReviewOperationResults: ReturnType<typeof useNotificationJump>["reconcileReviewOperationResults"];
  now: Ref<number>;
  tick: Ref<number>;
  copiedPathId: Ref<string>;
}) {
  const { api, appStore, notifStore, activeProfileId, jiraLinkRoutes, reviewAction } = ctx;
  const { resolveJumpTarget, reconcileReviewOperationResults, now, tick, copiedPathId } = ctx;

  function relativeTime(isoString: string): string {
    void tick.value;
    const diff = Date.now() - new Date(isoString).getTime();
    if (diff < 60_000) return "just now";
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function jiraNotificationUrl(s: NotificationSession): string | null {
    if (s.category !== "jira" || String(s.meta?.profileId || "default") !== String(activeProfileId.value || "default"))
      return null;
    const ref = s.meta?.jiraIssueRef;
    if (
      !ref ||
      ref.provider !== "jira" ||
      typeof ref.connectionId !== "string" ||
      typeof ref.issueId !== "string" ||
      typeof ref.issueKey !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i.test(ref.issueKey)
    )
      return null;
    const route = jiraLinkRoutes.routes.value.find((item) => item.connectionId === ref.connectionId);
    return route ? jiraIssueUrl(route, ref.issueKey) : null;
  }

  async function openJiraNotification(s: NotificationSession): Promise<void> {
    const url = jiraNotificationUrl(s);
    if (!url) return;
    try {
      const transport = api || appStore.getApi();
      if (!transport?.openExternal) throw new Error("Opening links is unavailable in this client.");
      await transport.openExternal(url);
    } catch (error) {
      notifStore.showError("Could not open the Jira issue", error, { profileId: activeProfileId.value });
    }
  }

  function reviewActionLabel(s: NotificationSession): string {
    const record = s.meta ? reviewAction.recordFor(s.meta) : undefined;
    if (record?.operationId) return "Review starting…";
    if (s.meta && reviewAction.isStarting(s.meta)) return "Starting…";
    return record?.error ? "Retry basic review" : "Start basic review";
  }

  async function startBasicReview(s: NotificationSession): Promise<void> {
    if (!api) {
      notifStore.showError("Could not start review", "The review action is unavailable in this client.", {
        profileId: String(s.meta?.profileId || ""),
      });
      return;
    }
    try {
      const record = await reviewAction.start(s.meta || {}, api);
      if (record?.outcome) await reconcileReviewOperationResults([record.outcome]);
      else await reconcileReviewOperationResults(appStore.payload?.operations?.lastResults);
    } catch (error) {
      // A click on the error opens the pull request the review was for, like its own notification does.
      const target = resolveJumpTarget(s);
      notifStore.showError("Could not start review", error, {
        profileId: String(s.meta?.profileId || ""),
        workspaceId: target.workspaceId,
        viewId: target.viewId,
      });
    }
  }

  function sessionTitle(s: NotificationSession): string {
    // A phone session belongs to no workspace or tab; the event title ("Phone connected") says it all.
    if (s.category === "mobile") return s.events?.[0]?.title || "Phone connected";
    if (s.category === "review") {
      // The latest event title already reads "New comment on repo #123" etc.,
      // so prefer it over the workspace › tab composition used for terminal
      // notifications (those are nameless per-tab alerts).
      const latest = s.events?.[0];
      return latest?.title || s.workspaceName || "Pull request";
    }
    // An app error or a docker/git result belongs to no tab, so "workspace › tab"
    // would print placeholders — the event names itself instead.
    if (!s.viewId && !s.tabName) {
      const title = s.events?.[0]?.title || "Notification";
      const workspaces = appStore.payload?.appState?.workspaces || [];
      const wsName = s.workspaceName || workspaces.find((w) => w.id === s.workspaceId)?.name || "";
      return wsName ? `${wsName} › ${title}` : title;
    }
    const wsName = s.workspaceName || s.workspaceId || "Workspace";
    const tab = s.tabName || s.viewId || "Tab";
    return `${wsName} › ${tab}`;
  }

  function sessionHeadline(s: NotificationSession): string {
    if (s.meta?.companionQuestion && s.state === "waiting") return "Your decision";
    if (s.category === "usage-limit") return s.events?.[0]?.title || sessionTitle(s);
    if (s.category === "review-trust")
      return s.state === "resolved" ? "Folder trust decision recorded" : "Review folder trust";
    if (s.category === "automation" && needsNotificationAttention(s)) {
      return s.events?.[0]?.title || sessionTitle(s);
    }
    if (s.category === "sandbox") {
      if (s.state === "waiting") return "Review network access";
      return s.events?.[0]?.title || s.events?.[0]?.body || sessionTitle(s);
    }
    if (s.state === "resolved" && isQuestionEvent(s)) {
      return "Question handled";
    }
    if (isPendingNotificationQuestion(s)) {
      const title = s.events[0]?.title || "";
      return questionNotificationTitle(
        title.startsWith("Permission needed:") ? title : directQuestion(title),
        s.events[0]?.body,
      );
    }
    if (s.state === "waiting" && (s.category === "rate-limit" || s.category === "task") && s.events[0]?.title)
      return s.events[0].title;
    if (s.state === "waiting") return "Waiting for input";
    return sessionTitle(s);
  }

  function snoozedHeadline(s: NotificationSession): string {
    return sessionHeadline(s);
  }

  function relativeReminderTime(timestamp: number): string {
    const minutes = Math.max(0, Math.ceil((timestamp - now.value) / 60_000));
    return minutes ? `in ${minutes} min` : "now";
  }

  /** Resolve the profile name for a notification session, returns "" for unknown. */
  function sessionProfileLabel(s: NotificationSession): string {
    const profileId = s.meta?.profileId || "";
    if (!profileId) return "";
    // The active profile is where the user already is — naming it on every card
    // costs a row and tells them nothing. Only a FOREIGN profile is worth the
    // tag, and that is exactly when the click also asks to switch profiles.
    // Compared against the SAME activeProfileId the visibility filter above
    // uses, so the tag and the filter can never disagree about "mine".
    if (profileId === activeProfileId.value) return "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const profiles = (appStore.payload?.appState?.profiles || []) as any[];
    const profile = profiles.find((p) => p.id === profileId);
    return profile?.name || "";
  }

  function canOpenAttentionDestination(s: NotificationSession): boolean {
    if (!appStore.payload) return false;
    const target = resolveJumpTarget(s);
    return Boolean(target.workspaceId);
  }

  async function copyNotificationPath(path: string, sessionId: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      copiedPathId.value = sessionId;
      setTimeout(() => {
        if (copiedPathId.value === sessionId) copiedPathId.value = "";
      }, 1500);
    } catch (error) {
      copiedPathId.value = "";
      notifStore.showError("Could not copy the path", error);
    }
  }

  return {
    relativeTime,
    jiraNotificationUrl,
    openJiraNotification,
    reviewActionLabel,
    startBasicReview,
    sessionTitle,
    sessionHeadline,
    snoozedHeadline,
    relativeReminderTime,
    sessionProfileLabel,
    canOpenAttentionDestination,
    copyNotificationPath,
  };
}
