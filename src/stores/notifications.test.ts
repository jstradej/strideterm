import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useAppStore } from "./app.js";
import {
  useNotificationStore,
  isNotificationSnoozed,
  needsNotificationAttention,
  needsNotificationReview,
  type NotificationInboxSession,
} from "./notifications.js";

describe("notification store (session-grouped)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications");
    window.localStorage.removeItem("strideterm-notifications-v2");
    window.localStorage.removeItem("strideterm-notifications-pinned");
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function addUnique(store: any, overrides = {}) {
    return store.add({
      title: "Test",
      body: "Body",
      kind: "waiting",
      workspaceId: "ws-" + Math.random().toString(36).slice(2, 8),
      viewId: "view-" + Math.random().toString(36).slice(2, 8),
      ...overrides,
    });
  }

  it("starts empty", () => {
    const store = useNotificationStore();
    expect(store.sessions).toEqual([]);
    expect(store.items).toEqual([]);
    expect(store.unreadCount).toBe(0);
    expect(store.panelOpen).toBe(false);
  });

  it("adds a waiting event — session state is waiting, unreadCount=1", () => {
    const store = useNotificationStore();
    addUnique(store, { kind: "waiting" });
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0].state).toBe("waiting");
    expect(store.unreadCount).toBe(1);
    expect(store.items).toHaveLength(1);
  });

  it("adds a completed event — session state is finished, unreadCount=1 (waits for Ack)", () => {
    const store = useNotificationStore();
    addUnique(store, { kind: "completed" });
    expect(store.sessions[0].state).toBe("finished");
    // Finished sessions count toward the bell badge until the user acknowledges
    // them via Ack finished.
    expect(store.unreadCount).toBe(1);
  });

  it("groups multiple events for the same session", () => {
    const store = useNotificationStore();
    store.add({ title: "First", body: "a", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.add({ title: "Second", body: "b", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0].events).toHaveLength(2);
    // Latest event first
    expect(store.sessions[0].events[0].title).toBe("Second");
    // items computed flattens them
    expect(store.items).toHaveLength(2);
  });

  it("urgent event promotes session urgency", () => {
    const store = useNotificationStore();
    store.add({ title: "Idle", kind: "waiting", workspaceId: "ws1", viewId: "v1", urgency: "normal" });
    store.add({ title: "Permission", kind: "waiting", workspaceId: "ws1", viewId: "v1", urgency: "urgent" });
    expect(store.sessions[0].urgency).toBe("urgent");
  });

  it("markRead moves a session to resolved", () => {
    const store = useNotificationStore();
    const entry = addUnique(store, { kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.markRead("ws1:v1");
    expect(store.sessions[0].state).toBe("resolved");
    expect(store.unreadCount).toBe(0);
    expect(entry.id).toBeTruthy();
  });

  it("markAllRead resolves waiting + finished sessions", () => {
    const store = useNotificationStore();
    store.add({ title: "A", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.add({ title: "B", kind: "completed", workspaceId: "ws2", viewId: "v2" });
    expect(store.waitingSessions).toHaveLength(1);
    expect(store.finishedSessions).toHaveLength(1);
    store.markAllRead();
    expect(store.waitingSessions).toHaveLength(0);
    expect(store.finishedSessions).toHaveLength(0);
    expect(store.resolvedSessions).toHaveLength(2);
  });

  it("remove by thread id drops the whole session", () => {
    const store = useNotificationStore();
    store.add({ title: "A", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.add({ title: "B", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.remove("ws1:v1");
    expect(store.sessions).toHaveLength(0);
  });

  it("remove by event id (legacy) prunes just the event; session survives if events remain", () => {
    const store = useNotificationStore();
    const first = store.add({ title: "A", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.add({ title: "B", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.remove(first.id);
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0].events).toHaveLength(1);
    expect(store.sessions[0].events[0].title).toBe("B");
  });

  it("snooze hides a session for the requested duration", () => {
    const store = useNotificationStore();
    store.add({ title: "A", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.snooze("ws1:v1", 600_000);
    expect(store.sessions[0].snoozedUntil).toBeGreaterThan(Date.now());
  });

  it("classifies unresolved requests and explicit failed checks, while resolved failures are history", () => {
    const request = {
      state: "waiting",
      viewId: "view",
      events: [{ id: "event", title: "Question", body: "", kind: "question", tier: 1, urgency: "normal", at: "" }],
      meta: null,
      category: "terminal",
      id: "thread",
      workspaceId: "ws",
      workspaceName: "Workspace",
      tabName: "Shell",
      tier: 1,
      urgency: "normal",
      firstAt: "",
      latestAt: "",
      snoozedUntil: 0,
    } satisfies NotificationInboxSession;
    expect(needsNotificationAttention(request)).toBe(true);
    expect(
      needsNotificationAttention({
        ...request,
        state: "finished",
        viewId: "pipeline:pr:check",
        category: "review",
        meta: { kind: "pipeline", checkState: "failed" },
      }),
    ).toBe(true);
    expect(
      needsNotificationAttention({
        ...request,
        state: "resolved",
        viewId: "pipeline:pr:check",
        category: "review",
        meta: { kind: "pipeline", checkState: "failed" },
      }),
    ).toBe(false);
    expect(isNotificationSnoozed({ snoozedUntil: 200 }, 199)).toBe(true);
    expect(isNotificationSnoozed({ snoozedUntil: 200 }, 200)).toBe(false);
  });

  it("keeps only the newest automation outcome actionable", () => {
    const finished = {
      state: "finished",
      viewId: "automation:ws",
      events: [
        {
          id: "event",
          title: "Automation failed",
          body: "Inspect the run",
          kind: "error",
          tier: 2,
          urgency: "urgent",
          at: "",
        },
      ],
      meta: { automationFailure: true },
      category: "automation",
      id: "thread",
      workspaceId: "ws",
      workspaceName: "Workspace",
      tabName: "Automation",
      tier: 2,
      urgency: "urgent",
      firstAt: "",
      latestAt: "",
      snoozedUntil: 0,
    } satisfies NotificationInboxSession;
    expect(needsNotificationAttention(finished)).toBe(true);
    expect(needsNotificationAttention({ ...finished, meta: { automationFailure: false } })).toBe(false);
    expect(needsNotificationAttention({ ...finished, state: "resolved" })).toBe(false);
  });

  it("keeps multi-request decisions actionable until the thread is settled", () => {
    const store = useNotificationStore();
    store.add({
      title: "First request",
      kind: "question",
      category: "sandbox",
      workspaceId: "ws",
      viewId: "sandbox:ws",
    });
    store.add({
      title: "Second request",
      kind: "question",
      category: "sandbox",
      workspaceId: "ws",
      viewId: "sandbox:ws",
    });
    const thread = store.sessions[0];
    expect(thread.events).toHaveLength(2);
    expect(needsNotificationAttention(thread)).toBe(true);

    store.rewriteEventBySourceAlertId("missing", { title: "Settled", body: "done", kind: "info" });
    store.setState(thread.id, "resolved");
    expect(needsNotificationAttention(thread)).toBe(false);
  });

  it("clearActivity removes quiet history without clearing attention or snoozed threads", () => {
    const store = useNotificationStore();
    store.add({ title: "Question", kind: "question", workspaceId: "ws1", viewId: "v1", meta: { profileId: "p1" } });
    store.add({ title: "Finished", kind: "completed", workspaceId: "ws2", viewId: "v2", meta: { profileId: "p1" } });
    store.add({ title: "Snoozed", kind: "completed", workspaceId: "ws3", viewId: "v3", meta: { profileId: "p1" } });
    store.snooze("ws3:v3", 60_000);

    store.clearActivity((session) => session.meta?.profileId === "p1");

    expect(store.sessions.map((session) => session.id)).toEqual(["ws3:v3", "ws1:v1"]);
    expect(store.sessions[0].snoozedUntil).toBeGreaterThan(Date.now());
  });

  it("persists one snapshot for a replay batch and ignores duplicates within and across batches", () => {
    const store = useNotificationStore();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const first = {
      title: "Approved",
      workspaceId: "ws",
      viewId: "ws:sh",
      sourceAlertId: "approval:1",
      occurredAt: "2026-09-01T10:00:00Z",
    };
    const next = { ...first, sourceAlertId: "approval:2", occurredAt: "2026-09-01T10:02:00Z" };
    try {
      store.addHistoricalAlerts([next, first, next]);
      store.addHistoricalAlerts([first, next]);
      expect(writes.mock.calls.filter(([key]) => key === "strideterm-notifications-v2")).toHaveLength(1);
      const saved = JSON.parse(window.localStorage.getItem("strideterm-notifications-v2")!);
      expect(saved[0].events).toMatchObject([{ sourceAlertId: "approval:2" }, { sourceAlertId: "approval:1" }]);
    } finally {
      writes.mockRestore();
    }
  });

  it("keeps the latest unreviewed result through resolution and activity cleanup", () => {
    const store = useNotificationStore();
    store.add({
      title: "Agent finished",
      kind: "completed",
      category: "terminal",
      workspaceId: "ws",
      viewId: "v",
      sourceAlertId: "stop-1",
      reviewable: true,
    });
    const session = store.sessions[0];
    expect(needsNotificationReview(session)).toBe(true);
    store.setState(session.id, "resolved");
    store.clearActivity();
    expect(store.sessions).toHaveLength(1);

    store.add({
      title: "Question",
      kind: "question",
      category: "terminal",
      workspaceId: "ws",
      viewId: "v",
      sourceAlertId: "question-1",
    });
    expect(needsNotificationReview(store.sessions[0])).toBe(false);
    store.add({
      title: "Agent finished again",
      kind: "completed",
      category: "terminal",
      workspaceId: "ws",
      viewId: "v",
      sourceAlertId: "stop-2",
      reviewable: true,
    });
    store.markNotificationReviewed(session.id, "stop-1");
    expect(needsNotificationReview(store.sessions[0])).toBe(true);
    store.markNotificationReviewed(session.id, "stop-2");
    expect(needsNotificationReview(store.sessions[0])).toBe(false);
  });

  it("keeps actionable sessions when the history retention cap is reached", () => {
    const store = useNotificationStore();
    store.add({ title: "Question", kind: "question", workspaceId: "urgent", viewId: "urgent:tab" });
    for (let index = 0; index < 205; index += 1) {
      store.add({ title: `Done ${index}`, kind: "completed", workspaceId: `ws-${index}`, viewId: `tab-${index}` });
    }
    expect(store.sessions.length).toBe(200);
    expect(store.sessions.some((session) => session.workspaceId === "urgent")).toBe(true);
    const saved = JSON.parse(
      window.localStorage.getItem("strideterm-notifications-v2") || "[]",
    ) as NotificationInboxSession[];
    expect(saved.some((session) => session.workspaceId === "urgent")).toBe(true);
  });

  it("splits legacy approval history from a mixed thread without losing the live question", () => {
    window.localStorage.setItem(
      "strideterm-notifications-v2",
      JSON.stringify([
        {
          id: "ws:ws:tab",
          workspaceId: "ws",
          workspaceName: "Workspace",
          tabName: "Shell",
          viewId: "ws:tab",
          state: "finished",
          tier: 1,
          urgency: "normal",
          category: "approval",
          meta: { profileId: "p1", requestId: "req-1" },
          firstAt: "2026-01-01T00:00:00.000Z",
          latestAt: "2026-01-01T00:00:02.000Z",
          snoozedUntil: 0,
          events: [
            {
              id: "approval",
              title: "Approval sent",
              body: "",
              kind: "info",
              tier: 3,
              urgency: "normal",
              at: "2026-01-01T00:00:02.000Z",
              sourceAlertId: "approval:req-1",
            },
            {
              id: "question",
              title: "Question",
              body: "",
              kind: "question",
              tier: 1,
              urgency: "urgent",
              at: "2026-01-01T00:00:01.000Z",
              sourceAlertId: "alert-old",
            },
          ],
        },
      ]),
    );
    setActivePinia(createPinia());

    const store = useNotificationStore();
    const terminal = store.sessions.find((session) => session.category === "terminal");
    const approval = store.sessions.find((session) => session.category === "approval");
    expect(terminal).toMatchObject({ id: "ws:ws:tab", state: "waiting", meta: { profileId: "p1" } });
    expect(terminal?.events.map((event) => event.sourceAlertId)).toEqual(["alert-old"]);
    expect(approval?.id).toBe("ws:ws:tab#approval");
    expect(approval?.events.map((event) => event.sourceAlertId)).toEqual(["approval:req-1"]);
  });

  it("toggles panel open/closed", () => {
    const store = useNotificationStore();
    expect(store.panelOpen).toBe(false);
    store.togglePanel();
    expect(store.panelOpen).toBe(true);
    store.togglePanel();
    expect(store.panelOpen).toBe(false);
  });

  it("keeps a pinned panel visible and closes it when unpinned", () => {
    const store = useNotificationStore();
    store.panelOpen = true;

    store.togglePin();
    expect(store.pinned).toBe(true);
    expect(store.panelOpen).toBe(false);
    expect(store.pinned || store.panelOpen).toBe(true);

    store.togglePin();
    expect(store.pinned).toBe(false);
    expect(store.panelOpen).toBe(false);
    expect(store.pinned || store.panelOpen).toBe(false);
  });

  it("persists to localStorage v2", () => {
    const store = useNotificationStore();
    store.add({ title: "Saved", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    const raw = JSON.parse(window.localStorage.getItem("strideterm-notifications-v2") ?? "null");
    expect(raw).toHaveLength(1);
    expect(raw[0].events[0].title).toBe("Saved");
    expect(raw[0].state).toBe("waiting");
  });

  it("newest session floats to the top after new event", () => {
    const store = useNotificationStore();
    store.add({ title: "First", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    store.add({ title: "Second", kind: "waiting", workspaceId: "ws2", viewId: "v2" });
    expect(store.sessions[0].workspaceId).toBe("ws2");

    // New event on ws1 should move it back to top
    store.add({ title: "Third", kind: "waiting", workspaceId: "ws1", viewId: "v1" });
    expect(store.sessions[0].workspaceId).toBe("ws1");
  });

  describe("persistent toasts (background-error UI)", () => {
    it("starts with no persistent toasts", () => {
      const store = useNotificationStore();
      expect(store.persistentToasts).toEqual([]);
    });

    it("pushPersistentToast adds an entry and returns its id", () => {
      const store = useNotificationStore();
      const id = store.pushPersistentToast({
        title: "Couldn't remove ws",
        body: "EBUSY: file in use",
        copyPath: "C:\\tmp\\worktree-foo",
      });
      expect(id).toBeTruthy();
      expect(store.persistentToasts).toHaveLength(1);
      expect(store.persistentToasts[0].title).toBe("Couldn't remove ws");
      expect(store.persistentToasts[0].copyPath).toBe("C:\\tmp\\worktree-foo");
      expect(store.persistentToasts[0].kind).toBe("error");
    });

    it("dismissPersistentToast removes only the matching entry", () => {
      const store = useNotificationStore();
      const idA = store.pushPersistentToast({ title: "A", body: "a" });
      const idB = store.pushPersistentToast({ title: "B", body: "b" });
      expect(store.persistentToasts).toHaveLength(2);
      store.dismissPersistentToast(idA);
      expect(store.persistentToasts).toHaveLength(1);
      expect(store.persistentToasts[0].title).toBe("B");
      // Idempotent: dismissing a missing id is a no-op
      store.dismissPersistentToast("nope");
      expect(store.persistentToasts).toHaveLength(1);
      store.dismissPersistentToast(idB);
      expect(store.persistentToasts).toHaveLength(0);
    });

    it("mirrors the toast into the dock so dismissing the toast doesn't lose the error", () => {
      const store = useNotificationStore();
      store.pushPersistentToast({
        title: "Disk delete failed",
        body: "Access is denied",
        copyPath: "/tmp/foo",
      });
      // Path stays in structured details so the history remains compact.
      expect(store.sessions).toHaveLength(1);
      const ev = store.sessions[0].events[0];
      expect(ev.title).toBe("Disk delete failed");
      expect(ev.body).toBe("Access is denied");
      expect(ev.details?.path).toBe("/tmp/foo");
      expect(ev.kind).toBe("error");
    });

    it("pushPersistentToast defaults kind to error", () => {
      const store = useNotificationStore();
      store.pushPersistentToast({ title: "x", body: "y" });
      expect(store.persistentToasts[0].kind).toBe("error");
    });

    it("pushPersistentToast stamps meta.profileId on the mirrored dock entry", () => {
      // Without the stamp, the mirrored entry falls into the unknown-owner
      // bucket and useNotificationProfileScope shows it in every profile.
      const store = useNotificationStore();
      store.pushPersistentToast({ title: "Failed", body: "boom", profileId: "p1" });
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0].meta?.profileId).toBe("p1");
    });

    it("showError stamps meta.profileId on the dock entry", () => {
      const store = useNotificationStore();
      store.showError("Bad", "thing", { profileId: "p2" });
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0].meta?.profileId).toBe("p2");
    });

    it("showError without profileId uses the active center profile or default fallback", () => {
      const store = useNotificationStore();
      store.showError("Old caller", "no scope");
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0].meta?.profileId).toBe("default");
    });

    it("showError scopes an unspecified profile to the active Notification Center profile", () => {
      const store = useNotificationStore();
      store.setNotificationCenterView({ visible: false, alertsActive: false, profileId: "p2", sessionIds: [] });
      store.showError("Save failed", "disk full");

      expect(store.sessions[0].meta?.profileId).toBe("p2");
      expect(store.persistentToasts[0].profileId).toBe("p2");
    });

    it("deduplicates repeated errors by profile, workspace, and title while refreshing details", () => {
      const store = useNotificationStore();
      store.showError("Stop failed", "EBUSY", { workspaceId: "ws-1", profileId: "p1" });
      store.showError("Start failed", "EACCES: denied", { workspaceId: "ws-1", profileId: "p1" });
      store.showError("Stop failed", "EBUSY: resource busy", { workspaceId: "ws-1", profileId: "p1" });

      expect(store.persistentToasts).toHaveLength(2);
      // One thread per failure: a repeat refreshes its own entry and moves it to the top.
      expect(store.sessions).toHaveLength(2);
      expect(store.sessions[0].events).toHaveLength(1);
      expect(store.sessions[0].events[0].title).toBe("Stop failed");
      expect(store.sessions[0].events[0].body).toBe("EBUSY: resource busy");
      expect(store.sessions[0].events[0].details?.rawError).toBe("EBUSY: resource busy");
      expect(store.sessions[1].events[0].title).toBe("Start failed");
    });

    it("unrelated failures with no tab do not share a thread, nor take its name", () => {
      const store = useNotificationStore();
      store.addAlertEvent({
        title: "Failed remote sign-in attempts",
        body: "3 attempts",
        kind: "error",
        workspaceName: "Remote access",
        category: "remote-auth",
        threadKey: "remote-auth",
        sourceAlertId: "remote-auth:1.2.3.4:1",
        occurredAt: new Date().toISOString(),
      });
      store.showError("Could not save the registry", "Enter the registry URL.");
      store.showError("Could not test the registry", "unreachable");

      expect(store.sessions).toHaveLength(3);
      const registry = store.sessions.find((s) => s.events[0].title === "Could not save the registry")!;
      expect(registry.events).toHaveLength(1);
      expect(registry.workspaceName).toBe("");
      expect(store.sessions.find((s) => s.category === "remote-auth")!.events).toHaveLength(1);
    });
  });

  describe("entries without a tab are never waiting", () => {
    it("an app error is unread news, not a tab waiting for the user", () => {
      const store = useNotificationStore();
      store.showError("Couldn't open a path from the terminal", "File not found — C:\\tmp\\x.md");
      expect(store.sessions[0].state).toBe("finished");
      expect(store.waitingSessions).toHaveLength(0);
      expect(store.unreadCount).toBe(1);
    });

    it("a waiting-kind event with a workspace but no tab still lands as finished", () => {
      const store = useNotificationStore();
      store.add({ title: "Task workspace warning", kind: "warning", workspaceId: "ws1", viewId: "" });
      expect(store.sessions[0].state).toBe("finished");
    });

    it("a resolved app-error thread reopens as unread on the next error", () => {
      const store = useNotificationStore();
      store.showError("First", "a");
      store.setState(store.sessions[0].id, "resolved");
      store.showError("Second", "b");
      expect(store.sessions[0].state).toBe("finished");
      expect(store.unreadCount).toBe(1);
    });

    it("history persisted as waiting before the rule loads as finished", () => {
      window.localStorage.setItem(
        "strideterm-notifications-v2",
        JSON.stringify([
          { id: ":", workspaceId: "", viewId: "", state: "waiting", events: [], snoozedUntil: 0 },
          { id: "ws1:ws1:sh", workspaceId: "ws1", viewId: "ws1:sh", state: "waiting", events: [], snoozedUntil: 0 },
        ]),
      );
      const store = useNotificationStore();
      expect(store.sessions.map((s: { state: string }) => s.state)).toEqual(["finished", "waiting"]);
    });
  });

  describe("runWithToast", () => {
    it("returns true and stays silent when the action resolves", async () => {
      const store = useNotificationStore();
      const ok = await store.runWithToast("Save", async () => "result");
      expect(ok).toBe(true);
      expect(store.sessions).toHaveLength(0);
    });

    it("returns false and surfaces an error toast when the action rejects", async () => {
      const store = useNotificationStore();
      const ok = await store.runWithToast("Save prompt failed", async () => {
        throw new Error("disk full");
      });
      expect(ok).toBe(false);
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0].events[0].title).toBe("Save prompt failed");
      expect(store.sessions[0].events[0].body).toBe("disk full");
    });

    it("formats structured process failures without rendering [object Object]", async () => {
      const logRenderer = vi.fn();
      (window as unknown as { strideterm?: unknown }).strideterm = { logRenderer };
      try {
        const store = useNotificationStore();
        const ok = await store.runWithToast("Git fetch failed", async () => {
          throw { error: { stderr: "fatal: unable to access remote" } };
        });
        expect(ok).toBe(false);
        expect(store.sessions[0].events[0].body).toBe("fatal: unable to access remote");
        expect(store.sessions[0].events[0].body).not.toContain("[object Object]");
        expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Git fetch failed", {
          message: "fatal: unable to access remote",
        });
      } finally {
        delete (window as unknown as { strideterm?: unknown }).strideterm;
      }
    });

    // Regression: the toast showed "Error invoking remote method
    // 'azure:pull-req…" and the real reason was cut off; nothing was logged.
    it("drops Electron's IPC prefix from the toast and logs the raw message to the app log", async () => {
      const logRenderer = vi.fn();
      (window as unknown as { strideterm?: unknown }).strideterm = { logRenderer };
      try {
        const store = useNotificationStore();
        await store.runWithToast(
          "Approve failed",
          async () => {
            throw new Error(
              "Error invoking remote method 'azure:pull-request:vote': Error: IPC validation failed on 'azure:pull-request:vote': vote: expected number",
            );
          },
          { workspaceId: "ws-1" },
        );

        expect(store.sessions[0].events[0].body).toBe(
          "IPC validation failed on 'azure:pull-request:vote': vote: expected number",
        );
        expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Approve failed", {
          message:
            "Error invoking remote method 'azure:pull-request:vote': Error: IPC validation failed on 'azure:pull-request:vote': vote: expected number",
          workspaceId: "ws-1",
        });
      } finally {
        delete (window as unknown as { strideterm?: unknown }).strideterm;
      }
    });

    // Every error toast is logged, whichever helper raised it — the dashboard,
    // sidebar and tab-close paths use pushEphemeralToast / pushPersistentToast
    // and used to leave nothing in strideterm.log.
    it("logs every error toast (showError, pushEphemeralToast, pushPersistentToast) but not an info toast", () => {
      const logRenderer = vi.fn();
      (window as unknown as { strideterm?: unknown }).strideterm = { logRenderer };
      try {
        const store = useNotificationStore();
        const raw = "Error invoking remote method 'task:stop': Error: Task is not running";
        store.showError("Stop failed", raw, { workspaceId: "ws-1" });
        store.pushEphemeralToast({ title: "Start failed", body: raw, kind: "error" });
        store.pushPersistentToast({ title: "Couldn't close tab", body: raw, kind: "error" });
        store.pushEphemeralToast({ title: "Copied", body: "path", kind: "info" });

        expect(logRenderer.mock.calls).toEqual([
          ["warn", "[toast] Stop failed", { message: raw, workspaceId: "ws-1" }],
          ["warn", "[toast] Start failed", { message: raw }],
          ["warn", "[toast] Couldn't close tab", { message: raw }],
        ]);
        // What the user reads has no IPC prefix, whichever helper showed it.
        expect(store.persistentToasts.map((t) => t.body)).toEqual([
          "Task is not running",
          "Task is not running",
          "Task is not running",
          "path",
        ]);
      } finally {
        delete (window as unknown as { strideterm?: unknown }).strideterm;
      }
    });

    it("passes profileId through to the error toast for profile-scoped rendering", async () => {
      const store = useNotificationStore();
      await store.runWithToast(
        "Delete failed",
        async () => {
          throw new Error("nope");
        },
        { profileId: "p3" },
      );
      expect(store.sessions[0].meta?.profileId).toBe("p3");
    });
  });

  describe("profile-scoped filters", () => {
    // Sessions are stamped with `meta.profileId` at creation time by the
    // review / pipeline composables. The store-level helpers stay agnostic
    // of the profile concept and just accept a predicate — these tests
    // verify the predicate-aware variants actually scope correctly so a
    // window in profile B can't ack or clear profile A's sessions.

    it("unreadCountFor counts only sessions matching the predicate", () => {
      const store = useNotificationStore();
      store.add({ title: "A", kind: "waiting", workspaceId: "wsA", viewId: "v1", meta: { profileId: "p1" } });
      store.add({ title: "B", kind: "completed", workspaceId: "wsB", viewId: "v2", meta: { profileId: "p2" } });
      store.add({ title: "C", kind: "waiting", workspaceId: "wsC", viewId: "v3", meta: { profileId: "p2" } });
      expect(store.unreadCount).toBe(3);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const inP2 = (s: any) => s.meta?.profileId === "p2";
      expect(store.unreadCountFor(inP2)).toBe(2);
    });

    it("markAllRead with a predicate only resolves matching sessions", () => {
      const store = useNotificationStore();
      store.add({ title: "A", kind: "waiting", workspaceId: "wsA", viewId: "v1", meta: { profileId: "p1" } });
      store.add({ title: "B", kind: "waiting", workspaceId: "wsB", viewId: "v2", meta: { profileId: "p2" } });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store.markAllRead((s: any) => s.meta?.profileId === "p2");
      const a = store.sessions.find((s) => s.workspaceId === "wsA")!;
      const b = store.sessions.find((s) => s.workspaceId === "wsB")!;
      expect(a.state).toBe("waiting"); // untouched — wrong profile
      expect(b.state).toBe("resolved"); // matched
    });

    it("clearAll with a predicate keeps non-matching sessions", () => {
      const store = useNotificationStore();
      store.add({ title: "A", kind: "waiting", workspaceId: "wsA", viewId: "v1", meta: { profileId: "p1" } });
      store.add({ title: "B", kind: "waiting", workspaceId: "wsB", viewId: "v2", meta: { profileId: "p2" } });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store.clearAll((s: any) => s.meta?.profileId === "p2");
      expect(store.sessions).toHaveLength(1);
      expect(store.sessions[0].workspaceId).toBe("wsA");
    });

    it("markAllRead with no predicate keeps the legacy global behavior", () => {
      const store = useNotificationStore();
      store.add({ title: "A", kind: "waiting", workspaceId: "wsA", viewId: "v1", meta: { profileId: "p1" } });
      store.add({ title: "B", kind: "completed", workspaceId: "wsB", viewId: "v2", meta: { profileId: "p2" } });
      store.markAllRead();
      expect(store.waitingSessions).toHaveLength(0);
      expect(store.finishedSessions).toHaveLength(0);
    });
  });

  it("clearOnBackend exists and tolerates missing api gracefully", async () => {
    const store = useNotificationStore();
    // No app store api is wired in this test harness — clearOnBackend must
    // resolve cleanly (best-effort) instead of throwing.
    await expect(store.clearOnBackend("ws1:panel1", { dismissed: true })).resolves.toBe(true);
    await expect(store.clearOnBackend("ws1:panel2", { dismissed: false })).resolves.toBe(true);
    await expect(store.clearOnBackend("ws1:panel3")).resolves.toBe(true);
  });

  it("adopts a stale-clear snapshot but reports that the expected alert is still current", async () => {
    const store = useNotificationStore();
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    const currentPayload = {
      attention: {
        byWorkspace: {
          ws1: { count: 1, latestAt: "", alerts: [{ panelId: "panel1", alertId: "new-alert" }] },
        },
      },
    };
    const clearAlertForSession = vi.fn(async () => currentPayload);
    vi.spyOn(appStore, "getApi").mockReturnValue({ clearAlertForSession } as unknown as NonNullable<
      ReturnType<typeof appStore.getApi>
    >);

    await expect(store.clearOnBackend("ws1:panel1", { dismissed: true, expectedAlertId: "old-alert" })).resolves.toBe(
      false,
    );

    expect(clearAlertForSession).toHaveBeenCalledWith("ws1:panel1", {
      dismissed: true,
      expectedAlertId: "old-alert",
    });
  });

  it("clearOnBackend propagates a real RPC failure so callers can surface it", async () => {
    const store = useNotificationStore();
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    // A wired RPC that actually rejects must NOT be swallowed — otherwise the
    // caller's runWithToast never fires and the UI resolves a notification
    // whose backend alert is still active.
    vi.spyOn(appStore, "getApi").mockReturnValue(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { clearAlertForSession: () => Promise.reject(new Error("backend unreachable")) } as any,
    );
    await expect(store.clearOnBackend("ws1:panel1", { dismissed: false })).rejects.toThrow("backend unreachable");
  });
});

describe("background interruption eligibility", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.removeItem("strideterm-notifications-v2");
  });

  it("allows actionable threads and the activity opt-in, but keeps passive default history quiet", () => {
    const app = useAppStore();
    const store = useNotificationStore();
    app.payload = {
      appState: {
        profiles: [{ id: "default" }],
        workspaces: [{ id: "ws", profileId: "default" }],
        windowSlots: [{ id: "slot", profileId: "default" }],
        settings: { notifications: { notifyOnActivity: false } },
      },
    } as never;
    const passive = store.add({ title: "Done", workspaceId: "ws", viewId: "ws:panel", category: "terminal" });
    const actionable = store.add({ title: "Question", kind: "question", workspaceId: "ws", viewId: "ws:question" });

    expect(store.shouldInterruptBackground(passive.id)).toBe(false);
    expect(store.shouldInterruptBackground(actionable.id, { actionable: true })).toBe(true);
    const payload = app.payload as unknown as {
      appState: { settings: { notifications: { notifyOnActivity?: boolean } } };
    };
    payload.appState.settings.notifications.notifyOnActivity = true;
    expect(store.shouldInterruptBackground(passive.id)).toBe(true);
    store.snooze(store.sessions.find((session) => session.events.some((event) => event.id === passive.id))!.id);
    expect(store.shouldInterruptBackground(passive.id)).toBe(false);
  });

  it("recognizes only the same profile's row currently visible in the open Alerts tab", () => {
    const store = useNotificationStore();
    const session = store.add({
      title: "Question",
      kind: "question",
      workspaceId: "ws",
      viewId: "ws:panel",
      meta: { profileId: "p1" },
    });
    const sessionId = store.sessions.find((candidate) => candidate.events.some((event) => event.id === session.id))!.id;
    store.setNotificationCenterView({ visible: true, alertsActive: true, profileId: "p1", sessionIds: [sessionId] });
    expect(store.isNotificationSessionVisibleInAlerts(sessionId, "p1")).toBe(true);
    expect(store.isNotificationSessionVisibleInAlerts(sessionId, "p2")).toBe(false);
    store.setNotificationCenterView({ visible: true, alertsActive: false, profileId: "p1", sessionIds: [sessionId] });
    expect(store.isNotificationSessionVisibleInAlerts(sessionId, "p1")).toBe(false);
  });

  it("suppresses a focused Alerts interruption but leaves its unfocused system alert eligible", () => {
    const app = useAppStore();
    const store = useNotificationStore();
    app.payload = {
      appState: {
        profiles: [{ id: "p1" }],
        workspaces: [{ id: "ws", profileId: "p1" }],
        windowSlots: [{ id: "slot", profileId: "p1" }],
      },
    } as never;
    const event = store.add({
      title: "Need an answer",
      kind: "question",
      workspaceId: "ws",
      viewId: "ws:panel",
      category: "terminal",
      meta: { profileId: "p1" },
    });
    const sessionId = store.sessions[0].id;
    store.setNotificationCenterView({ visible: true, alertsActive: true, profileId: "p1", sessionIds: [sessionId] });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      expect(store.shouldInterruptBackground(event.id)).toBe(false);
      focus.mockReturnValue(false);
      expect(store.shouldInterruptBackground(event.id)).toBe(true);
      store.pushToast({ ...event, category: "terminal", meta: { profileId: "p1" } });
      expect(store.latestToast).toBeNull();
    } finally {
      focus.mockRestore();
    }
  });
});

describe("notification store — profile label in session meta", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
  });

  it("stores profileId in meta when addEvent is called with meta.profileId", () => {
    const store = useNotificationStore();
    store.add({
      title: "Done",
      kind: "completed",
      workspaceId: "ws1",
      viewId: "ws1:shell",
      meta: { profileId: "profile-a" },
    });
    expect(store.sessions[0].meta?.profileId).toBe("profile-a");
  });

  it("session without profileId in meta falls back to workspace-based resolution", () => {
    const store = useNotificationStore();
    store.add({ title: "Done", kind: "completed", workspaceId: "ws2", viewId: "ws2:shell" });
    // No profileId in meta — resolveSessionProfileId will fall back to workspace map
    expect(store.sessions[0].meta?.profileId).toBeUndefined();
    expect(store.sessions[0].workspaceId).toBe("ws2");
  });
});

describe("notification store — cross-window ack sync (BroadcastChannel)", () => {
  // Mock BroadcastChannel that routes messages between instances in the same
  // JS context (the real one never delivers to the posting context, and jsdom
  // may not provide it at all).
  class MockBroadcastChannel {
    static instances: MockBroadcastChannel[] = [];
    static posted: unknown[] = [];
    name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      MockBroadcastChannel.instances.push(this);
    }
    postMessage(data: unknown): void {
      MockBroadcastChannel.posted.push(data);
      for (const inst of MockBroadcastChannel.instances) {
        if (inst !== this && inst.name === this.name) {
          inst.onmessage?.({ data });
        }
      }
    }
    close(): void {
      // no-op
    }
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications");
    window.localStorage.removeItem("strideterm-notifications-v2");
    MockBroadcastChannel.instances = [];
    MockBroadcastChannel.posted = [];
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeTwoWindows() {
    // Two pinia contexts = two windows. Each store instance creates its own
    // BroadcastChannel through the mocked global.
    const piniaA = createPinia();
    setActivePinia(piniaA);
    const storeA = useNotificationStore();
    const piniaB = createPinia();
    setActivePinia(piniaB);
    const storeB = useNotificationStore();
    return { storeA, storeB };
  }

  const samePayload = {
    title: "Waiting for input",
    body: "Shell in Alpha is waiting.",
    kind: "waiting",
    workspaceId: "ws-1",
    viewId: "ws-1:shell",
    meta: { profileId: "profile-a" },
  };

  it("same alert arriving in two windows creates an unread session in both (arrival is per-window)", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });
    expect(storeA.unreadCount).toBe(1);
    expect(storeB.unreadCount).toBe(1);
    // Arrival must NOT be broadcast — otherwise the first window would
    // suppress the toast in its same-profile sibling.
    const arrivalMessages = MockBroadcastChannel.posted.filter(
      (m) => (m as { type?: string }).type === "add" || (m as { type?: string }).type === "arrival",
    );
    expect(arrivalMessages).toHaveLength(0);
  });

  it("ack (markRead) in one window resolves the session in the other", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });

    storeA.markRead("ws-1:ws-1:shell");

    expect(storeA.sessions[0].state).toBe("resolved");
    expect(storeB.sessions[0].state).toBe("resolved");
    expect(storeB.unreadCount).toBe(0);
  });

  it("clearing activity in one window preserves a new question already received in another", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload, kind: "completed" });
    storeB.add({ ...samePayload, kind: "question" });
    storeA.clearActivity();
    expect(storeA.sessions).toHaveLength(0);
    expect(storeB.waitingSessions).toHaveLength(1);
  });

  it("markAllRead in one window resolves matching sessions in the other", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });

    storeA.markAllRead();

    expect(storeB.sessions[0].state).toBe("resolved");
  });

  it("snooze in one window propagates snoozedUntil to the other", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });

    storeA.snooze("ws-1:ws-1:shell", 60_000);

    expect(storeB.sessions[0].snoozedUntil).toBeGreaterThan(Date.now());
  });

  it("unsnooze in one window restores only the time gate in the other", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });
    storeA.snooze("ws-1:ws-1:shell", 60_000);
    const state = storeB.sessions[0].state;

    storeA.unsnooze("ws-1:ws-1:shell");

    expect(storeA.sessions[0].snoozedUntil).toBe(0);
    expect(storeB.sessions[0].snoozedUntil).toBe(0);
    expect(storeA.sessions[0].state).toBe(state);
    expect(storeB.sessions[0].state).toBe(state);
  });

  it("syncs a reviewed result across windows without marking a newer one reviewed", () => {
    const { storeA, storeB } = makeTwoWindows();
    const result = { ...samePayload, kind: "completed" as const, reviewable: true, sourceAlertId: "first" };
    storeA.add(result);
    storeB.add(result);
    const thread = storeA.sessions[0].id;
    storeA.markNotificationReviewed(thread, "first");
    expect(storeB.sessions.map(needsNotificationReview)).toEqual([false]);
    expect(storeB.sessions[0].state).toBe("resolved");
    storeA.add({ ...result, sourceAlertId: "second" });
    storeB.add({ ...result, sourceAlertId: "third" });
    storeA.markNotificationReviewed(thread, "second");
    expect(storeB.sessions.map(needsNotificationReview)).toEqual([true]);
  });

  it("a late snooze for an older alert cannot hide a renewed alert", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload, sourceAlertId: "question-old" });
    storeB.add({ ...samePayload, sourceAlertId: "question-old" });
    storeA.snooze("ws-1:ws-1:shell", 60_000);
    const oldSnooze = MockBroadcastChannel.posted.findLast(
      (message) => (message as { type?: string }).type === "snooze",
    );

    storeB.add({ ...samePayload, sourceAlertId: "question-new" });
    for (const channel of MockBroadcastChannel.instances) channel.onmessage?.({ data: oldSnooze });

    expect(storeB.sessions[0].snoozedUntil).toBe(0);
    expect(storeB.sessions[0].events[0].sourceAlertId).toBe("question-new");
  });

  it("clearAll with a filter removes only the matching sessions in the other window", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });
    // storeB also holds an alert from ANOTHER profile that storeA never saw.
    storeB.add({
      title: "Other profile",
      kind: "waiting",
      workspaceId: "ws-other",
      viewId: "ws-other:shell",
      meta: { profileId: "profile-b" },
    });

    storeA.clearAll((s) => s.meta?.profileId === "profile-a");

    expect(storeA.sessions).toHaveLength(0);
    // storeB lost the profile-a session but keeps its own profile-b session.
    expect(storeB.sessions).toHaveLength(1);
    expect(storeB.sessions[0].meta?.profileId).toBe("profile-b");
  });

  it("remove in one window removes the session in the other", () => {
    const { storeA, storeB } = makeTwoWindows();
    storeA.add({ ...samePayload });
    storeB.add({ ...samePayload });

    storeA.remove("ws-1:ws-1:shell");

    expect(storeB.sessions).toHaveLength(0);
  });

  it("applying a sync message does not echo a broadcast back (no loops)", () => {
    const { storeA } = makeTwoWindows();
    storeA.add({ ...samePayload });
    const postedBefore = MockBroadcastChannel.posted.length;

    storeA._applySyncMessageForTest({ type: "set-state", sessionIds: ["ws-1:ws-1:shell"], state: "resolved" });

    expect(storeA.sessions[0].state).toBe("resolved");
    expect(MockBroadcastChannel.posted.length).toBe(postedBefore);
  });

  it("keeps a newer question in the other window when acknowledging the previous one", () => {
    const { storeA, storeB } = makeTwoWindows();
    const question = { ...samePayload, kind: "question", occurredAt: new Date().toISOString() } as const;
    storeA.addAlertEvent({ ...question, title: "First question", sourceAlertId: "first" });
    storeB.addAlertEvent({ ...question, title: "First question", sourceAlertId: "first" });
    storeB.addAlertEvent({ ...question, title: "Second question", sourceAlertId: "second" });

    storeA.setState(storeA.sessions[0].id, "resolved");
    expect(storeB.sessions[0].state).toBe("waiting");
    expect(storeB.sessions[0].events[0].sourceAlertId).toBe("second");

    storeA.addAlertEvent({ ...question, title: "Second question", sourceAlertId: "second" });
    storeB.setState(storeB.sessions[0].id, "resolved");
    expect(storeA.sessions[0].state).toBe("resolved");
  });

  it("store works when BroadcastChannel is unavailable", () => {
    vi.unstubAllGlobals();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const original = (globalThis as any).BroadcastChannel;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).BroadcastChannel;
    try {
      setActivePinia(createPinia());
      const store = useNotificationStore();
      store.add({ ...samePayload });
      store.markRead("ws-1:ws-1:shell");
      expect(store.sessions[0].state).toBe("resolved");
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (original !== undefined) (globalThis as any).BroadcastChannel = original;
    }
  });
});

describe("resolveByEngagement — typing acknowledges a session", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
  });

  function seed(kind: string) {
    const store = useNotificationStore();
    store.add({ title: "T", body: "B", kind, workspaceId: "ws1", viewId: "ws1:panel1" });
    return store;
  }

  const completed = {
    title: "Finished",
    kind: "completed",
    workspaceId: "ws1",
    viewId: "ws1:panel1",
    reviewable: true,
  } as const;

  it("keeps a reviewable result unread through graphics and colour replies from a second viewer", () => {
    const store = useNotificationStore();
    const event = store.add(completed);
    for (const reply of ["\x1b[?1;0;256S", "\x1b[?2;0;367;675S", "\x1b[?997;1n", "\x1b_Gi=40;OK\x1b\\"]) {
      store.resolveByEngagement(completed.viewId, reply);
      expect(store.pendingResultId(completed.viewId)).toBe(event.id);
    }
    store.resolveByEngagement(completed.viewId, "\x1b[?1;0;256Sy");
    expect(store.pendingResultId(completed.viewId)).toBeUndefined();
  });

  it("moves an opened result to Activity even when the source has already disappeared", async () => {
    const store = useNotificationStore();
    const event = store.add(completed);
    const session = store.sessions[0];
    store.setState(session.id, "resolved");
    store.resolveByEngagement(completed.viewId, "\x1b[I");
    expect(store.pendingResultId(completed.viewId)).toBe(event.id);
    store.resolveByEngagement(completed.viewId, "ls");
    expect(store.pendingResultId(completed.viewId)).toBeUndefined();
    expect(store.unreadCount).toBe(0);
    expect(session.events[0].reviewed).toBe(true);
    store.clearActivity();
    expect(store.sessions).toHaveLength(0);
  });

  it("acknowledges the visited result once and leaves a new completion pending during either round trip", async () => {
    const store = useNotificationStore();
    const app = useAppStore();
    let finish!: () => void;
    const clearAlertForSession = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    vi.spyOn(app, "getApi").mockReturnValue({ clearAlertForSession } as unknown as ReturnType<typeof app.getApi>);
    const first = store.add({ ...completed, sourceAlertId: "first" });
    const second = store.add({ ...completed, sourceAlertId: "second" });
    await store.reviewResult(completed.viewId, first.id);
    expect(clearAlertForSession).not.toHaveBeenCalled();
    const clearing = store.reviewResult(completed.viewId, second.id);
    store.resolveByEngagement(completed.viewId, "y");
    await vi.waitFor(() => expect(clearAlertForSession).toHaveBeenCalledOnce());
    expect(clearAlertForSession).toHaveBeenCalledWith(completed.viewId, {
      dismissed: false,
      expectedAlertId: "second",
    });
    const third = store.add({ ...completed, sourceAlertId: "third" });
    finish();
    await clearing;
    expect(store.pendingResultId(completed.viewId)).toBe(third.id);
    expect(store.sessions[0].state).toBe("finished");
  });

  it("keeps a question that arrives while an older result is being reviewed", async () => {
    const store = useNotificationStore();
    const app = useAppStore();
    const clearAlertForSession = vi.fn(async () => {
      store.add({ ...completed, kind: "question", reviewable: false, sourceAlertId: "question" });
      return { attention: { byWorkspace: { ws1: { alerts: [{ panelId: "panel1", alertId: "question" }] } } } };
    });
    vi.spyOn(app, "getApi").mockReturnValue({ clearAlertForSession } as unknown as ReturnType<typeof app.getApi>);
    const result = store.add({ ...completed, sourceAlertId: "done" });
    await store.reviewResult(completed.viewId, result.id);
    expect(clearAlertForSession).toHaveBeenCalledOnce();
    expect(clearAlertForSession).toHaveBeenCalledWith(completed.viewId, { dismissed: false, expectedAlertId: "done" });
    expect(store.sessions[0].state).toBe("waiting");
    expect(store.sessions[0].events[0].sourceAlertId).toBe("question");
    expect(store.sessions[0].events[0].reviewed).not.toBe(true);
  });

  it("keeps the result pending when the server cannot confirm its removal", async () => {
    const store = useNotificationStore();
    const app = useAppStore();
    const clearAlertForSession = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        attention: { byWorkspace: { ws1: { alerts: [{ panelId: "panel1", alertId: "done" }] } } },
      })
      .mockResolvedValueOnce({ attention: { byWorkspace: {} } });
    vi.spyOn(app, "getApi").mockReturnValue({ clearAlertForSession } as unknown as ReturnType<typeof app.getApi>);
    const result = store.add({ ...completed, sourceAlertId: "done" });
    await store.reviewResult(completed.viewId);
    expect(store.pendingResultId(completed.viewId)).toBe(result.id);
    await store.reviewResult(completed.viewId);
    expect(store.pendingResultId(completed.viewId)).toBe(result.id);
    await store.reviewResult(completed.viewId);
    expect(store.pendingResultId(completed.viewId)).toBeUndefined();
  });

  it("leaves a result available after a failed clear and retires it on the next visit", async () => {
    const store = useNotificationStore();
    const app = useAppStore();
    const clearAlertForSession = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    vi.spyOn(app, "getApi").mockReturnValue({ clearAlertForSession } as unknown as ReturnType<typeof app.getApi>);
    const event = store.add({ ...completed, sourceAlertId: "stop" });
    await store.reviewResult(completed.viewId);
    expect(store.pendingResultId(completed.viewId)).toBe(event.id);
    await store.reviewResult(completed.viewId);
    expect(store.pendingResultId(completed.viewId)).toBeUndefined();
    expect(store.sessions.find((s) => s.viewId === completed.viewId)?.state).toBe("resolved");
  });

  it("resolves a finished thread — the completed-agent case", () => {
    const store = seed("completed");
    expect(store.sessions[0].state).toBe("finished");
    expect(store.unreadCount).toBe(1);

    store.resolveByEngagement("ws1:panel1", "y");

    expect(store.sessions[0].state).toBe("resolved");
    expect(store.unreadCount).toBe(0);
  });

  it("resolves a waiting thread", () => {
    const store = seed("waiting");
    store.resolveByEngagement("ws1:panel1", "\r");
    expect(store.sessions[0].state).toBe("resolved");
  });

  it("does not resolve a real question from terminal input", async () => {
    const store = useNotificationStore();
    const { useAppStore } = await import("./app.js");
    const appStore = useAppStore();
    store.addAlertEvent({
      title: "First question",
      body: "First?",
      kind: "question",
      tier: 1,
      urgency: "urgent",
      workspaceId: "ws1",
      workspaceName: "",
      tabName: "",
      viewId: "ws1:panel1",
      category: "terminal",
      sourceAlertId: "old-alert",
      occurredAt: "2026-12-11T12:00:00.000Z",
    });
    const clearAlertForSession = vi.fn(async () => ({
      attention: {
        byWorkspace: {
          ws1: { count: 1, latestAt: "", alerts: [{ panelId: "panel1", alertId: "new-alert" }] },
        },
      },
    }));
    vi.spyOn(appStore, "getApi").mockReturnValue({ clearAlertForSession } as unknown as NonNullable<
      ReturnType<typeof appStore.getApi>
    >);

    store.resolveByEngagement("ws1:panel1", "y");
    expect(store.sessions[0].state).toBe("waiting");
    await Promise.resolve();
    expect(clearAlertForSession).not.toHaveBeenCalled();
  });

  it("ignores passive traffic — clicks, wheel and focus do not acknowledge", () => {
    const store = seed("completed");
    store.resolveByEngagement("ws1:panel1", "\x1b[<0;40;12M");
    store.resolveByEngagement("ws1:panel1", "\x1b[<64;10;5M");
    store.resolveByEngagement("ws1:panel1", "\x1b[I");
    store.resolveByEngagement("ws1:panel1", "");
    expect(store.sessions[0].state).toBe("finished");
    expect(store.unreadCount).toBe(1);
  });

  it("ignores emulator replies — resizing the window must not acknowledge", () => {
    const store = seed("completed");
    // What an agent TUI emits when it re-queries the terminal on SIGWINCH.
    store.resolveByEngagement("ws1:panel1", "\x1b[8;40;120t");
    store.resolveByEngagement("ws1:panel1", "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\");
    store.resolveByEngagement("ws1:panel1", "\x1b[24;80R");
    store.resolveByEngagement("ws1:panel1", "\x1b[?1;2c");
    expect(store.sessions[0].state).toBe("finished");

    // …but a keystroke in the same burst still counts.
    store.resolveByEngagement("ws1:panel1", "\x1b[24;80Ry");
    expect(store.sessions[0].state).toBe("resolved");
  });

  it("only touches the session that was typed into", () => {
    const store = useNotificationStore();
    store.add({ title: "A", kind: "completed", workspaceId: "ws1", viewId: "ws1:panel1" });
    store.add({ title: "B", kind: "completed", workspaceId: "ws1", viewId: "ws1:panel2" });

    store.resolveByEngagement("ws1:panel1", "x");

    const byView = new Map(store.sessions.map((s) => [s.viewId, s.state]));
    expect(byView.get("ws1:panel1")).toBe("resolved");
    expect(byView.get("ws1:panel2")).toBe("finished");
  });

  it("is a no-op for an unknown or empty session id", () => {
    const store = seed("completed");
    store.resolveByEngagement("ws1:nope", "x");
    store.resolveByEngagement("", "x");
    expect(store.sessions[0].state).toBe("finished");
  });
});

describe("notification store — historical (replayed) events", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications");
    window.localStorage.removeItem("strideterm-notifications-v2");
  });

  /** One replayed audit row: a `historical` add with its source order. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function replay(store: any, at: string, rank: number, overrides = {}) {
    return store.add({
      title: "Approval sent",
      kind: "info",
      tier: 3,
      workspaceId: "ws1",
      viewId: "ws1:panel1",
      occurredAt: at,
      historical: true,
      historyRank: rank,
      ...overrides,
    });
  }

  it("places a replayed event by its own time, not at the head", () => {
    const store = useNotificationStore();
    replay(store, "2026-09-03T10:00:02.000Z", 2);
    replay(store, "2026-09-03T10:00:03.000Z", 3);
    // Arrives last but belongs in the middle — a back-fill batch that walks
    // downwards hands the older rows over after the newer ones.
    replay(store, "2026-09-03T10:00:01.000Z", 1);

    expect(store.sessions[0].events.map((event: { at: string }) => event.at)).toEqual([
      "2026-09-03T10:00:03.000Z",
      "2026-09-03T10:00:02.000Z",
      "2026-09-03T10:00:01.000Z",
    ]);
    // `latestAt` follows the newest event, never the last write.
    expect(store.sessions[0].latestAt).toBe("2026-09-03T10:00:03.000Z");
    // `firstAt` follows the oldest, which the replay just moved back.
    expect(store.sessions[0].firstAt).toBe("2026-09-03T10:00:01.000Z");
  });

  it("breaks a same-millisecond tie on the source order", () => {
    const store = useNotificationStore();
    // A burst of auto-approvals inside one turn shares a millisecond, so the
    // timestamp alone cannot order them — the audit row id can.
    replay(store, "2026-09-03T10:00:00.000Z", 7, { body: "seventh" });
    replay(store, "2026-09-03T10:00:00.000Z", 9, { body: "ninth" });
    replay(store, "2026-09-03T10:00:00.000Z", 8, { body: "eighth" });

    expect(store.sessions[0].events.map((event: { body: string }) => event.body)).toEqual([
      "ninth",
      "eighth",
      "seventh",
    ]);
  });

  it("drops the oldest replayed event at the per-session cap, never the newest", () => {
    const store = useNotificationStore();
    // Twenty newer events fill the thread...
    for (let index = 20; index < 40; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index);
    }
    // ...then an older batch arrives, as a continuation always does.
    for (let index = 0; index < 5; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index);
    }

    const events = store.sessions[0].events;
    expect(events).toHaveLength(20);
    expect(events[0].at).toBe("2026-09-03T10:00:00.039Z");
    expect(events[19].at).toBe("2026-09-03T10:00:00.020Z");
    expect(store.sessions[0].latestAt).toBe("2026-09-03T10:00:00.039Z");
  });

  it("drops the oldest replayed session at the session cap, never a newer one", () => {
    const store = useNotificationStore();
    for (let index = 200; index < 400; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index, {
        viewId: `ws1:panel-${index}`,
      });
    }
    expect(store.sessions).toHaveLength(200);

    // An older continuation batch: every one of these is older than all 200,
    // so the cap has to drop THEM rather than the newest threads it holds.
    for (let index = 0; index < 5; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index, {
        viewId: `ws1:panel-${index}`,
      });
    }

    expect(store.sessions).toHaveLength(200);
    expect(store.sessions[0].viewId).toBe("ws1:panel-399");
    expect(store.sessions[199].viewId).toBe("ws1:panel-200");
  });

  it("leaves the live path prepending, however old the event claims to be", () => {
    const store = useNotificationStore();
    store.add({
      title: "A",
      kind: "waiting",
      workspaceId: "ws1",
      viewId: "v1",
      occurredAt: "2026-09-03T10:00:02.000Z",
    });
    // No `historical`: a live arrival is the newest thing in the thread by
    // definition, and its own clock is not evidence to the contrary.
    store.add({
      title: "B",
      kind: "waiting",
      workspaceId: "ws1",
      viewId: "v1",
      occurredAt: "2026-09-03T10:00:01.000Z",
    });

    expect(store.sessions[0].events.map((event: { title: string }) => event.title)).toEqual(["B", "A"]);
    expect(store.sessions[0].latestAt).toBe("2026-09-03T10:00:01.000Z");
  });

  it("makes an event the per-session cap drops a no-op for everything visible", () => {
    const store = useNotificationStore();
    // Twenty kept events, all newer, carrying the labels, category and meta
    // the session must still be showing when this test ends.
    for (let index = 20; index < 40; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index, {
        viewId: "ws1:panel-a",
        workspaceName: "Alpha",
        tabName: "shell",
        category: "approval",
        meta: { profileId: "default", requestId: `req-${index}` },
      });
    }
    // A second, newer thread: the dropped row must not bubble its own thread
    // over this one either.
    replay(store, "2026-09-03T10:00:00.050Z", 50, { viewId: "ws1:panel-b" });
    store.markAllRead();
    expect(store.unreadCount).toBe(0);

    // The continuation batch brings a row older than all twenty kept events.
    replay(store, "2026-09-03T10:00:00.001Z", 1, {
      viewId: "ws1:panel-a",
      workspaceName: "Renamed",
      tabName: "renamed",
      category: "terminal",
      meta: { profileId: "default", requestId: "req-1" },
    });

    const session = store.sessions.find((s: { viewId: string }) => s.viewId === "ws1:panel-a");
    // It is not in the visible history...
    expect(session?.events).toHaveLength(20);
    expect(session?.events.some((event: { at: string }) => event.at === "2026-09-03T10:00:00.001Z")).toBe(false);
    // ...so it changes nothing the user can see: not the state (this is the
    // regression — a row nobody can point at reopened a resolved thread),
    // not the unread count, not the labels, category or meta, and not the
    // thread's place in the list.
    expect(session?.state).toBe("resolved");
    expect(store.unreadCount).toBe(0);
    expect(session?.workspaceName).toBe("Alpha");
    expect(session?.tabName).toBe("shell");
    expect(session?.category).toBe("approval");
    expect(session?.meta?.requestId).toBe("req-39");
    expect(session?.latestAt).toBe("2026-09-03T10:00:00.039Z");
    expect(store.sessions[0].viewId).toBe("ws1:panel-b");
    // `firstAt` is the deliberate exception: the row proves the thread began
    // earlier than history knew, which is a lifetime fact about the thread
    // and not a claim about its current state.
    expect(session?.firstAt).toBe("2026-09-03T10:00:00.001Z");
  });

  it("reports a per-session-cap drop as inserted: false", () => {
    const store = useNotificationStore();
    /** The alert-capture entry point, replaying one audit row. */
    function replayAlert(at: string, rank: number) {
      return store.addAlertEvent({
        title: "Approval sent",
        kind: "info",
        tier: 3,
        workspaceId: "ws1",
        viewId: "ws1:panel1",
        category: "approval",
        meta: { requestId: `req-${rank}` },
        sourceAlertId: `approval:req-${rank}`,
        occurredAt: at,
        historical: true,
        historyRank: rank,
      });
    }
    for (let index = 20; index < 40; index += 1) {
      replayAlert(`2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index);
    }

    // Control: a replay the cap keeps is a real insert.
    expect(replayAlert("2026-09-03T10:00:00.045Z", 45).inserted).toBe(true);
    // The finding: not a duplicate, but not in the history either — the cap
    // dropped it, so `inserted` has to say so.
    expect(replayAlert("2026-09-03T10:00:00.001Z", 1).inserted).toBe(false);
    expect(store.sessions[0].events).toHaveLength(20);
    expect(store.sessions[0].events[19].at).toBe("2026-09-03T10:00:00.021Z");
  });

  it("reports a session-cap drop as inserted: false and leaves the list alone", () => {
    const store = useNotificationStore();
    for (let index = 200; index < 400; index += 1) {
      replay(store, `2026-09-03T10:00:00.${String(index).padStart(3, "0")}Z`, index, {
        viewId: `ws1:panel-${index}`,
      });
    }
    const before = store.sessions.map((s: { viewId: string }) => s.viewId);

    // A brand-new thread, older than all 200 the cap keeps: the slice throws
    // it away, so the store never held it.
    const result = store.addAlertEvent({
      title: "Approval sent",
      kind: "info",
      tier: 3,
      workspaceId: "ws1",
      viewId: "ws1:panel-old",
      category: "approval",
      sourceAlertId: "approval:req-old",
      occurredAt: "2026-09-03T10:00:00.001Z",
      historical: true,
      historyRank: 1,
    });

    expect(result.inserted).toBe(false);
    expect(store.sessions.map((s: { viewId: string }) => s.viewId)).toEqual(before);
  });

  it("keeps a retained mid-thread replay out of the session's newest-event projection", () => {
    const store = useNotificationStore();
    replay(store, "2026-09-03T10:00:03.000Z", 3, {
      workspaceName: "Alpha",
      tabName: "shell",
      category: "approval",
      meta: { requestId: "req-3" },
    });
    store.markAllRead();

    // Older than the head but well inside the cap: real, visible history.
    replay(store, "2026-09-03T10:00:01.000Z", 1, {
      workspaceName: "Renamed",
      tabName: "renamed",
      category: "terminal",
      meta: { requestId: "req-1" },
    });

    const session = store.sessions[0];
    expect(session.events.map((event: { at: string }) => event.at)).toEqual([
      "2026-09-03T10:00:03.000Z",
      "2026-09-03T10:00:01.000Z",
    ]);
    // The session-level projection describes `events[0]`, so an event that
    // did not become the newest one does not rewrite it.
    expect(session.state).toBe("resolved");
    expect(session.workspaceName).toBe("Alpha");
    expect(session.tabName).toBe("shell");
    expect(session.category).toBe("approval");
    expect(session.meta?.requestId).toBe("req-3");
    expect(session.latestAt).toBe("2026-09-03T10:00:03.000Z");
    expect(session.firstAt).toBe("2026-09-03T10:00:01.000Z");
  });

  it("lets a replay that IS the newest event speak for the session", () => {
    const store = useNotificationStore();
    replay(store, "2026-09-03T10:00:01.000Z", 1, { workspaceName: "Alpha", meta: { requestId: "req-1" } });
    store.markAllRead();
    expect(store.sessions[0].state).toBe("resolved");

    // Newer than anything history held — this one is news, and the reopen
    // semantics the back-fill relies on are unchanged.
    replay(store, "2026-09-03T10:00:05.000Z", 5, { workspaceName: "Beta", meta: { requestId: "req-5" } });

    expect(store.sessions[0].state).toBe("finished");
    expect(store.unreadCount).toBe(1);
    expect(store.sessions[0].workspaceName).toBe("Beta");
    expect(store.sessions[0].meta?.requestId).toBe("req-5");
  });
});
