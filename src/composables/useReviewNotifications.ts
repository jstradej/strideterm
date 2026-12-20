import { watch } from "vue";
import type { Ref } from "vue";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";
import { fireNotificationAlert } from "./useNotificationSound.js";
import { resolveEventProfileId } from "./useNotificationProfileScope.js";
import {
  REVIEW_PROVIDER_IDS,
  REVIEW_PROVIDERS,
  type ReviewProviderId,
} from "../../electron/shared/review-providers.js";
import { reviewNotificationText } from "../lib/review-notification-text.js";

/**
 * Bridges backend `reviewActivity` deltas (emitted by Azure/GitHub/GitLab sync) into
 * the notification store so the user gets a notification-center entry and a
 * toast when a PR gets a new comment, review, push, etc.
 *
 * Deduplication is by event id (stable, includes timestamp), persisted in a
 * bounded client list so reloads and offline gaps do not replay the rolling
 * backend snapshot. New PR and ready-transition events found during startup
 * are added silently to history.
 */

const STARTUP_GRACE_MS = 5_000;
const SEEN_REVIEW_EVENTS_KEY = "strideterm-review-notified-activity-v1";
const SEEN_REVIEW_EVENTS_MAX = 500;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function displayWorkspaceName(event: any): string {
  const repo = event.repositoryName || "Pull request";
  const num = event.pullRequestNumber ? `#${event.pullRequestNumber}` : "";
  return `${repo} ${num}`.trim();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function eventAlertTitle(event: any): string {
  return event.title || "Pull request update";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function eventAlertBody(event: any): string {
  return event.body || event.pullRequestTitle || "";
}

type ReviewPayloadSlice = { reviewActivity?: unknown; connections?: unknown };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useReviewNotifications(latestToastRef: Ref<any> | null = null) {
  const appStore = useAppStore();
  const notifStore = useNotificationStore();

  const seenEventIds = new Set<string>(loadSeenEventIds());
  const startupAt = Date.now();
  const providerPayloadOf = (provider: ReviewProviderId): ReviewPayloadSlice => {
    const payload = appStore.payload as unknown as Record<string, ReviewPayloadSlice | undefined>;
    return payload?.[REVIEW_PROVIDERS[provider].payloadKey] || {};
  };

  function rememberEventId(id: string): void {
    seenEventIds.add(id);
    while (seenEventIds.size > SEEN_REVIEW_EVENTS_MAX) {
      const oldest = seenEventIds.values().next().value;
      if (oldest === undefined) break;
      seenEventIds.delete(oldest);
    }
    try {
      const stored = loadSeenEventIds();
      const next = [...stored.filter((entry) => entry !== id), id].slice(-SEEN_REVIEW_EVENTS_MAX);
      window.localStorage.setItem(SEEN_REVIEW_EVENTS_KEY, JSON.stringify(next));
    } catch {
      // In-memory dedupe still applies for this renderer lifetime.
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function processEvents(events: any[], provider: ReviewProviderId, deniedConnections?: ReadonlySet<string>) {
    if (!Array.isArray(events)) return;
    const inStartupGrace = Date.now() - startupAt < STARTUP_GRACE_MS;

    // Events arrive newest-first (manager prepends). Replay oldest-first so
    // a session that gets multiple new events in one poll keeps its latest on
    // top without bubbling mid-sequence.
    const ordered = [...events].reverse();

    const activeProfileId = appStore.activeProfile?.id || "default";

    // Review activity is a bounded rolling history. A reload can therefore
    // seed an old connection-error event after the connection has recovered.
    // Treat only an explicit healthy status as authoritative recovery.
    const rawConnections = providerPayloadOf(provider).connections;
    const recovered = new Set<string>();
    for (const raw of Array.isArray(rawConnections) ? rawConnections : []) {
      const connection = raw as { id?: string; profileId?: string; status?: string; accessDenied?: boolean };
      if (!connection?.id) continue;
      const healthy = connection.status === "ok";
      if (!healthy) continue;
      const profileId = connection.profileId || "default";
      recovered.add(`${profileId}:${connection.id}`);
      for (const session of notifStore.sessions) {
        const meta = session.meta;
        if (
          profileId === activeProfileId &&
          session.state === "finished" &&
          session.category === "review" &&
          meta?.kind === "connection-error" &&
          meta.provider === provider &&
          meta.profileId === profileId &&
          meta.connectionId === connection.id
        ) {
          notifStore.setState(session.id, "resolved");
        }
      }
    }
    if (!events.length) return;

    for (const ev of ordered) {
      if (!ev?.id || seenEventIds.has(ev.id)) continue;

      if (ev.kind === "connection-error" && recovered.has(`${ev.profileId || "default"}:${ev.connectionId || ""}`)) {
        rememberEventId(ev.id);
        continue;
      }

      // Skip events that belong to a different profile. Review activity is
      // broadcast to every window, but the toast / sound / dock entry must
      // stay scoped — otherwise a window viewing profile B would surface
      // PR pings from profile A. When the owner can't be resolved at all
      // (no backend stamp + no workspace/connection lookup hit), drop the
      // event rather than fall back to the active profile, which would
      // route it into whichever window happens to be looking.
      const eventProfileId = resolveEventProfileId(ev, provider, appStore.payload);
      if (!eventProfileId) continue;
      if (eventProfileId !== activeProfileId || deniedConnections?.has(ev.connectionId)) continue;

      const kind = String(ev.kind || "");
      const authorChecksFailure = kind === "pr-checks-failed" && ev.role === "author";
      if (kind === "pr-checks-passed" || kind === "pr-merged" || kind === "pr-closed") {
        for (const session of notifStore.sessions) {
          const meta = session.meta;
          if (
            session.state === "finished" &&
            meta?.aggregateChecks &&
            meta.provider === provider &&
            meta.prKey === ev.prKey &&
            meta.connectionId === ev.connectionId &&
            meta.profileId === eventProfileId
          ) {
            notifStore.markRead(session.id);
          }
        }
      }
      if (inStartupGrace && kind !== "pr-new" && kind !== "pr-ready") {
        rememberEventId(ev.id);
        continue;
      }
      rememberEventId(ev.id);

      let promoteAggregateFailure = authorChecksFailure;
      if (promoteAggregateFailure) {
        const duplicateDetailedFailure = notifStore.sessions.some((session) => {
          const meta = session.meta;
          return (
            session.category === "review" &&
            session.state === "finished" &&
            meta?.kind === "pipeline" &&
            !meta.aggregateChecks &&
            meta.checkState === "failed" &&
            meta.provider === provider &&
            meta.prKey === ev.prKey &&
            meta.connectionId === ev.connectionId &&
            meta.profileId === eventProfileId
          );
        });
        if (duplicateDetailedFailure) promoteAggregateFailure = false;
      }

      const viewId = promoteAggregateFailure ? `pr-checks-failed:${ev.prKey}` : ev.prKey || ev.id;
      const workspaceId = ev.reviewWorkspaceId || ev.existingWorkspaceId || "";
      const existingThread = notifStore.sessions.find(
        (session) => session.workspaceId === workspaceId && session.viewId === viewId,
      );
      const isPrTransition = kind === "pr-new" || kind === "pr-ready";
      const title = eventAlertTitle(ev);
      const body = eventAlertBody(ev);

      const meta = {
        provider: provider || ev.provider || "",
        prKey: ev.prKey || "",
        webUrl: ev.webUrl || "",
        kind: promoteAggregateFailure ? "pipeline" : ev.kind || "",
        ...(promoteAggregateFailure ? { checkState: "failed", aggregateChecks: true } : {}),
        commentTarget: kind === "pr-new-comment" && ev.commentTarget ? ev.commentTarget : null,
        actor: ev.actor || null,
        connectionId: ev.connectionId || "",
        reviewWorkspaceId: ev.reviewWorkspaceId || "",
        existingWorkspaceId: ev.existingWorkspaceId || "",
        profileId: eventProfileId,
        draftState:
          ev.draftState === "draft" || ev.draftState === "ready"
            ? ev.draftState
            : existingThread?.meta?.draftState || "",
        reviewActionKind: isPrTransition ? kind : existingThread?.meta?.reviewActionKind || "",
        pullRequestTitle: ev.pullRequestTitle || existingThread?.meta?.pullRequestTitle || "",
        pullRequestNumber: ev.pullRequestNumber || existingThread?.meta?.pullRequestNumber || "",
        repositoryName: ev.repositoryName || existingThread?.meta?.repositoryName || "",
        headSha: ev.headSha || existingThread?.meta?.headSha || "",
        sourceEventId: isPrTransition ? ev.id : existingThread?.meta?.sourceEventId || ev.id,
      };
      const entry = notifStore.add({
        title,
        body,
        kind: "review",
        tier: 2,
        urgency: ev.urgency === "urgent" ? "urgent" : "normal",
        workspaceId,
        workspaceName: displayWorkspaceName(ev),
        tabName: ev.pullRequestTitle || "",
        viewId,
        category: "review",
        meta,
      });

      const interrupt = notifStore.canPresentBackgroundToast(ev.at) && notifStore.shouldInterruptBackground(entry.id);

      // The store suppresses only a thread already displayed in the open
      // Alerts tab. A pinned dock on another tab still needs the toast.
      if (!inStartupGrace && interrupt && latestToastRef) {
        // Enrich the toast entry so NotificationToast can render a provider-
        // specific accent. The session carries meta already; the returned
        // event entry doesn't, so attach it here for the toast consumer.
        // Goes through the store so an unanswered question keeps the slot and
        // this review notice queues behind it instead of erasing it.
        notifStore.pushToast({ ...entry, meta, category: "review", viewId });
      }

      // An OS popup cuts its title to one line; the PR title goes in the body, which wraps.
      const text = reviewNotificationText(entry.title, entry.body, meta.pullRequestTitle);
      const popupBody = text.prTitle ? [text.prTitle, text.detail].filter(Boolean).join("\n") : entry.body;
      if (!inStartupGrace && interrupt)
        fireNotificationAlert(text.prTitle ? text.event : entry.title, popupBody, {
          tier: 2,
          urgency: entry.urgency,
          sessionKey: `review:${ev.prKey || ev.id}`,
          sessionId: notifStore.notificationSessionIdForEvent(entry.id),
        });
    }
  }

  for (const provider of REVIEW_PROVIDER_IDS) {
    // GitHub also reacts to access-denied connections, so it has its own watcher below.
    if (provider === "github") continue;
    watch(
      () => [
        providerPayloadOf(provider).reviewActivity,
        providerPayloadOf(provider).connections,
        appStore.activeProfile?.id,
      ],
      ([events]) => processEvents(Array.isArray(events) ? events : [], provider),
      { deep: false, immediate: true },
    );
  }

  watch(
    [
      () => appStore.payload?.github?.connections,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (appStore.payload?.github as any)?.reviewActivity,
      () => appStore.activeProfile?.id || "default",
    ],
    ([connections, events, activeProfileId]) => {
      const denied = new Set<string>();
      for (const raw of connections || []) {
        const account = raw as { id?: string; profileId?: string; accessDenied?: boolean } | null;
        if (!account?.id || account.accessDenied !== true) continue;
        const profileId = account.profileId || "default";
        notifStore.removeGitHubReviewNotifications(account.id, profileId);
        if (profileId === activeProfileId) denied.add(account.id);
      }
      processEvents(events || [], "github", denied);
    },
    { immediate: true },
  );
}

function loadSeenEventIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(SEEN_REVIEW_EVENTS_KEY) || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string").slice(-SEEN_REVIEW_EVENTS_MAX)
      : [];
  } catch {
    return [];
  }
}
