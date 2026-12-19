import { computed, onScopeDispose, ref, watch } from "vue";
import { defineStore, storeToRefs } from "pinia";
import {
  useNotificationStore,
  isNotificationSnoozed,
  needsNotificationReview,
  notificationAttentionPriority,
  type NotificationInboxSession,
} from "../stores/notifications.js";
import { useNotificationProfileScope } from "./useNotificationProfileScope.js";

function deadline(session: NotificationInboxSession): number {
  const value = session.meta?.deadlineAt;
  return typeof value === "number" && Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

// A renderer has one active profile and one reminder clock for all notification surfaces.
const useInboxStore = defineStore("notification-inbox", () => {
  const store = useNotificationStore();
  const { sessionInActiveProfile } = useNotificationProfileScope();
  const now = ref(Date.now());
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  const visibleSessions = computed(() => {
    return store.sessions
      .filter((session) => sessionInActiveProfile(session) && !isNotificationSnoozed(session, now.value))
      .sort((a, b) => b.latestAt.localeCompare(a.latestAt));
  });
  const reviewSessions = computed(() =>
    visibleSessions.value.filter(needsNotificationReview).sort((a, b) => a.latestAt.localeCompare(b.latestAt)),
  );
  const snoozedSessions = computed(() =>
    store.sessions
      .filter((session) => sessionInActiveProfile(session) && isNotificationSnoozed(session, now.value))
      .sort((a, b) => a.snoozedUntil - b.snoozedUntil),
  );
  const attentionSessions = computed(() =>
    visibleSessions.value
      .map((session) => ({ session, priority: notificationAttentionPriority(session) }))
      .filter(
        (entry): entry is { session: (typeof store.sessions)[number]; priority: 0 | 1 | 2 } => entry.priority !== null,
      )
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        if (a.priority === 0) {
          const byDeadline = deadline(a.session) - deadline(b.session);
          if (byDeadline !== 0) return byDeadline;
          return a.session.latestAt.localeCompare(b.session.latestAt);
        }
        return b.session.latestAt.localeCompare(a.session.latestAt);
      })
      .map(({ session }) => session),
  );
  const activitySessions = computed(() =>
    visibleSessions.value.filter(
      (session) => notificationAttentionPriority(session) === null && !needsNotificationReview(session),
    ),
  );

  // Timers can be throttled while the window sleeps. Any fresh store snapshot
  // gets a wall-clock refresh before consumers partition the new session list.
  watch(
    () => store.sessions,
    () => {
      const currentTime = Date.now();
      if (currentTime > now.value) now.value = currentTime;
    },
    { flush: "sync" },
  );

  watch(
    () => store.sessions.map((session) => session.snoozedUntil).filter((until) => until > now.value),
    (expiries) => {
      if (expiryTimer) clearTimeout(expiryTimer);
      const nextExpiry = Math.min(...expiries);
      if (Number.isFinite(nextExpiry)) {
        expiryTimer = setTimeout(
          () => {
            now.value = Date.now();
          },
          Math.max(0, nextExpiry - Date.now()),
        );
      }
    },
    { immediate: true },
  );

  onScopeDispose(() => {
    if (expiryTimer) clearTimeout(expiryTimer);
  });

  const pendingSessions = computed(() => [...attentionSessions.value, ...reviewSessions.value]);
  const pendingByWorkspace = computed(() => {
    const groups = new Map<string, typeof attentionSessions.value>();
    for (const session of pendingSessions.value) {
      const group = groups.get(session.workspaceId);
      if (group) group.push(session);
      else groups.set(session.workspaceId, [session]);
    }
    return groups;
  });
  return { attentionSessions, reviewSessions, activitySessions, snoozedSessions, pendingSessions, pendingByWorkspace };
});

export function useNotificationInbox() {
  return storeToRefs(useInboxStore());
}
