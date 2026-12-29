import { ref, toRaw } from "vue";
import {
  isNotificationSnoozed,
  kindToState,
  needsNotificationAttention,
  needsNotificationReview,
  threadId,
  type NotificationEvent,
  type NotificationKind,
  type NotificationSession,
  type NotificationUrgency,
} from "./notification-session.js";

const STORAGE_KEY = "strideterm-notifications-v2";
const LEGACY_KEY = "strideterm-notifications";
const MAX_SESSIONS = 200;
const MAX_EVENTS_PER_SESSION = 20;

interface AddEventPayload {
  title: string;
  body?: string;
  details?: { rawError?: string; workspaceTitle?: string; path?: string };
  dedupeKey?: string;
  kind?: NotificationKind;
  tier?: number;
  urgency?: NotificationUrgency;
  workspaceId?: string;
  workspaceName?: string;
  tabName?: string;
  viewId?: string;
  category?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  meta?: Record<string, any> | null;
  /** Source event time. Defaults to now for locally-originated events. */
  occurredAt?: string;
  /** Backend alert identity — see NotificationEvent.sourceAlertId. */
  sourceAlertId?: string;
  /**
   * This event is being replayed from a durable record, not arriving live, so
   * it may well be OLDER than what history already holds — see `addEvent`.
   *
   * The default insert is a prepend, which is right for a live event and wrong
   * for a back-fill that closes a gap in more than one batch: the batches walk
   * DOWNWARDS, so the second one carries older rows than the first, and
   * prepending them reversed the thread, dragged `latestAt` backwards and — at
   * the 20-event and 200-session caps — evicted the genuinely newest entries.
   */
  historical?: boolean;
  /** Names the event's own thread when it belongs to no tab — see `threadId`. */
  threadKey?: string;
  /** Source order for tie-breaking — see NotificationEvent.historyRank. */
  historyRank?: number;
  reviewable?: boolean;
}

/** Payload for the alert-capture entry point, where both fields are required. */
export interface AddAlertEventPayload extends AddEventPayload {
  sourceAlertId: string;
  occurredAt: string;
}

/**
 * The sort key history is ordered by, newest first — see `isNewerEntry`.
 * Both an event and a session reduce to it, so one comparison orders the
 * thread's events and the list of threads alike.
 */
interface HistoryOrder {
  at: string;
  historyRank?: number;
}

/**
 * Is `left` strictly newer than `right` in the history's own ordering?
 *
 * `at` decides; `historyRank` only breaks a tie, and only when both sides
 * carry one. Equal and untied counts as NOT newer, so a chronological insert
 * of equally-stamped events preserves the order they are handed over in.
 */
function isNewerEntry(left: HistoryOrder, right: HistoryOrder): boolean {
  if (left.at !== right.at) return left.at > right.at;
  if (typeof left.historyRank === "number" && typeof right.historyRank === "number") {
    return left.historyRank > right.historyRank;
  }
  return false;
}

/** Where `entry` belongs in a newest-first list. */
function chronologicalIndex<T>(list: T[], orderOf: (_item: T) => HistoryOrder, entry: HistoryOrder): number {
  let index = 0;
  while (index < list.length && isNewerEntry(orderOf(list[index]), entry)) index += 1;
  return index;
}

/** A session sorts by its newest event — which is `events[0]` by construction. */
function sessionOrder(session: NotificationSession): HistoryOrder {
  return { at: session.latestAt, historyRank: session.events[0]?.historyRank };
}

function loadFromStorage(): NotificationSession[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const sessions = JSON.parse(raw) as NotificationSession[];
      // History written before the no-tab rule in kindToState would otherwise
      // keep a stale app error counted as "waiting for you" until dismissed.
      for (const s of sessions) if (s.state === "waiting" && !s.viewId) s.state = "finished";
      return separateLegacyApprovalThreads(sessions);
    }
  } catch {
    // fall through
  }
  // Legacy flat list — drop it. The live payload will repopulate.
  try {
    window.localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* no-op */
  }
  return [];
}

/** Move approval events out of legacy mixed tab threads without changing IDs. */
function separateLegacyApprovalThreads(sessions: NotificationSession[]): NotificationSession[] {
  const result: NotificationSession[] = [];
  let migrated = false;
  for (const session of sessions) {
    const approvals = session.events.filter((event) => event.sourceAlertId?.startsWith("approval:"));
    if (!approvals.length || !session.viewId) {
      result.push(session);
      continue;
    }
    const terminalEvents = session.events.filter((event) => !event.sourceAlertId?.startsWith("approval:"));
    const approvalId = threadId(session.workspaceId, session.viewId, "approval");
    if (!terminalEvents.length && session.id === approvalId) {
      result.push(session);
      continue;
    }
    migrated = true;
    const profileMeta = session.meta?.profileId ? { profileId: session.meta.profileId } : null;
    result.push({
      ...session,
      id: approvalId,
      state: terminalEvents.length ? (session.state === "resolved" ? "resolved" : "finished") : session.state,
      category: "approval",
      meta: terminalEvents.length ? profileMeta : session.meta,
      firstAt: approvals.at(-1)?.at || session.firstAt,
      latestAt: approvals[0]?.at || session.latestAt,
      events: approvals,
      snoozedUntil: terminalEvents.length ? 0 : session.snoozedUntil,
    });
    if (terminalEvents.length) {
      const terminalState =
        session.state === "resolved" || session.snoozedUntil > Date.now()
          ? session.state
          : kindToState(terminalEvents[0].kind, session.viewId);
      result.push({
        ...session,
        state: terminalState,
        category: "terminal",
        meta: profileMeta,
        firstAt: terminalEvents.at(-1)?.at || session.firstAt,
        latestAt: terminalEvents[0]?.at || session.latestAt,
        events: terminalEvents,
      });
    }
  }
  if (!migrated) return sessions;
  return result.sort((left, right) => String(right.latestAt || "").localeCompare(String(left.latestAt || "")));
}

/** Keep every actionable thread; the size limit applies to quiet history. */
function capNotificationSessions(sessions: NotificationSession[]): NotificationSession[] {
  if (sessions.length <= MAX_SESSIONS) return sessions;
  const attention = new Set(
    sessions.filter(
      (session) =>
        needsNotificationAttention(session) || needsNotificationReview(session) || isNotificationSnoozed(session),
    ),
  );
  let activitySlots = MAX_SESSIONS - attention.size;
  return sessions.filter((session) => {
    if (attention.has(session)) return true;
    if (activitySlots <= 0) return false;
    activitySlots -= 1;
    return true;
  });
}

export function createNotificationHistory() {
  const sessions = ref<NotificationSession[]>(loadFromStorage());

  function saveHistory(): void {
    try {
      // Saving a snapshot should not traverse every event through Vue's reactive
      // getters or subscribe the calling watcher to the entire history.
      const snapshot = capNotificationSessions(toRaw(sessions.value)).map((session) => toRaw(session));
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore storage failures.
    }
  }

  /**
   * The insert every entry point funnels through.
   *
   * `retained` says whether the event actually ENTERED the visible history.
   * Both retention caps can drop a REPLAYED event outright — it is placed by
   * its own chronology, so a row older than everything the cap keeps lands
   * past the end — and a dropped event has to be a no-op for everything the
   * user can see. A live event is always the newest thing in its thread, so
   * it is always retained.
   */
  function insertEvent(
    {
      title,
      body = "",
      details,
      dedupeKey,
      kind = "info",
      tier = 1,
      urgency = "normal",
      workspaceId = "",
      workspaceName = "",
      tabName = "",
      viewId = "",
      category = "terminal",
      meta = null,
      occurredAt = "",
      sourceAlertId = "",
      historical = false,
      historyRank,
      threadKey = "",
      reviewable = false,
    }: AddEventPayload,
    persist = saveHistory,
  ): { event: NotificationEvent; retained: boolean } {
    const id = threadId(workspaceId, viewId, threadKey);
    const eventEntry: NotificationEvent = {
      id: crypto.randomUUID(),
      title,
      body,
      ...(details ? { details } : {}),
      ...(dedupeKey ? { dedupeKey } : {}),
      kind,
      tier,
      urgency,
      at: occurredAt || new Date().toISOString(),
      ...(sourceAlertId ? { sourceAlertId } : {}),
      ...(typeof historyRank === "number" ? { historyRank } : {}),
      ...(reviewable ? { reviewable: true } : {}),
    };

    const existing = sessions.value.find((session) => session.id === id);
    // Does this event speak for the session as a whole? Every live event
    // does; a replayed one only when it landed at the head of the thread.
    let projectsSession = true;
    if (existing) {
      if (historical) {
        // A replayed row is placed where it BELONGS, not at the head. Both
        // caps then cut the genuinely oldest tail: a second back-fill batch
        // carries older rows than the first, and prepending them used to
        // evict the newest events of the very thread it was completing.
        const events = [...existing.events];
        const index = chronologicalIndex(events, (event) => event, eventEntry);
        // The thread started earlier than history knew — the row proves it.
        // This is deliberately the ONE thing a row outside the cap still
        // says: a lifetime fact about the thread, not a claim about its
        // current state.
        const movedFirstAt = eventEntry.at < existing.firstAt;
        if (movedFirstAt) existing.firstAt = eventEntry.at;
        if (index >= MAX_EVENTS_PER_SESSION) {
          // Older than all MAX_EVENTS_PER_SESSION events the cap keeps, so it
          // is not in the visible history at all. It must therefore touch
          // NOTHING the user can see — no state, no labels, no category, no
          // meta, no tier/urgency, no reordering. Otherwise a replayed row
          // nobody can point at reopens a thread the user already resolved.
          if (movedFirstAt) persist();
          return { event: eventEntry, retained: false };
        }
        events.splice(index, 0, eventEntry);
        existing.events = events.slice(0, MAX_EVENTS_PER_SESSION);
        // A retained replayed row that is NOT the newest one is history, not
        // news: the session-level projection (state, labels, category, meta)
        // describes `events[0]`, so only an event that became `events[0]`
        // may rewrite it. Everything below is skipped for the rest.
        projectsSession = index === 0;
      } else {
        existing.events = [eventEntry, ...existing.events].slice(0, MAX_EVENTS_PER_SESSION);
      }
      // `events[0]` is the newest by construction on both paths, so this is
      // the live path's `eventEntry.at` unchanged — and, on the historical
      // one, refuses to drag `latestAt` back to an older replayed row.
      existing.latestAt = existing.events[0]?.at || existing.latestAt;
      if (projectsSession) {
        existing.workspaceName = workspaceName || existing.workspaceName;
        existing.tabName = tabName || existing.tabName;
        if (category) existing.category = category;
        existing.meta = meta;
        // The newest live event owns the projected lifecycle. Capture later
        // reconciles this against all still-pending alerts in the snapshot.
        const nextState = kindToState(kind, viewId, category);
        existing.state = nextState;
        // The snooze belongs to the event the user deferred. A new request in this tab is independent.
        if (!historical) existing.snoozedUntil = 0;
      }
      // Tier and urgency are aggregates over the whole thread, not a picture
      // of its newest event, so a retained older row still counts in them.
      existing.tier = Math.min(existing.tier ?? 3, tier);
      if (urgency === "urgent") existing.urgency = "urgent";
      // Bubble the session to the top of the list so newest-thread-first
      // ordering stays intuitive even without an explicit sort. A historical
      // event bubbles only as far as its own `latestAt` earns — an older
      // replayed row must not jump its thread over threads that are newer.
      const others = sessions.value.filter((s) => s !== existing);
      if (historical) others.splice(chronologicalIndex(others, sessionOrder, sessionOrder(existing)), 0, existing);
      else others.unshift(existing);
      sessions.value = others;
    } else {
      const session: NotificationSession = {
        id,
        workspaceId,
        workspaceName,
        tabName,
        viewId,
        state: kindToState(kind, viewId, category),
        tier,
        urgency,
        category,
        meta: meta || null,
        firstAt: eventEntry.at,
        latestAt: eventEntry.at,
        events: [eventEntry],
        snoozedUntil: 0,
      };
      // Same rule one level up: past MAX_SESSIONS the list drops its oldest
      // thread, so a back-filled session older than 200 already-known ones has
      // to land below them — prepending it evicted a newer thread instead.
      const next = [...sessions.value];
      const index = historical ? chronologicalIndex(next, sessionOrder, sessionOrder(session)) : 0;
      // ...and one older than ALL of them lands past the end, where the slice
      // below throws it away. The store never held it, so say so.
      if (
        index >= MAX_SESSIONS &&
        !needsNotificationAttention(session) &&
        !needsNotificationReview(session) &&
        !isNotificationSnoozed(session)
      )
        return { event: eventEntry, retained: false };
      next.splice(index, 0, session);
      sessions.value = capNotificationSessions(next);
      if (!sessions.value.includes(session)) return { event: eventEntry, retained: false };
    }

    persist();
    return { event: eventEntry, retained: true };
  }

  /** The event itself, for the many call sites that cannot be dropped. */
  function addEvent(payload: AddEventPayload): NotificationEvent {
    return insertEvent(payload).event;
  }

  // Back-compat alias for existing call sites.
  function add(payload: AddEventPayload): NotificationEvent {
    return addEvent(payload);
  }

  /** The already-recorded event for this backend alert, if there is one. */
  function findEventBySourceAlertId(sourceAlertId: string): NotificationEvent | null {
    if (!sourceAlertId) return null;
    for (const session of sessions.value) {
      for (const event of session.events) {
        if (event.sourceAlertId === sourceAlertId) return event;
      }
    }
    return null;
  }

  /**
   * Exactly-once entry point for backend attention alerts (V2 plan, Fáze 2).
   *
   * One backend `addProjectAlert()` produces at most ONE event in this
   * history, no matter how many times the alert comes back in a payload — a
   * rebroadcast, a reconnect, a renderer-side cache replay, a remounted
   * capture composable or a second window all carry the same `alertId`.
   *
   * The whole history is searched BEFORE anything is touched, so a duplicate
   * is completely side-effect free: no append, no thread-state change, no
   * bubbling, no `latestAt` move — and the caller, seeing `inserted: false`,
   * fires no toast, no sound and no OS notification.
   *
   * A genuinely new alert on the same panel carries a NEW `alertId`, so it
   * inserts a second event and keeps the intended reopen semantics for an
   * already-resolved thread.
   *
   * `inserted` means the event is IN the history, not merely that it was new:
   * a replayed row older than everything the 20-event or 200-session cap
   * keeps is dropped by the cap, and reports `inserted: false` for the same
   * reason a duplicate does — nothing was added for the user to see.
   */
  function addAlertEvent(payload: AddAlertEventPayload): { event: NotificationEvent; inserted: boolean } {
    const duplicate = findEventBySourceAlertId(payload.sourceAlertId);
    if (duplicate) return { event: duplicate, inserted: false };
    const { event, retained } = insertEvent(payload);
    return { event, inserted: retained };
  }

  /** Index previous approvals once and save the batch once, including any
   * progress before an interrupted replay is retried. */
  function addHistoricalAlerts(events: AddAlertEventPayload[]): void {
    if (!events.length) return;
    const known = new Set(sessions.value.flatMap((s) => s.events.map((event) => event.sourceAlertId)));
    let changed = false;
    const markChanged = () => {
      changed = true;
    };
    try {
      for (const event of events) {
        if (known.has(event.sourceAlertId)) continue;
        known.add(event.sourceAlertId);
        insertEvent({ ...event, historical: true }, markChanged);
      }
    } finally {
      if (changed) saveHistory();
    }
  }

  /**
   * Rewrites what an entry says once its outcome is known (a request that was waiting got an answer). Only the
   * text and kind change: the entry keeps its place in the thread, and the thread's state stays the caller's call.
   */
  function rewriteEventBySourceAlertId(
    sourceAlertId: string,
    patch: { title: string; body: string; kind: NotificationKind },
  ): void {
    const event = findEventBySourceAlertId(sourceAlertId);
    if (!event) return;
    Object.assign(event, patch);
    sessions.value = [...sessions.value];
    saveHistory();
  }

  return {
    sessions,
    saveHistory,
    add,
    addEvent,
    addAlertEvent,
    addHistoricalAlerts,
    findEventBySourceAlertId,
    rewriteEventBySourceAlertId,
  };
}
