import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { useAppStore } from "../stores/app.js";
import { isPendingNotificationQuestion, useNotificationStore } from "../stores/notifications.js";
import { useNotificationInbox } from "./useNotificationInbox.js";

describe("useNotificationInbox", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps attention before activity and restores expired snoozes while the panel is closed", async () => {
    const app = useAppStore();
    app.payload = {
      appState: {
        workspaces: [{ id: "ws", name: "Workspace", profileId: "p1" }],
        profiles: [{ id: "p1", name: "Profile" }],
        activeWorkspaceId: "ws",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws" }],
      },
    } as never;
    const store = useNotificationStore();
    store.add({ title: "Question", kind: "question", workspaceId: "ws", viewId: "ws:tab", meta: { profileId: "p1" } });
    store.add({
      title: "Finished",
      kind: "completed",
      workspaceId: "ws",
      viewId: "ws:done",
      meta: { profileId: "p1" },
    });
    store.snooze("ws:ws:tab", 1_000);

    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;
    expect(store.panelOpen).toBe(false);
    expect(inbox.attentionSessions.value).toHaveLength(0);
    expect(inbox.snoozedSessions.value.map((session) => session.id)).toEqual(["ws:ws:tab"]);
    expect(inbox.activitySessions.value.map((session) => session.events[0].title)).toEqual(["Finished"]);

    vi.advanceTimersByTime(1_001);
    await nextTick();
    expect(inbox.attentionSessions.value.map((session) => session.events[0].title)).toEqual(["Question"]);
    expect(inbox.snoozedSessions.value).toHaveLength(0);
    scope.stop();
  });

  it("keeps unreviewed output in its own queue and sorts expiring decisions before older requests", () => {
    const app = useAppStore();
    app.payload = {
      appState: {
        workspaces: [{ id: "ws", name: "Workspace", profileId: "p1" }],
        profiles: [{ id: "p1", name: "Profile" }],
        activeWorkspaceId: "ws",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws" }],
      },
    } as never;
    const store = useNotificationStore();
    store.add({
      title: "Older but soon deadline",
      kind: "question",
      workspaceId: "ws",
      viewId: "ws:older",
      occurredAt: "2026-01-01T00:00:01.000Z",
      meta: { profileId: "p1", deadlineAt: 2_000 },
    });
    store.add({
      title: "Newer but later deadline",
      kind: "question",
      workspaceId: "ws",
      viewId: "ws:newer",
      occurredAt: "2026-01-01T00:00:02.000Z",
      meta: { profileId: "p1", deadlineAt: 3_000 },
    });
    store.add({
      title: "No deadline",
      kind: "question",
      workspaceId: "ws",
      viewId: "ws:none",
      occurredAt: "2026-01-01T00:00:03.000Z",
      meta: { profileId: "p1" },
    });
    store.add({
      title: "Result to review",
      kind: "completed",
      workspaceId: "ws",
      viewId: "ws:result",
      reviewable: true,
      meta: { profileId: "p1", exitCode: 0 },
    });
    store.add({
      title: "Already reviewed",
      kind: "completed",
      workspaceId: "ws",
      viewId: "ws:reviewed",
      reviewable: true,
      meta: { profileId: "p1" },
    });
    store.markNotificationReviewed("ws:ws:reviewed");

    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;
    expect(inbox.attentionSessions.value.map((session) => session.events[0].title)).toEqual([
      "Older but soon deadline",
      "Newer but later deadline",
      "No deadline",
    ]);
    expect(inbox.reviewSessions.value.map((session) => session.events[0].title)).toEqual(["Result to review"]);
    expect(inbox.activitySessions.value.map((session) => session.events[0].title)).toEqual(["Already reviewed"]);
    scope.stop();
  });

  it("orders explicit questions before waits and failures without inheriting historical urgency", () => {
    const app = useAppStore();
    app.payload = {
      appState: {
        workspaces: [{ id: "ws", name: "Workspace", profileId: "p1" }],
        profiles: [{ id: "p1", name: "Profile" }],
        activeWorkspaceId: "ws",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws" }],
      },
    } as never;
    const store = useNotificationStore();
    store.add({
      title: "Older question",
      kind: "question",
      urgency: "urgent",
      workspaceId: "ws",
      viewId: "ws:mixed",
      occurredAt: "2026-01-01T00:00:01.000Z",
    });
    store.add({
      title: "Completed answer",
      kind: "completed",
      workspaceId: "ws",
      viewId: "ws:mixed",
      occurredAt: "2026-01-01T00:00:02.000Z",
    });
    store.add({
      title: "Newer wait",
      kind: "waiting",
      workspaceId: "ws",
      viewId: "ws:mixed",
      occurredAt: "2026-01-01T00:00:03.000Z",
    });
    store.add({
      title: "Other wait",
      kind: "waiting",
      workspaceId: "ws",
      viewId: "ws:wait",
      urgency: "urgent",
      occurredAt: "2026-01-01T00:00:04.000Z",
    });
    store.add({
      title: "AskUserQuestion",
      kind: "waiting",
      workspaceId: "ws",
      viewId: "ws:ask-title",
      occurredAt: "2026-01-01T00:00:06.000Z",
    });
    store.add({
      title: "Claude Code",
      body: "AskUserQuestion",
      kind: "waiting",
      workspaceId: "ws",
      viewId: "ws:ask-body",
      occurredAt: "2026-01-01T00:00:07.000Z",
    });
    store.add({
      title: "Check failed",
      kind: "review",
      category: "review",
      workspaceId: "ws",
      viewId: "pipeline:pr:check",
      meta: { profileId: "p1", kind: "pipeline", checkState: "failed" },
      occurredAt: "2026-01-01T00:00:05.000Z",
    });
    store.add({
      title: "Old urgent result",
      kind: "completed",
      workspaceId: "ws",
      viewId: "ws:done",
      urgency: "urgent",
    });

    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;
    expect(isPendingNotificationQuestion(store.sessions.find((session) => session.viewId === "ws:mixed")!)).toBe(false);
    expect(isPendingNotificationQuestion(store.sessions.find((session) => session.viewId === "ws:ask-body")!)).toBe(
      true,
    );
    expect(isPendingNotificationQuestion(store.sessions.find((session) => session.viewId === "ws:ask-title")!)).toBe(
      true,
    );
    expect(inbox.attentionSessions.value.map((session) => session.events[0].title)).toEqual([
      "AskUserQuestion",
      "Claude Code",
      "Other wait",
      "Newer wait",
      "Check failed",
    ]);
    expect(inbox.activitySessions.value.some((session) => session.events[0].title === "Old urgent result")).toBe(true);
    scope.stop();
  });

  it("restores the same waiting or resolved lifecycle when a snooze is brought back", () => {
    const app = useAppStore();
    app.payload = {
      appState: {
        workspaces: [{ id: "ws", name: "Workspace", profileId: "p1" }],
        profiles: [{ id: "p1", name: "Profile" }],
        activeWorkspaceId: "ws",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws" }],
      },
    } as never;
    const store = useNotificationStore();
    store.add({ title: "Question", kind: "question", workspaceId: "ws", viewId: "ws:tab" });
    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;

    store.snooze("ws:ws:tab", 10_000);
    expect(inbox.snoozedSessions.value.map((session) => session.id)).toEqual(["ws:ws:tab"]);
    store.unsnooze("ws:ws:tab");
    expect(store.sessions[0].state).toBe("waiting");
    expect(inbox.attentionSessions.value.map((session) => session.id)).toEqual(["ws:ws:tab"]);

    store.snooze("ws:ws:tab", 10_000);
    store.setState("ws:ws:tab", "resolved");
    store.unsnooze("ws:ws:tab");
    expect(store.sessions[0].state).toBe("resolved");
    expect(inbox.attentionSessions.value).toHaveLength(0);
    expect(inbox.activitySessions.value.map((session) => session.id)).toEqual(["ws:ws:tab"]);
    scope.stop();
  });

  it("reconciles an expired reminder when a fresh snapshot arrives after idle", () => {
    const app = useAppStore();
    app.payload = {
      appState: {
        workspaces: [{ id: "ws", name: "Workspace", profileId: "p1" }],
        profiles: [{ id: "p1", name: "Profile" }],
        activeWorkspaceId: "ws",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws" }],
      },
    } as never;
    const store = useNotificationStore();
    store.add({ title: "Question", kind: "question", workspaceId: "ws", viewId: "ws:tab" });
    store.snooze("ws:ws:tab", 1_000);
    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;
    expect(inbox.snoozedSessions.value).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2_000);
    store.add({ title: "Fresh activity", kind: "completed", workspaceId: "ws", viewId: "ws:done" });

    expect(inbox.snoozedSessions.value).toHaveLength(0);
    expect(inbox.attentionSessions.value.map((session) => session.id)).toEqual(["ws:ws:tab"]);
    scope.stop();
  });

  it("keeps snoozed reminders scoped to the active profile", () => {
    vi.stubGlobal("strideterm", {
      startupFlags: { windowId: "win", disableWebgl: false },
    });
    const app = useAppStore();
    const payload = {
      appState: {
        workspaces: [
          { id: "ws-a", name: "A", profileId: "p1" },
          { id: "ws-b", name: "B", profileId: "p2" },
        ],
        profiles: [
          { id: "p1", name: "One" },
          { id: "p2", name: "Two" },
        ],
        activeWorkspaceId: "ws-a",
        windowSlots: [{ id: "win", profileId: "p1", activeWorkspaceId: "ws-a" }],
      },
    };
    app.payload = payload as never;
    const store = useNotificationStore();
    store.add({ title: "A", kind: "waiting", workspaceId: "ws-a", viewId: "ws-a:tab", meta: { profileId: "p1" } });
    store.add({ title: "B", kind: "waiting", workspaceId: "ws-b", viewId: "ws-b:tab", meta: { profileId: "p2" } });
    store.snooze("ws-b:ws-b:tab", 10_000);

    const scope = effectScope();
    const inbox = scope.run(() => useNotificationInbox())!;
    expect(inbox.snoozedSessions.value).toHaveLength(0);
    expect(inbox.attentionSessions.value.map((session) => session.workspaceId)).toEqual(["ws-a"]);

    app.payload = {
      ...payload,
      appState: {
        ...payload.appState,
        activeWorkspaceId: "ws-b",
        windowSlots: [{ id: "win", profileId: "p2", activeWorkspaceId: "ws-b" }],
      },
    } as never;
    expect(inbox.snoozedSessions.value.map((session) => session.workspaceId)).toEqual(["ws-b"]);
    expect(inbox.attentionSessions.value).toHaveLength(0);
    scope.stop();
  });
});
