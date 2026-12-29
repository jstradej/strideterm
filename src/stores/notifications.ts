import { defineStore } from "pinia";
import { ref, computed, onScopeDispose, watch } from "vue";
import { isMobileViewport } from "../composables/useIsNarrow.js";
import type { StatePayload } from "../../electron/shared/types/state.js";
import { hasMeaningfulUserInput } from "../../electron/shared/terminal-input.js";
import { rlog } from "../lib/renderer-log.js";
import { userFacingMessage } from "../lib/error-message.js";
import { readableGitHubFailure } from "../lib/github-failure.js";
import { errorMessage } from "../../electron/shared/error-message.js";
import { useAppStore } from "./app.js";
import { createNotificationHistory } from "./notification-history.js";
import {
  isNotificationSnoozed,
  isPendingNotificationQuestion,
  needsNotificationAttention,
  needsNotificationReview,
  threadId,
  type NotificationEvent,
  type NotificationKind,
  type NotificationSession,
  type NotificationState,
  type NotificationUrgency,
} from "./notification-session.js";

export type { AddAlertEventPayload } from "./notification-history.js";
export {
  isNotificationSnoozed,
  isPendingNotificationQuestion,
  needsNotificationAttention,
  needsNotificationReview,
  notificationAttentionPriority,
  threadId,
  type NotificationSession as NotificationInboxSession,
} from "./notification-session.js";

export function isMobileNotificationClient(): boolean {
  return isMobileViewport.value || isNativeNotificationClient();
}

export function isNativeNotificationClient(): boolean {
  return typeof window !== "undefined" && typeof window.StridetermHost?.postMessage === "function";
}

const PINNED_KEY = "strideterm-notifications-pinned";
// Cross-window sync channel. Only ack/read state (resolve, snooze, remove,
// clear) is synchronized between windows of the same app — NEVER arrival:
// each window captures its own arrivals/toasts, otherwise the first window
// to see an alert would suppress the toast in its same-profile sibling.
const SYNC_CHANNEL_NAME = "strideterm-notifications";

/**
 * A toast that does not auto-dismiss. Used for errors the user must act on
 * (e.g. background workspace deletion failed and the user needs the path to
 * delete it manually). The user explicitly closes it; until they do, it
 * stays visible. `copyPath` adds a "Copy path" affordance so the user can
 * paste the offending path into Explorer / a shell without retyping it.
 */
export interface PersistentToast {
  id: string;
  title: string;
  body: string;
  kind: NotificationKind;
  copyPath?: string;
  dedupeKey?: string;
  details?: { rawError?: string; workspaceTitle?: string; path?: string };
  profileId?: string;
  sessionId?: string;
  action?: "open-mobile-account" | "open-tunnel-settings";
  undo?: { label: string; run: () => void | Promise<void> };
  background?: boolean;
  at: string;
}

type SessionFilter = (_s: NotificationSession) => boolean;

/**
 * Cross-window sync messages. Ack/read state only — arrival is intentionally
 * absent (each window captures and toasts its own arrivals).
 */
type NotificationSyncMessage =
  | { type: "set-state"; sessionIds: string[]; state: NotificationState; sourceAlertId?: string }
  | { type: "reviewed"; sessionId: string; eventId: string; sourceAlertId?: string }
  | { type: "snooze"; sessionId: string; snoozedUntil: number; sourceAlertId?: string }
  | { type: "remove"; id: string }
  | { type: "remove-by-view"; workspaceId: string; viewId: string }
  | { type: "remove-by-workspace"; workspaceId: string }
  | { type: "clear-sessions"; sessionIds: string[]; activityOnly?: boolean };

function loadPinned(): boolean {
  try {
    return window.localStorage.getItem(PINNED_KEY) === "1";
  } catch {
    return false;
  }
}

function savePinned(value: boolean): void {
  try {
    window.localStorage.setItem(PINNED_KEY, value ? "1" : "0");
  } catch {
    // Ignore storage failures.
  }
}

function stableBackendAlertId(sourceAlertId: string | undefined): string | undefined {
  return sourceAlertId && !sourceAlertId.startsWith("legacy:") ? sourceAlertId : undefined;
}

type AlertClearOutcome = "cleared" | "replaced" | "unknown";

function alertClearOutcome(payload: StatePayload, sessionId: string, expectedAlertId: string): AlertClearOutcome {
  if (!payload.attention || (!payload.attention.byWorkspace && !payload.attention.byProject)) return "unknown";
  const separator = sessionId.indexOf(":");
  if (separator <= 0 || separator === sessionId.length - 1) return "cleared";
  const workspaceId = sessionId.slice(0, separator);
  const panelId = sessionId.slice(separator + 1);
  const bucket = payload.attention?.byWorkspace?.[workspaceId] || payload.attention?.byProject?.[workspaceId];
  const alert = bucket?.alerts?.find((candidate) => candidate.panelId === panelId);
  if (!alert) return "cleared";
  return alert.alertId && alert.alertId !== expectedAlertId ? "replaced" : "unknown";
}

export const useNotificationStore = defineStore("notifications", () => {
  const {
    sessions,
    saveHistory,
    add,
    addEvent,
    addAlertEvent,
    addHistoricalAlerts,
    findEventBySourceAlertId,
    rewriteEventBySourceAlertId,
  } = createNotificationHistory();
  const panelOpen = ref(false);
  const pinnedPreference = ref(loadPinned());
  const pinned = computed({
    get: () => pinnedPreference.value && !isMobileViewport.value,
    set: (value) => {
      pinnedPreference.value = value;
    },
  });

  // --- Cross-window ack sync (BroadcastChannel) ---------------------------
  // Windows of the same profile show the same alerts; acknowledging in one
  // window must resolve the entry in the others. Only ack/clear/snooze sync;
  // arrival/toast stays per-window by design.
  let syncChannel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      syncChannel.onmessage = (event: MessageEvent) => {
        try {
          applySyncMessage(event.data as NotificationSyncMessage);
        } catch {
          // Malformed message from another (older/newer) window — ignore.
        }
      };
    }
  } catch {
    syncChannel = null;
  }

  function broadcastSync(message: NotificationSyncMessage): void {
    try {
      syncChannel?.postMessage(message);
    } catch {
      // Channel closed or serialization failed — sync is best-effort.
    }
  }

  /** Apply a sync message from another window — never re-broadcasts. */
  function applySyncMessage(message: NotificationSyncMessage): void {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "set-state": {
        let changed = false;
        for (const s of sessions.value) {
          const matchesEvent = !message.sourceAlertId || s.events[0]?.sourceAlertId === message.sourceAlertId;
          if (message.sessionIds.includes(s.id) && matchesEvent && s.state !== message.state) {
            s.state = message.state;
            changed = true;
            if (message.state === "resolved") {
              s.snoozedUntil = 0;
              removeToastForSession(s.id);
            }
          }
        }
        if (changed) {
          sessions.value = [...sessions.value];
          saveHistory();
        }
        break;
      }
      case "snooze": {
        const s = sessions.value.find((x) => x.id === message.sessionId);
        const currentAlertId = s?.events[0]?.sourceAlertId;
        if (s && s.state !== "resolved" && currentAlertId === message.sourceAlertId) {
          s.snoozedUntil = message.snoozedUntil;
          sessions.value = [...sessions.value];
          saveHistory();
          if (message.snoozedUntil > Date.now()) removeToastForSession(s.id);
        }
        break;
      }
      case "reviewed": {
        const session = sessions.value.find((candidate) => candidate.id === message.sessionId);
        const event = session?.events.find((candidate) =>
          message.sourceAlertId ? candidate.sourceAlertId === message.sourceAlertId : candidate.id === message.eventId,
        );
        if (session && event?.reviewable && !event.reviewed) applyReviewed(session, event);
        break;
      }
      case "remove": {
        removeInternal(message.id);
        break;
      }
      case "remove-by-view": {
        if (!message.workspaceId || !message.viewId) return;
        applyRemoval((s) => s.workspaceId === message.workspaceId && s.viewId === message.viewId);
        break;
      }
      case "remove-by-workspace": {
        if (!message.workspaceId) return;
        applyRemoval((s) => s.workspaceId === message.workspaceId);
        break;
      }
      case "clear-sessions": {
        const ids = new Set(message.sessionIds);
        applyRemoval(
          (s) =>
            ids.has(s.id) &&
            (!message.activityOnly ||
              (!needsNotificationAttention(s) && !needsNotificationReview(s) && !isNotificationSnoozed(s))),
        );
        break;
      }
    }
  }
  // Incremented whenever something (e.g. a keyboard shortcut) explicitly
  // wants the dock focused. The component watches this counter and calls
  // focus() — a ref-bump is used so repeated requests retrigger even when
  // pinned/open state hasn't changed.
  const focusRequestSignal = ref(0);
  // Purely transient UI seam for "open the dock on tab X" (the hero's running-
  // agent chip uses it). Same counter pattern as focusRequestSignal: the
  // requested tab plus a bumped signal so a repeat press retriggers even when
  // nothing else changed. Nothing here is persisted, nothing enters `sessions`,
  // and no thread state or badge is touched.
  const requestedPanelTab = ref("");
  const panelTabRequestSignal = ref(0);
  const requestedPanelSessionId = ref("");
  const requestedPanelSessionEventId = ref("");
  const requestedPanelSessionAction = ref<"show" | "open-terminal">("show");
  const panelSessionRequestSignal = ref(0);
  // Transient toast payload. Lives in the store (not in a composable) so any
  // part of the app can trigger a toast via showError/showToast without
  // threading a ref through prop drilling or custom event buses.
  // `viewId` rides along so a sticky toast (kind "question") can watch its own
  // thread and disappear when the backend alert clears.
  type ToastPayload = NotificationEvent & {
    category: string;
    viewId?: string;
    /** Exact notification thread for activation in another window/native notice. */
    sessionId?: string;
    /**
     * The backend `alertId` this toast was built from, when it had one.
     *
     * A sticky question toast needs to know when ITS OWN question is over, and
     * the thread's state cannot tell it: the backend keeps one alert per panel,
     * so a second question replaces the first while the thread stays
     * `waiting` — leaving the old text on screen and the new one queued behind
     * a toast that would never resolve.
     */
    sourceAlertId?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    meta?: Record<string, any> | null;
  };
  const latestToast = ref<ToastPayload | null>(null);
  /**
   * Toasts held back while a `question` occupies the slot.
   *
   * `latestToast` is one shared ref, so before this queue any later arrival —
   * a completion, an error, another question — overwrote the toast in place.
   * For a `question` that is a real loss: its toast is deliberately sticky
   * because the agent is blocked until the user answers, and it would vanish
   * without ever having been clicked, closed or resolved.
   *
   * Bounded, because the point is not to replay an evening's worth of alerts
   * once a question is finally answered — the Notification Center already
   * holds all of them.
   */
  const toastQueue = ref<ToastPayload[]>([]);
  // Sticky errors share the background lifecycle only when raised for background activity.
  const persistentToasts = ref<PersistentToast[]>([]);

  // Native WebViews can stay visible to the DOM while the host is in the
  // background. Wait for both signals before accepting new overlays.
  let hostVisible = true;
  let mobileHidden = false;
  let mobileForegroundStartedAt = Date.now();
  let mobileResumedAt = 0;
  const mobileForegroundGeneration = ref(0);

  function clearBackgroundToasts(): void {
    latestToast.value = null;
    toastQueue.value = [];
    persistentToasts.value = persistentToasts.value.filter((toast) => !toast.background);
  }

  function resetBackgroundToasts(): void {
    clearBackgroundToasts();
    mobileForegroundStartedAt = Date.now();
    mobileForegroundGeneration.value++;
  }

  if (typeof document !== "undefined" && typeof window !== "undefined") {
    const updateVisibility = () => {
      const hidden = !hostVisible || (isMobileNotificationClient() && document.hidden);
      if (hidden === mobileHidden) return;
      mobileHidden = hidden;
      if (hidden) {
        clearBackgroundToasts();
      } else {
        resetBackgroundToasts();
        mobileResumedAt = mobileForegroundStartedAt;
      }
    };
    const onHostVisibility = (event: Event) => {
      const visible = (event as CustomEvent<{ visible?: unknown }>).detail?.visible;
      if (typeof visible !== "boolean") return;
      hostVisible = visible;
      updateVisibility();
    };
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("strideterm:host-visibility", onHostVisibility);
    onScopeDispose(() => {
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("strideterm:host-visibility", onHostVisibility);
    });
  }

  const app = useAppStore();
  const activeProfile = () => app.myActiveProfileId || app.activeProfile?.id || "default";
  watch(
    activeProfile,
    () => {
      if (isNativeNotificationClient()) resetBackgroundToasts();
    },
    { flush: "sync" },
  );

  /** Native overlays announce events from this foreground visit to this profile. */
  function canPresentBackgroundToast(occurredAt: string | null | undefined): boolean {
    return (
      !isNativeNotificationClient() || (!mobileHidden && Date.parse(occurredAt ?? "") >= mobileForegroundStartedAt)
    );
  }

  function canPresentBackgroundTransition(generation: number): boolean {
    return !isNativeNotificationClient() || (!mobileHidden && generation === mobileForegroundGeneration.value);
  }

  function predatesMobileResume(occurredAt: number): boolean {
    return mobileResumedAt > 0 && occurredAt < mobileResumedAt;
  }

  const MAX_QUEUED_TOASTS = 5;

  /**
   * Show a toast, or queue it behind an unanswered question.
   *
   * Every toast source goes through here — alert capture, `showError`, the
   * update-available notice, review notifications — so the protected slot
   * cannot be bypassed by writing `latestToast` directly.
   */
  function pushToast(entry: ToastPayload): void {
    if (mobileHidden) return;
    if (!toastIsEligible(entry)) return;
    if (latestToast.value && !toastIsEligible(latestToast.value)) promoteNextToast();
    const current = latestToast.value;
    if (current && current.kind === "question" && current.id !== entry.id) {
      // …except when the newcomer is that panel's NEXT question. The backend
      // holds one alert per panel, so question B arriving means question A is
      // no longer being asked; queueing B would keep a dead question on screen
      // and hide the live one behind it.
      const replacesCurrentQuestion =
        entry.kind === "question" &&
        Boolean(sessionForToast(entry)) &&
        sessionForToast(entry)?.id === sessionForToast(current)?.id;
      if (!replacesCurrentQuestion) {
        if (!toastQueue.value.some((queued) => queued.id === entry.id)) {
          toastQueue.value = [...toastQueue.value, entry].slice(-MAX_QUEUED_TOASTS);
        }
        return;
      }
    }
    latestToast.value = entry;
  }

  /**
   * Clear the visible toast and promote the next queued one, if any. Called
   * when the toast is dismissed — by the user, by its own timer, or by the
   * backend alert clearing under a sticky question.
   */
  function dismissToast(): void {
    promoteNextToast();
  }
  /**
   * Backend `alertId`s present in the latest attention payload.
   *
   * Written by the capture composable on every payload, read by the sticky
   * question toast to decide whether the question it is showing is still being
   * asked. Identity, not thread state: the same panel can raise a second
   * question while the first one's toast is up.
   */
  const liveAlertIds = ref<string[]>([]);

  function setLiveAlertIds(ids: string[]): void {
    liveAlertIds.value = ids;
  }

  const notificationCenterView = ref({
    visible: false,
    alertsActive: false,
    profileId: "",
    sessionIds: [] as string[],
  });

  function setNotificationCenterView(view: typeof notificationCenterView.value): void {
    notificationCenterView.value = view;
    if (!view.visible || !view.alertsActive) return;
    // A collapsed Activity section cannot stand in for an error popup. Once
    // the user expands it, remove only popups for rows actually presented.
    for (const toast of persistentToasts.value) {
      if (toast.sessionId && toast.profileId === view.profileId && view.sessionIds.includes(toast.sessionId)) {
        dismissPersistentToast(toast.id);
      }
    }
    if (!latestToast.value) return;
    const session = sessionForToast(latestToast.value);
    if (session && isNotificationSessionVisibleInAlerts(session.id, view.profileId)) removeToastForSession(session.id);
  }

  function isNotificationSessionVisibleInAlerts(sessionId: string, profileId: string): boolean {
    const view = notificationCenterView.value;
    return Boolean(
      sessionId &&
      profileId &&
      view.visible &&
      view.alertsActive &&
      view.profileId === profileId &&
      view.sessionIds.includes(sessionId),
    );
  }

  function sessionForToast(entry: ToastPayload | null | undefined): NotificationSession | undefined {
    if (!entry) return undefined;
    const explicitThreadId = entry.meta?.threadId;
    if (explicitThreadId) {
      const byThread = sessions.value.find((session) => session.id === explicitThreadId);
      if (byThread) return byThread;
    }
    const matches = sessions.value.filter((session) =>
      session.events.some(
        (event) =>
          event.id === entry.id ||
          Boolean(entry.sourceAlertId && event.sourceAlertId === entry.sourceAlertId) ||
          Boolean(entry.meta?.sourceEventId && event.id === entry.meta.sourceEventId),
      ),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  function shouldInterruptBackground(
    eventId: string,
    options: { actionable?: boolean; explicitOptIn?: boolean } = {},
  ): boolean {
    const session = sessions.value.find((candidate) => candidate.events.some((event) => event.id === eventId));
    if (!session || session.state === "resolved" || isNotificationSnoozed(session)) return false;
    const app = useAppStore();
    const activeProfileId = app.myActiveProfileId || app.activeProfile?.id || "default";
    const workspaceProfileId = app.payload?.appState?.workspaces?.find(
      (workspace) => workspace.id === session.workspaceId,
    )?.profileId;
    const profileId = session.meta?.profileId || workspaceProfileId || "";
    if (profileId && profileId !== activeProfileId) return false;
    const notifications = (
      app.payload?.appState?.settings as { notifications?: { notifyOnActivity?: boolean } } | undefined
    )?.notifications;
    if (
      profileId &&
      isNotificationSessionVisibleInAlerts(session.id, profileId) &&
      typeof document !== "undefined" &&
      document.hasFocus()
    )
      return false;
    const actionable = options.actionable ?? (needsNotificationAttention(session) || needsNotificationReview(session));
    return Boolean(actionable || options.explicitOptIn || notifications?.notifyOnActivity === true);
  }

  function notificationSessionIdForEvent(eventId: string): string {
    return sessions.value.find((candidate) => candidate.events.some((event) => event.id === eventId))?.id || "";
  }

  function isNotificationSessionSnoozed(sessionId: string): boolean {
    const session = sessions.value.find((candidate) => candidate.id === sessionId);
    return Boolean(session && isNotificationSnoozed(session));
  }

  const THREADED_BACKGROUND_TOAST_CATEGORIES = new Set([
    "terminal",
    "task",
    "rate-limit",
    "jira",
    "review",
    "sandbox",
    "review-trust",
    "automation",
  ]);

  function toastIsEligible(entry: ToastPayload): boolean {
    if (entry.sourceAlertId && !canPresentBackgroundToast(entry.at)) return false;
    if (!THREADED_BACKGROUND_TOAST_CATEGORIES.has(entry.category)) return true;
    const session = sessionForToast(entry);
    if (!session) {
      // Older and direct-feedback callers may still use the shared toast
      // slot without a notification thread identity. Preserve that path;
      // source-backed background toasts must resolve to their own thread.
      return !entry.sourceAlertId && !entry.meta?.threadId && !entry.meta?.profileId;
    }
    // Review trust and sandbox requests use the persisted alert identity for history only.
    if (session.events[0]?.sourceAlertId && !canPresentBackgroundToast(entry.at)) return false;
    if (session.state === "resolved" || isNotificationSnoozed(session)) return false;
    const app = useAppStore();
    const activeProfileId = app.myActiveProfileId || app.activeProfile?.id || "default";
    const workspaceProfileId = app.payload?.appState?.workspaces?.find(
      (workspace) => workspace.id === session.workspaceId,
    )?.profileId;
    const profileId = String(session.meta?.profileId || workspaceProfileId || entry.meta?.profileId || "");
    if (profileId && profileId !== activeProfileId) return false;
    if (isNotificationSessionVisibleInAlerts(session.id, profileId)) return false;
    if (entry.kind === "question") {
      if (session.state !== "waiting") return false;
      if (entry.sourceAlertId && !liveAlertIds.value.includes(entry.sourceAlertId)) return false;
    }
    // Queued notices must still be the current event in their thread when
    // they reach the toast slot. This drops replaced questions and stale
    // review/check events without relying on a reused view id.
    return session.events[0]?.id === entry.id;
  }

  function promoteNextToast(): void {
    let next: ToastPayload | undefined;
    const remaining = [...toastQueue.value];
    while (remaining.length) {
      const candidate = remaining.shift()!;
      if (toastIsEligible(candidate)) {
        next = candidate;
        break;
      }
    }
    toastQueue.value = remaining;
    latestToast.value = next || null;
  }

  function removeToastForSession(sessionId: string): void {
    toastQueue.value = toastQueue.value.filter((entry) => sessionForToast(entry)?.id !== sessionId);
    if (sessionId && sessionForToast(latestToast.value)?.id === sessionId) promoteNextToast();
  }

  // Back-compat computed: a flat `items` list still exposed so older
  // consumers (and tests) can iterate per-event.  New UI reads `sessions`.
  const items = computed(() => {
    const flat: Array<{
      id: string;
      title: string;
      body: string;
      kind: NotificationKind;
      tier: number;
      urgency: NotificationUrgency;
      workspaceId: string;
      workspaceName: string;
      tabName: string;
      viewId: string;
      at: string;
      read: boolean;
    }> = [];
    for (const s of sessions.value) {
      for (const ev of s.events) {
        flat.push({
          id: ev.id,
          title: ev.title,
          body: ev.body,
          kind: ev.kind,
          tier: ev.tier,
          urgency: ev.urgency,
          workspaceId: s.workspaceId,
          workspaceName: s.workspaceName,
          tabName: s.tabName,
          viewId: s.viewId,
          at: ev.at,
          read: s.state !== "waiting" && s.state !== "snoozed",
        });
      }
    }
    return flat;
  });

  // Legacy unread state is used by history callers. The bell uses the profile inbox.
  const unreadCount = computed(() =>
    sessions.value.reduce((acc, s) => acc + (s.state === "waiting" || s.state === "finished" ? 1 : 0), 0),
  );

  const waitingSessions = computed(() => sessions.value.filter((s) => s.state === "waiting"));
  const finishedSessions = computed(() => sessions.value.filter((s) => s.state === "finished"));
  const resolvedSessions = computed(() => sessions.value.filter((s) => s.state === "resolved"));

  function setState(sessionRef: string | NotificationSession, newState: NotificationState): void {
    const s = typeof sessionRef === "string" ? sessions.value.find((x) => x.id === sessionRef) : sessionRef;
    if (!s) return;
    s.state = newState;
    if (newState === "resolved") s.snoozedUntil = 0;
    sessions.value = [...sessions.value];
    saveHistory();
    const sourceAlertId = s.events[0]?.sourceAlertId;
    broadcastSync({ type: "set-state", sessionIds: [s.id], state: newState, ...(sourceAlertId && { sourceAlertId }) });
    if (newState === "resolved") removeToastForSession(s.id);
  }

  function applyReviewed(session: NotificationSession, event: NotificationEvent): void {
    event.reviewed = true;
    if (session.events[0] === event) {
      session.state = "resolved";
      session.snoozedUntil = 0;
      removeToastForSession(session.id);
    }
    sessions.value = [...sessions.value];
    saveHistory();
  }

  function markNotificationReviewed(sessionId: string, sourceAlertId?: string): void {
    const session = sessions.value.find((candidate) => candidate.id === sessionId);
    if (!session) return;
    const event = session.events[0];
    if (!needsNotificationReview(session) || (sourceAlertId && event.sourceAlertId !== sourceAlertId)) return;
    applyReviewed(session, event);
    broadcastSync({ type: "reviewed", sessionId: session.id, eventId: event.id, sourceAlertId: event.sourceAlertId });
  }

  function pendingResultId(viewId: string): string | undefined {
    return sessions.value.find((s) => s.viewId === viewId && needsNotificationReview(s))?.events[0]?.id;
  }

  // Use only for explicit workspace visits. Startup and intermediate
  // workspace switches on the way to a different tab must not count.
  async function visitWorkspace(workspaceId: string, activate: (id: string) => Promise<void>): Promise<void> {
    const app = useAppStore();
    const results = sessions.value.filter(needsNotificationReview).map((s) => ({
      viewId: s.viewId,
      eventId: s.events[0].id,
    }));
    await activate(workspaceId);
    if (app.myActiveWorkspaceId !== workspaceId || !app.activeSessionId) return;
    const visited = results.find((result) => result.viewId === app.activeSessionId);
    if (visited) void reviewResult(visited.viewId, visited.eventId);
  }

  // Capture the event before navigation. A later result in the same terminal
  // must survive both a slow tab switch and a slow backend acknowledgement.
  const reviewing = new Set<string>();
  async function reviewResult(viewId: string, eventId = pendingResultId(viewId)): Promise<void> {
    if (!eventId || reviewing.has(eventId)) return;
    const session = sessions.value.find((s) => s.viewId === viewId && s.events[0]?.id === eventId);
    if (!session || !needsNotificationReview(session)) return;
    const sourceAlertId = session.events[0].sourceAlertId;
    const expectedAlertId = stableBackendAlertId(sourceAlertId);
    reviewing.add(eventId);
    try {
      // Retire this exact source so clearing history and reloading can't
      // restore it. An old backend without stable ids can only be marked locally.
      const alertSessionId = session.meta?.alertSessionId || viewId;
      // An idle prompt can replace the source on the backend while the result
      // stays in local history. Acknowledge only the event the user saw.
      if (expectedAlertId && (await requestAlertClear(alertSessionId, { expectedAlertId })) === "unknown") {
        throw new Error("The server did not confirm that the result was cleared.");
      }
      if (sessions.value.find((s) => s.id === session.id)?.events[0]?.id === eventId) {
        markNotificationReviewed(session.id, sourceAlertId);
      }
    } catch (error) {
      showError("Could not mark result reviewed", error);
    } finally {
      reviewing.delete(eventId);
    }
  }

  function snooze(sessionId: string, ms = 600_000): void {
    const s = sessions.value.find((x) => x.id === sessionId);
    if (!s) return;
    s.snoozedUntil = Date.now() + ms;
    sessions.value = [...sessions.value];
    saveHistory();
    broadcastSync({
      type: "snooze",
      sessionId: s.id,
      snoozedUntil: s.snoozedUntil,
      sourceAlertId: s.events[0]?.sourceAlertId,
    });
    removeToastForSession(s.id);
  }

  /** Remove a reminder's time gate without changing the thread's lifecycle. */
  function unsnooze(sessionId: string): void {
    const s = sessions.value.find((x) => x.id === sessionId);
    if (!s || s.snoozedUntil === 0) return;
    s.snoozedUntil = 0;
    sessions.value = [...sessions.value];
    saveHistory();
    broadcastSync({ type: "snooze", sessionId: s.id, snoozedUntil: 0, sourceAlertId: s.events[0]?.sourceAlertId });
  }

  function markAllRead(filter?: SessionFilter): void {
    const changedIds: string[] = [];
    for (const s of sessions.value) {
      if (filter && !filter(s)) continue;
      if (s.state === "waiting" || s.state === "finished") {
        s.state = "resolved";
        changedIds.push(s.id);
      }
    }
    if (changedIds.length > 0) {
      sessions.value = [...sessions.value];
      saveHistory();
      broadcastSync({ type: "set-state", sessionIds: changedIds, state: "resolved" });
    }
  }

  /**
   * Profile-aware unread count. The bare `unreadCount` computed sums every
   * session in the process-shared store; callers that should only see their
   * own profile pass a predicate (e.g. App.vue bell, NotificationCenter
   * header) so the badge doesn't light up for alerts the user can't see.
   */
  function unreadCountFor(filter: SessionFilter): number {
    let n = 0;
    for (const s of sessions.value) {
      if (!filter(s)) continue;
      if (s.state === "waiting" || s.state === "finished") n += 1;
    }
    return n;
  }

  function markRead(sessionId: string): void {
    setState(sessionId, "resolved");
  }

  /**
   * Ordinary terminal waits can clear on input. Explicit questions and blocked
   * tasks need a source update or an explicit action in the inbox. Typing in a
   * menu or composing an answer does not confirm that an agent received it.
   *
   * `data` is the raw PTY write; passive traffic (mouse tracking, focus
   * in/out) is filtered out by the same predicate the backend uses to decide
   * whether a write should pause a running task.
   *
   * Cheap by design: this runs on every keystroke, so the common case (no
   * unacked thread for this session) exits after one scan and does no work.
   */
  function resolveByEngagement(sessionId: string, data: string): void {
    if (!sessionId) return;
    const targets = sessions.value.filter(
      (s) =>
        s.viewId === sessionId &&
        (s.state === "waiting" || s.state === "finished" || needsNotificationReview(s)) &&
        !isPendingNotificationQuestion(s) &&
        !(s.category === "task" && s.state === "waiting"),
    );
    if (targets.length === 0) return;
    if (!hasMeaningfulUserInput(data)) return;
    const result = targets.find(needsNotificationReview);
    if (result) {
      void reviewResult(sessionId, result.events[0].id);
      return;
    }
    const expectedAlertId = stableBackendAlertId(targets[0]?.events[0]?.sourceAlertId);
    const previousStates = expectedAlertId
      ? targets.map((session) => ({
          sessionId: session.id,
          eventId: session.events[0]?.id,
          state: session.state,
        }))
      : [];
    for (const s of targets) setState(s.id, "resolved");
    // Engagement, not a dismissal — same signal the notification center's
    // "Jump" sends, so backend adaptive suppression learns the user acted on
    // this alert. Fire-and-forget: the local state is already resolved and a
    // failed RPC must not resurrect the badge.
    clearOnBackend(sessionId, { dismissed: false, expectedAlertId })
      .then((cleared) => {
        if (cleared || !expectedAlertId) return;
        // The backend returned a different live alert for this terminal. Put
        // back only the event this keystroke attempted to clear; if capture
        // already inserted a newer event into its thread, leave that state
        // alone for the normal reconciliation path.
        for (const previous of previousStates) {
          const current = sessions.value.find((session) => session.id === previous.sessionId);
          if (current?.state === "resolved" && current.events[0]?.id === previous.eventId) {
            setState(current.id, previous.state);
          }
        }
      })
      .catch(() => {});
  }

  function removeInternal(sessionIdOrEventId: string): void {
    // Accept either a thread id or a legacy event id (back-compat with old UI).
    const before = sessions.value.length;
    sessions.value = sessions.value.filter((s) => {
      if (s.id === sessionIdOrEventId) return false;
      return true;
    });
    if (sessions.value.length === before) {
      // Try per-event removal (legacy item id).
      sessions.value = sessions.value
        .map((s) => ({ ...s, events: s.events.filter((ev) => ev.id !== sessionIdOrEventId) }))
        .filter((s) => s.events.length > 0);
    }
    saveHistory();
  }

  function remove(sessionIdOrEventId: string): void {
    removeInternal(sessionIdOrEventId);
    broadcastSync({ type: "remove", id: sessionIdOrEventId });
  }

  /**
   * Drop every session matching `doomed`, persisting only when something
   * actually changed; returns whether it did.
   *
   * The changed-only guard is what makes duplicate delivery harmless. The same
   * removal reaches a window twice — once as the runtime's authoritative event,
   * once as a sibling window's BroadcastChannel echo — and the second pass must
   * not re-broadcast (an endless echo between two windows) or rewrite
   * localStorage for nothing.
   */
  function applyRemoval(doomed: SessionFilter): boolean {
    const next = sessions.value.filter((s) => !doomed(s));
    if (next.length === sessions.value.length) return false;
    sessions.value = next;
    saveHistory();
    return true;
  }

  /**
   * Drop the history of one removed panel.
   *
   * Keyed on (workspaceId, viewId) rather than viewId alone: a view id is only
   * unique within its workspace, so a legacy or custom id that repeats in
   * another workspace would take that workspace's history down with it.
   */
  function removeByViewId(workspaceId: string, viewId: string): void {
    if (!workspaceId || !viewId) return;
    if (!applyRemoval((s) => s.workspaceId === workspaceId && s.viewId === viewId)) return;
    broadcastSync({ type: "remove-by-view", workspaceId, viewId });
  }

  /**
   * Drop the history of a removed workspace — every thread, resolved ones
   * included. The workspace no longer exists, so nothing in those threads can
   * be jumped to, and an unstamped session left behind would lose the workspace
   * its owning profile was inferred from and start showing in every profile.
   */
  function removeByWorkspaceId(workspaceId: string): void {
    if (!workspaceId) return;
    if (!applyRemoval((s) => s.workspaceId === workspaceId)) return;
    broadcastSync({ type: "remove-by-workspace", workspaceId });
  }

  function removeGitHubReviewNotifications(connectionId: string, profileId: string): void {
    const matches = (entry: Pick<NotificationSession, "category"> & { meta?: NotificationSession["meta"] }) => {
      const meta = entry.meta;
      if (entry.category !== "review" || meta?.provider !== "github" || meta.profileId !== profileId) return false;
      const prKey = typeof meta.prKey === "string" ? meta.prKey : "";
      const legacyConnectionId = /^(.+):[^:]+\/[^:]+:\d+$/.exec(prKey)?.[1];
      return (meta.connectionId || legacyConnectionId) === connectionId;
    };
    const removed = sessions.value.filter(matches);
    if (removed.length && applyRemoval(matches)) {
      broadcastSync({ type: "clear-sessions", sessionIds: removed.map(({ id }) => id) });
    }
    toastQueue.value = toastQueue.value.filter((toast) => !matches(toast));
    if (latestToast.value && matches(latestToast.value)) dismissToast();
  }

  /**
   * Reconnect reconciliation for workspace-level history.
   *
   * The lifecycle event is transient, so a renderer that was disconnected when a
   * workspace disappeared never sees it. Call this only with an AUTHORITATIVE
   * workspace list — an accepted broadcast, the bootstrap/reconnect getState
   * result, or an API response — never with a locally composed optimistic
   * delete payload or a snapshot the coreRevision gate rejected. Absence from
   * one of those is not proof of deletion, and the history it would remove
   * cannot be recovered.
   *
   * Desktop payloads carry the GLOBAL workspace list, so absence proves
   * deletion. A remote protocol-v2 payload carries only the viewer's own
   * profile, so absence proves deletion only for a session stamped with that
   * same profile — a foreign-profile or unstamped session is retained, since
   * from a partial payload the two are indistinguishable from a deleted one.
   */
  function reconcileWorkspaces(
    liveWorkspaceIds: Set<string>,
    { partialByProfile, viewerProfileId }: { partialByProfile: boolean; viewerProfileId: string | null },
  ): void {
    if (partialByProfile && !viewerProfileId) return;
    const doomedIds = new Set(
      sessions.value
        .filter((s) => {
          if (!s.workspaceId) return false;
          if (liveWorkspaceIds.has(s.workspaceId)) return false;
          if (partialByProfile && String(s.meta?.profileId || "") !== viewerProfileId) return false;
          return true;
        })
        .map((s) => s.id),
    );
    if (doomedIds.size === 0) return;
    applyRemoval((s) => doomedIds.has(s.id));
    // Explicit ids, matching clearAll: a blanket message would also wipe
    // sessions a sibling window holds that this window never had a payload for.
    broadcastSync({ type: "clear-sessions", sessionIds: [...doomedIds] });
  }

  function clearAll(filter?: SessionFilter): void {
    let removedIds: string[];
    if (filter) {
      removedIds = sessions.value.filter((s) => filter(s)).map((s) => s.id);
      sessions.value = sessions.value.filter((s) => !filter(s));
    } else {
      removedIds = sessions.value.map((s) => s.id);
      sessions.value = [];
    }
    saveHistory();
    // Broadcast explicit ids — a blanket "clear everything" would also wipe
    // OTHER-profile sessions a sibling window holds that this window never saw.
    if (removedIds.length > 0) {
      broadcastSync({ type: "clear-sessions", sessionIds: removedIds });
    }
    // Also clear backend attention alerts (bells on tabs/workspaces). The
    // server resolves which profile to clear from the caller's bound
    // session, so the request body stays empty regardless of `filter`.
    import("./app.js")
      .then(({ useAppStore }) => {
        const appStore = useAppStore();
        const api = appStore.getApi();
        if (api?.clearAllAttention) {
          (api.clearAllAttention() as Promise<unknown>)
            .then((nextPayload) => {
              if (nextPayload) appStore.adoptPayload(nextPayload as StatePayload);
            })
            .catch((err: unknown) => showError("Clear all failed", err));
        }
      })
      .catch(() => {});
  }

  /** Clear only quiet history for a profile; outstanding and snoozed work stays intact. */
  function clearActivity(filter?: SessionFilter): void {
    const removedIds = sessions.value
      .filter(
        (session) =>
          (!filter || filter(session)) &&
          !needsNotificationAttention(session) &&
          !needsNotificationReview(session) &&
          !isNotificationSnoozed(session),
      )
      .map((session) => session.id);
    if (!removedIds.length) return;
    const removed = new Set(removedIds);
    applyRemoval((session) => removed.has(session.id));
    broadcastSync({ type: "clear-sessions", sessionIds: removedIds, activityOnly: true });
  }

  /**
   * Clear a session's backend alert entry. `dismissed` distinguishes Jump
   * (engagement — dismissed=false) from Dismiss (no engagement — dismissed=true).
   * Backend uses the flag to feed adaptive suppression (plan § 3.2.6).
   */
  async function clearOnBackend(
    sessionId: string,
    options: { dismissed?: boolean; expectedAlertId?: string } = {},
  ): Promise<boolean> {
    return (await requestAlertClear(sessionId, options)) === "cleared";
  }

  async function requestAlertClear(
    sessionId: string,
    { dismissed = false, expectedAlertId }: { dismissed?: boolean; expectedAlertId?: string },
  ): Promise<AlertClearOutcome> {
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    const api = appStore.getApi();
    // A missing RPC (older backend / transport without this method) is a
    // genuine no-op — nothing to clear. But a real RPC failure must propagate
    // so the caller's runWithToast can surface it; swallowing it would let the
    // UI mark the notification resolved while the backend alert stays active.
    if (!api?.clearAlertForSession) return "cleared";
    const next = await (
      api.clearAlertForSession as (
        id: string,
        opts: { dismissed: boolean; expectedAlertId?: string },
      ) => Promise<unknown>
    )(sessionId, { dismissed, ...(expectedAlertId ? { expectedAlertId } : {}) });
    if (!next) return "cleared";
    const payload = next as StatePayload;
    const outcome = expectedAlertId ? alertClearOutcome(payload, sessionId, expectedAlertId) : "cleared";
    appStore.adoptPayload(payload);
    return outcome;
  }

  function togglePanel(): void {
    panelOpen.value = !panelOpen.value;
  }

  function closePanel(): void {
    panelOpen.value = false;
  }

  function togglePin(): void {
    if (isMobileViewport.value) return;
    pinned.value = !pinned.value;
    savePinned(pinned.value);
    // The panel stays visible through `pinned` when pinned, and closes when
    // unpinned.
    panelOpen.value = false;
  }

  function requestFocus(): void {
    focusRequestSignal.value += 1;
  }

  /** Show the dock (if it isn't pinned open already) on a specific tab. */
  function openPanelOnTab(tab: string): void {
    requestedPanelTab.value = tab;
    panelTabRequestSignal.value += 1;
    if (!pinned.value) panelOpen.value = true;
  }

  function openPanelOnSession(sessionId: string): void {
    requestedPanelSessionId.value = sessionId;
    requestedPanelSessionEventId.value = "";
    requestedPanelSessionAction.value = "show";
    panelSessionRequestSignal.value += 1;
    if (!pinned.value) panelOpen.value = true;
  }

  /** Ask the notification center to route through its existing terminal navigation path, without opening it first. */
  function requestOpenTerminalForSession(sessionId: string, eventId = ""): void {
    requestedPanelSessionId.value = sessionId;
    requestedPanelSessionEventId.value = eventId;
    requestedPanelSessionAction.value = "open-terminal";
    panelSessionRequestSignal.value += 1;
  }

  // Every error toast — showError, pushPersistentToast, pushEphemeralToast —
  // also lands in strideterm.log, so a failure the user was shown can be
  // traced afterwards. The raw text is kept (IPC channel included); the toast
  // shows it without Electron's "Error invoking remote method" prefix.
  function recordFailure(title: string, body: string, workspaceId = ""): void {
    rlog("warn", `[toast] ${title}`, workspaceId ? { message: body, workspaceId } : { message: body });
  }

  // Surface an app-level error in history and keep its toast until the user
  // dismisses it. Callers should
  // use this instead of `console.error` for anything the user needs to act
  // on or recover from — failed IPC, backend validation errors, etc.
  //
  // `profileId` scopes the entry to a single profile so a window viewing
  // profile B doesn't show errors raised in profile A. Callers acting on a
  // specific workspace should pass that workspace's `profileId`.
  function showError(
    title: string,
    error: unknown,
    {
      workspaceId = "",
      workspaceName = "",
      profileId = "",
      viewId = "",
      backgroundOccurredAt,
    }: {
      workspaceId?: string;
      workspaceName?: string;
      profileId?: string;
      viewId?: string;
      backgroundOccurredAt?: string | null;
    } = {},
  ): NotificationEvent {
    const rawMessage = errorMessage(error, "Action failed");
    const body = readableGitHubFailure(userFacingMessage(rawMessage, "Action failed"));
    const effectiveProfileId =
      profileId || useAppStore().myActiveProfileId || notificationCenterView.value.profileId || "default";
    const dedupeKey = [effectiveProfileId, workspaceId, title].join("|");
    const entry =
      sessions.value.flatMap((session) => session.events).find((event) => event.dedupeKey === dedupeKey) ||
      addEvent({
        title,
        body,
        details: { rawError: rawMessage, ...(workspaceName ? { workspaceTitle: workspaceName } : {}) },
        dedupeKey,
        kind: "error",
        tier: 1,
        urgency: "normal",
        workspaceId,
        workspaceName,
        // Where a click on the error leads: the thing that failed, when the caller knows it.
        ...(viewId ? { viewId } : {}),
        category: "error",
        meta: { profileId: effectiveProfileId },
        threadKey: dedupeKey,
      });
    if (backgroundOccurredAt === undefined || canPresentBackgroundToast(backgroundOccurredAt)) {
      pushPersistentToast({
        title,
        body,
        kind: "error",
        profileId: effectiveProfileId,
        workspaceId,
        details: { rawError: rawMessage, ...(workspaceName ? { workspaceTitle: workspaceName } : {}) },
        dedupeKey,
        background: backgroundOccurredAt !== undefined,
      });
    }
    return entry;
  }

  /**
   * Push a sticky toast. Returns the id so the caller can dismiss it
   * programmatically (e.g. once the underlying problem is resolved). The
   * toast also lands as a persistent dock entry so it survives page reload.
   *
   * `profileId` scopes the mirrored dock entry to a single profile —
   * without it, the unknown-owner pass-through in useNotificationProfileScope
   * would surface this error in every profile's notification panel.
   * Persistent toasts themselves render globally (they're system-level
   * "needs action" indicators that should stay visible across switches).
   */
  function pushPersistentToast({
    title,
    body,
    kind = "error",
    copyPath = "",
    profileId = "",
    details,
    dedupeKey = "",
    workspaceId = "",
    action,
    background = false,
  }: {
    title: string;
    body: string;
    kind?: NotificationKind;
    copyPath?: string;
    profileId?: string;
    details?: { rawError?: string; workspaceTitle?: string; path?: string };
    dedupeKey?: string;
    workspaceId?: string;
    action?: PersistentToast["action"];
    background?: boolean;
  }): string {
    const eventDetails = details || (copyPath ? { path: copyPath } : undefined);
    if (kind === "error") {
      recordFailure(title, eventDetails?.rawError || body, workspaceId);
      body = userFacingMessage(body) || body;
    }
    const current = dedupeKey ? persistentToasts.value.find((toast) => toast.dedupeKey === dedupeKey) : undefined;
    const id = current?.id || crypto.randomUUID();
    const toastProfileId = profileId || useAppStore().myActiveProfileId || notificationCenterView.value.profileId;
    const at = new Date().toISOString();
    const existingEvent = dedupeKey
      ? sessions.value.flatMap((session) => session.events).find((event) => event.dedupeKey === dedupeKey)
      : undefined;
    const existingSession = existingEvent
      ? sessions.value.find((session) => session.events.includes(existingEvent))
      : undefined;
    if (existingEvent && existingSession) {
      existingEvent.title = title;
      existingEvent.body = body;
      existingEvent.details = eventDetails;
      existingEvent.at = at;
      existingSession.events = [existingEvent, ...existingSession.events.filter((event) => event !== existingEvent)];
      existingSession.latestAt = at;
      existingSession.workspaceName = eventDetails?.workspaceTitle || existingSession.workspaceName;
      existingSession.meta = {
        ...(existingSession.meta || {}),
        ...(toastProfileId ? { profileId: toastProfileId } : {}),
      };
      sessions.value = [existingSession, ...sessions.value.filter((session) => session !== existingSession)].sort(
        (a, b) => b.latestAt.localeCompare(a.latestAt),
      );
      saveHistory();
    }
    // Mirror to the dock so a quick "X" on the toast doesn't lose the error
    // entirely — the user can still find it later in the notification panel.
    if (!existingSession) {
      addEvent({
        title,
        body,
        details: eventDetails,
        dedupeKey,
        kind,
        tier: 1,
        urgency: "normal",
        workspaceId,
        category: "error",
        meta: toastProfileId ? { profileId: toastProfileId } : null,
        threadKey: dedupeKey || title,
      });
    }
    const toastSessionId =
      existingSession?.id ||
      (dedupeKey
        ? sessions.value.find((session) => session.events.some((event) => event.dedupeKey === dedupeKey))?.id
        : "");
    const toast = {
      id,
      title,
      body,
      kind,
      copyPath,
      action,
      dedupeKey,
      details: eventDetails,
      profileId: toastProfileId,
      sessionId: toastSessionId,
      ...(background ? { background } : {}),
      at,
    };
    persistentToasts.value = current
      ? persistentToasts.value.map((item) => (item.id === id ? toast : item))
      : [...persistentToasts.value, toast];
    const view = notificationCenterView.value;
    const sameProfile = Boolean(toastProfileId) && toastProfileId === view.profileId;
    const sessionId = toastSessionId || threadId(workspaceId, "", dedupeKey || title);
    const visible = view.visible && view.alertsActive && sameProfile && view.sessionIds.includes(sessionId);
    if (visible) dismissPersistentToast(id);
    return id;
  }

  function dismissPersistentToast(id: string): void {
    persistentToasts.value = persistentToasts.value.filter((t) => t.id !== id);
  }

  /**
   * Auto-dismissing toast for transient success confirmations. Shares the
   * persistent toast stack so it appears in the same bottom-right slot,
   * but isn't mirrored into the notification panel (each successful Git
   * action would otherwise spam the dock).
   */
  function pushEphemeralToast({
    title,
    body,
    kind = "info",
    durationMs = 4000,
    undo,
  }: {
    title: string;
    body: string;
    kind?: NotificationKind;
    durationMs?: number;
    undo?: PersistentToast["undo"];
  }): string {
    if (kind === "error") {
      recordFailure(title, body);
      body = userFacingMessage(body) || body;
    }
    const id = crypto.randomUUID();
    persistentToasts.value = [
      ...persistentToasts.value,
      { id, title, body, kind, ...(undo ? { undo } : {}), at: new Date().toISOString() },
    ];
    if (durationMs > 0) {
      setTimeout(() => dismissPersistentToast(id), durationMs);
    }
    return id;
  }

  /**
   * Run an async action, turning a rejection into an error toast instead of
   * an unhandled rejection with no user-visible feedback. Returns whether
   * the action succeeded so a caller can decide UI state (e.g. keep a
   * dialog open) without needing its own try/catch.
   */
  async function runWithToast(
    title: string,
    fn: () => Promise<unknown>,
    options: { workspaceId?: string; workspaceName?: string; profileId?: string } = {},
  ): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      showError(title, err, options);
      return false;
    }
  }

  return {
    // State
    sessions,
    items, // back-compat
    panelOpen,
    pinned,
    focusRequestSignal,
    requestedPanelTab,
    panelTabRequestSignal,
    requestedPanelSessionId,
    requestedPanelSessionEventId,
    requestedPanelSessionAction,
    panelSessionRequestSignal,
    latestToast,
    toastQueue,
    pushToast,
    dismissToast,
    liveAlertIds,
    setLiveAlertIds,
    setNotificationCenterView,
    isNotificationSessionVisibleInAlerts,
    canPresentBackgroundToast,
    canPresentBackgroundTransition,
    mobileForegroundGeneration,
    predatesMobileResume,
    shouldInterruptBackground,
    notificationSessionIdForEvent,
    isNotificationSessionSnoozed,
    persistentToasts,
    // Computed
    unreadCount,
    waitingSessions,
    finishedSessions,
    resolvedSessions,
    // Event API
    add,
    addEvent,
    addAlertEvent,
    addHistoricalAlerts,
    findEventBySourceAlertId,
    rewriteEventBySourceAlertId,
    setState,
    snooze,
    unsnooze,
    markAllRead,
    unreadCountFor,
    markRead,
    markNotificationReviewed,
    pendingResultId,
    visitWorkspace,
    reviewResult,
    resolveByEngagement,
    remove,
    removeByViewId,
    removeByWorkspaceId,
    removeGitHubReviewNotifications,
    reconcileWorkspaces,
    clearAll,
    clearActivity,
    clearOnBackend,
    togglePanel,
    closePanel,
    togglePin,
    requestFocus,
    openPanelOnTab,
    openPanelOnSession,
    requestOpenTerminalForSession,
    showError,
    runWithToast,
    pushPersistentToast,
    pushEphemeralToast,
    dismissPersistentToast,
    // Test hook: apply a cross-window sync message as if it arrived via
    // BroadcastChannel (which doesn't deliver within one JS context).
    _applySyncMessageForTest: applySyncMessage,
  };
});
