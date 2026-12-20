/**
 * Profile-scoping tests for useReviewNotifications.
 *
 * Review activity is broadcast in the shared payload to every window. The
 * composable must skip events whose owning profile differs from the active
 * profile — otherwise a window in profile B would surface PR pings from
 * profile A through the dock, toast and notification sound.
 *
 * These tests run the composable inside a synthetic Vue component (so its
 * `watch` set-up actually fires), mutate `appStore.payload.azureDevops.
 * reviewActivity`, wait a tick, and assert what landed in the notification
 * store.
 */
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { defineComponent, ref, nextTick } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { useReviewNotifications } from "./useReviewNotifications.js";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";
import { fireNotificationAlert } from "./useNotificationSound.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

vi.mock("./useNotificationSound.js", () => ({
  fireNotificationAlert: vi.fn(),
}));

function buildPayload(overrides: AnyApi = {}): AnyApi {
  return {
    meta: { appVersion: "0.0.0", platform: "test", repositoryUrl: "", versionCheck: {}, recoveryCandidates: [] },
    appState: {
      activeWorkspaceId: "",
      profiles: [
        { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
        { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
      ],
      workspaces: [
        { id: "ws-p1", name: "WS1", profileId: "p1", kind: "azure", panels: [] },
        { id: "ws-p2", name: "WS2", profileId: "p2", kind: "azure", panels: [] },
      ],
      windowSlots: [{ id: "slot1", profileId: "p1", activeWorkspaceId: "ws-p1", activeSessionId: "" }],
      settings: {
        integrations: {
          azureDevops: {
            connections: [
              { id: "conn-a", profileId: "p1" },
              { id: "conn-b", profileId: "p2" },
            ],
          },
          github: { connections: [] },
        },
      },
      tabTemplates: [],
      ssh: {
        hosts: [],
        keys: [],
        certificates: [],
        knownHosts: {},
        settings: { defaultAgentMode: "inherit", importedSshConfig: false },
      },
    },
    azureDevops: {
      reviewActivity: [],
      pullRequests: {},
      connections: [],
      inboxItems: [],
      lastUpdatedAt: null,
      error: "",
    },
    github: { reviewActivity: [], pullRequests: {}, connections: [], inboxItems: [], lastUpdatedAt: null, error: "" },
    ...overrides,
  };
}

function mountHarness() {
  const toastRef = ref<AnyApi>(null);
  const wrapper = mount(
    defineComponent({
      setup() {
        useReviewNotifications(toastRef);
        return () => null;
      },
    }),
  );
  return { wrapper, toastRef };
}

describe("useReviewNotifications — profile scoping", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    // Skip the startup grace so emitted events fire immediately. The grace
    // ignores events for the first 5s after mount; pushing the clock past
    // it before mount means every event we add lands as a real notification.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
  });

  afterEach(() => {
    delete window.StridetermHost;
  });

  test("displays current PR activity but keeps a delayed older snapshot quiet in the native client", async () => {
    window.StridetermHost = { postMessage: vi.fn() };
    const appStore = useAppStore();
    const store = useNotificationStore();
    const source = { provider: "github", profileId: "p1", connectionId: "gh", prKey: "gh:acme/widgets:42" };
    const withReviewActivity = (id: string, title: string, at: string) => {
      const payload = buildPayload({ github: { reviewActivity: [{ ...source, id, title, kind: "pr-new", at }] } });
      payload.appState.settings.notifications = { notifyOnActivity: true };
      return payload;
    };
    appStore.payload = buildPayload();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));
    appStore.payload = withReviewActivity("old-pr", "Old pull request", "2024-12-31T23:59:00Z");
    await nextTick();
    expect(store.sessions[0].events[0].title).toBe("Old pull request");
    expect(store.latestToast).toBeNull();

    appStore.payload = withReviewActivity("live-pr", "New pull request", new Date().toISOString());
    await nextTick();
    expect(store.latestToast?.title).toBe("New pull request");
    wrapper.unmount();
  });

  test("removes review history and toasts only for the revoked GitHub account", async () => {
    const appStore = useAppStore();
    const store = useNotificationStore();
    const denied = { id: "gh", profileId: "p1", accessDenied: true };
    const source = { provider: "github", profileId: "p1", connectionId: "gh", prKey: "gh:acme/widgets:42" };
    const add = (title: string, meta: Record<string, string>) =>
      store.add({ title, kind: "review", category: "review", viewId: title, meta });
    const toast = add("Revoked review", source);
    add("Legacy pipeline", { provider: "github", profileId: "p1", prKey: "gh:acme/widgets:42" });
    add("Other profile", { ...source, profileId: "p2" });
    add("Other account", { ...source, connectionId: "gh-backup" });
    add("Azure review", { ...source, provider: "azure-devops" });
    store.pushToast({ ...toast, meta: source, category: "review" });

    appStore.payload = buildPayload();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));
    appStore.payload = buildPayload({
      github: {
        connections: [denied],
        reviewActivity: [{ ...source, id: "stale-event", title: "Stale review", kind: "pr-new" }],
      },
    });
    await nextTick();
    expect(store.sessions.map((session) => session.viewId).sort()).toEqual([
      "Azure review",
      "Other account",
      "Other profile",
    ]);
    expect(store.latestToast).toBeNull();
    expect(fireNotificationAlert).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("resolves and does not replay a historical connection error after authoritative recovery", async () => {
    const appStore = useAppStore();
    const store = useNotificationStore();
    store.add({
      title: "Azure: connection error",
      body: "offline",
      kind: "review",
      category: "review",
      viewId: "connection:conn-a",
      meta: { kind: "connection-error", provider: "azure-devops", connectionId: "conn-a", profileId: "p1" },
    });
    const prior = store.sessions[0];
    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "old-connection-error",
            kind: "connection-error",
            title: "Azure: connection error",
            body: "offline",
            connectionId: "conn-a",
            profileId: "p1",
            prKey: "connection:conn-a",
          },
        ],
        connections: [{ id: "conn-a", profileId: "p1", status: "ok" }],
        pullRequests: {},
      },
    });
    const { wrapper } = mountHarness();
    await nextTick();
    await flushPromises();
    expect(store.sessions.find((session) => session.id === prior?.id)?.state).toBe("resolved");
    expect(store.sessions).toHaveLength(1);
    expect(fireNotificationAlert).not.toHaveBeenCalled();
    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "repeated-connection-error",
            kind: "connection-error",
            title: "Azure: connection error",
            body: "offline",
            connectionId: "conn-a",
            profileId: "p1",
            prKey: "connection:conn-a",
          },
        ],
        connections: [{ id: "conn-a", profileId: "p1", status: "ok" }],
        pullRequests: {},
      },
    });
    await nextTick();
    expect(store.sessions).toHaveLength(1);
    expect(fireNotificationAlert).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("GitLab recovery without a new activity event resolves only the active profile thread", async () => {
    const appStore = useAppStore();
    const store = useNotificationStore();
    appStore.payload = buildPayload({
      gitlab: {
        reviewActivity: [],
        connections: [
          { id: "gl-a", profileId: "p1", status: "error" },
          { id: "gl-b", profileId: "p2", status: "error" },
        ],
        pullRequests: {},
      },
    });
    store.add({
      title: "gl-a error",
      kind: "review",
      category: "review",
      viewId: "connection:gl-a",
      meta: { kind: "connection-error", provider: "gitlab", connectionId: "gl-a", profileId: "p1" },
    });
    store.add({
      title: "gl-b error",
      kind: "review",
      category: "review",
      viewId: "connection:gl-b",
      meta: { kind: "connection-error", provider: "gitlab", connectionId: "gl-b", profileId: "p2" },
    });
    const activeThread = store.sessions.find((session) => session.meta?.connectionId === "gl-a");
    const otherThread = store.sessions.find((session) => session.meta?.connectionId === "gl-b");
    const { wrapper } = mountHarness();
    appStore.payload = buildPayload({
      gitlab: {
        reviewActivity: [],
        connections: [
          { id: "gl-a", profileId: "p1", status: "ok" },
          { id: "gl-b", profileId: "p2", status: "ok" },
        ],
        pullRequests: {},
      },
    });
    await nextTick();
    expect(store.sessions.find((session) => session.id === activeThread?.id)?.state).toBe("resolved");
    expect(store.sessions.find((session) => session.id === otherThread?.id)?.state).toBe("finished");
    wrapper.unmount();
  });

  test("drops events whose owning profile differs from the active profile", async () => {
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const notifStore = useNotificationStore();

    const { wrapper } = mountHarness();
    // Advance past STARTUP_GRACE_MS (5s) so the next batch isn't seeded silently.
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    // Two events: one stamped with conn-a (profile p1, active), one with
    // conn-b (profile p2, other). Only the p1 event should land.
    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "ev-p2",
            connectionId: "conn-b",
            prKey: "pr-2",
            title: "p2 PR comment",
            body: "from profile 2",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
          {
            id: "ev-p1",
            connectionId: "conn-a",
            prKey: "pr-1",
            title: "p1 PR comment",
            body: "from profile 1",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    const titles = notifStore.sessions.map((s) => s.events[0].title);
    expect(titles).toContain("p1 PR comment");
    expect(titles).not.toContain("p2 PR comment");
    wrapper.unmount();
  });

  test("stamps meta.profileId on the session so the NotificationCenter filter can see it", async () => {
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const notifStore = useNotificationStore();

    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "ev-x",
            connectionId: "conn-a",
            prKey: "pr-x",
            title: "test",
            body: "",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions[0].meta?.profileId).toBe("p1");
    wrapper.unmount();
  });

  test("the OS popup names the pull request in its body, where a long title still wraps", async () => {
    const appStore = useAppStore();
    const initial = buildPayload();
    initial.appState.settings.notifications = { notifyOnActivity: true };
    appStore.payload = initial;
    vi.mocked(fireNotificationAlert).mockClear();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    const activityPayload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "comment-popup",
            kind: "pr-new-comment",
            connectionId: "conn-a",
            prKey: "pr-12",
            pullRequestTitle: "Fix login",
            title: "New comment on repo #12",
            body: "Jana: looks good",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    activityPayload.appState.settings.notifications = { notifyOnActivity: true };
    appStore.payload = activityPayload;
    await nextTick();
    await flushPromises();

    expect(fireNotificationAlert).toHaveBeenCalledWith(
      "New comment on repo #12",
      "Fix login\nJana: looks good",
      expect.objectContaining({ tier: 2 }),
    );
    wrapper.unmount();
  });

  test("keeps the latest comment target and clears it when a later PR event is not a comment", async () => {
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const notifStore = useNotificationStore();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "comment-1",
            kind: "pr-new-comment",
            connectionId: "conn-a",
            prKey: "pr-1",
            title: "New comment",
            commentTarget: { kind: "azure-thread-comment", threadId: "8", commentId: "12" },
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();
    expect(notifStore.sessions[0].meta?.commentTarget).toEqual({
      kind: "azure-thread-comment",
      threadId: "8",
      commentId: "12",
    });

    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "vote-2",
            kind: "pr-vote-changed",
            connectionId: "conn-a",
            prKey: "pr-1",
            title: "Review changed",
          },
          {
            id: "comment-1",
            kind: "pr-new-comment",
            connectionId: "conn-a",
            prKey: "pr-1",
            title: "New comment",
            commentTarget: { kind: "azure-thread-comment", threadId: "8", commentId: "12" },
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();
    expect(notifStore.sessions[0].meta?.kind).toBe("pr-vote-changed");
    expect(notifStore.sessions[0].meta?.commentTarget).toBeNull();
    wrapper.unmount();
  });

  test("events with an unresolvable owner are dropped", async () => {
    // Backend stamps event.profileId from the owning connection, so a
    // missing profileId here means every source failed: no stamp on the
    // event, no workspace match, and no connection match. Routing such
    // an event to the active profile would silently leak profile-A
    // notifications into whichever window happens to be looking.
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const notifStore = useNotificationStore();

    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "ev-unknown",
            connectionId: "missing-conn",
            prKey: "pr-u",
            title: "unknown",
            body: "",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions.map((s) => s.events[0].title)).not.toContain("unknown");
    wrapper.unmount();
  });

  test("events with backend-stamped profileId route by that stamp, not by lookup", async () => {
    // The PR summary builder stamps event.profileId from connection.profileId
    // even when the workspace lookup would race (deleted workspace, fresh
    // connection without a review workspace yet). The composable must trust
    // the stamp first.
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const notifStore = useNotificationStore();

    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "ev-stamped",
            // No connection in payload, no workspace — only stamp.
            connectionId: "gone",
            profileId: "p1",
            prKey: "pr-stamped",
            title: "from stamp",
            body: "",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions.map((s) => s.events[0].title)).toContain("from stamp");
    expect(notifStore.sessions[0].meta?.profileId).toBe("p1");
    wrapper.unmount();
  });

  test("imports a new ready PR from the initial snapshot silently and dedupes it across reloads", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = buildPayload({
      azureDevops: {
        reviewActivity: [
          {
            id: "pr-ready-1",
            kind: "pr-ready",
            provider: "azure-devops",
            prKey: "pr-17",
            profileId: "p1",
            connectionId: "conn-a",
            draftState: "ready",
            pullRequestTitle: "Improve startup",
            pullRequestNumber: 17,
            repositoryName: "service",
            headSha: "head-1",
            title: "Pull request is ready",
            body: "Improve startup",
          },
        ],
        connections: [],
        inboxItems: [],
        pullRequests: {},
        lastUpdatedAt: null,
        error: "",
      },
    });

    const first = mountHarness();
    await nextTick();
    expect(notifStore.sessions).toHaveLength(1);
    expect(notifStore.sessions[0].meta).toMatchObject({
      draftState: "ready",
      reviewActionKind: "pr-ready",
      headSha: "head-1",
    });
    expect(first.toastRef.value).toBeNull();
    first.wrapper.unmount();

    const second = mountHarness();
    await nextTick();
    expect(notifStore.sessions[0].events).toHaveLength(1);
    second.wrapper.unmount();
  });

  test("does not consume another profile's event before that profile is active", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = buildPayload();
    const event = {
      id: "p2-pr-ready",
      kind: "pr-ready",
      provider: "azure-devops",
      prKey: "pr-p2",
      profileId: "p2",
      connectionId: "conn-b",
      draftState: "ready",
      title: "P2 ready",
      body: "",
    };
    const { wrapper } = mountHarness();

    appStore.payload = buildPayload({
      azureDevops: { reviewActivity: [event], connections: [], inboxItems: [], pullRequests: {} },
    });
    await nextTick();
    expect(notifStore.sessions).toHaveLength(0);

    const activePayload = buildPayload();
    appStore.payload = buildPayload({
      appState: {
        ...activePayload.appState,
        windowSlots: [{ id: "slot1", profileId: "p2", activeWorkspaceId: "ws-p2", activeSessionId: "" }],
      },
      azureDevops: { reviewActivity: [event], connections: [], inboxItems: [], pullRequests: {} },
    });
    await nextTick();
    expect(notifStore.sessions.map((session) => session.events[0].title)).toContain("P2 ready");
    wrapper.unmount();
  });
});

describe("useReviewNotifications — GitLab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
  });

  test("surfaces gitlab review activity with the provider stamped, scoped by integrations.gitlab", async () => {
    const appStore = useAppStore();
    const base = buildPayload();
    base.appState.settings.integrations.gitlab = {
      connections: [
        { id: "gl-a", profileId: "p1" },
        { id: "gl-b", profileId: "p2" },
      ],
    };
    appStore.payload = base;
    const notifStore = useNotificationStore();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = {
      ...base,
      gitlab: {
        reviewActivity: [
          { id: "gl-ev-1", kind: "pr-new-comment", connectionId: "gl-a", prKey: "gl-a:7:3", title: "mine", body: "" },
          { id: "gl-ev-2", kind: "pr-new-comment", connectionId: "gl-b", prKey: "gl-b:7:4", title: "theirs", body: "" },
        ],
      },
    };
    await nextTick();
    await flushPromises();

    const titles = notifStore.sessions.map((s) => s.events[0].title);
    expect(titles).toContain("mine");
    expect(titles).not.toContain("theirs");
    expect(notifStore.sessions.find((s) => s.events[0].title === "mine")?.meta).toMatchObject({
      provider: "gitlab",
      profileId: "p1",
    });
    wrapper.unmount();
  });

  test("keeps check failure activity while reserving attention for author aggregates without detailed duplicates", async () => {
    const appStore = useAppStore();
    const base = buildPayload();
    base.appState.settings.integrations.gitlab = { connections: [{ id: "gl-a", profileId: "p1" }] };
    appStore.payload = base;
    const store = useNotificationStore();
    store.add({
      title: "Build failed",
      kind: "review",
      category: "review",
      viewId: "pipeline:gl-a:repo:1:job:2",
      meta: {
        kind: "pipeline",
        provider: "gitlab",
        prKey: "gl-a:repo:1",
        checkId: "job:2",
        checkState: "failed",
        connectionId: "gl-a",
        profileId: "p1",
      },
    });
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));
    const aggregate = {
      id: "aggregate-1",
      kind: "pr-checks-failed",
      role: "author",
      provider: "gitlab",
      connectionId: "gl-a",
      profileId: "p1",
      prKey: "gl-a:repo:1",
      title: "Pipeline failing",
      body: "2 checks failed.",
    };
    appStore.payload = { ...base, gitlab: { reviewActivity: [aggregate], connections: [], pullRequests: {} } };
    await nextTick();
    expect(store.sessions).toHaveLength(2);
    expect(
      store.sessions.find(
        (session) => session.meta?.prKey === aggregate.prKey && session.meta?.aggregateChecks !== true,
      )?.meta,
    ).not.toHaveProperty("checkState");

    appStore.payload = {
      ...base,
      gitlab: {
        reviewActivity: [{ ...aggregate, id: "aggregate-passive", role: "observer", prKey: "gl-a:repo:2" }],
        connections: [],
        pullRequests: {},
      },
    };
    await nextTick();
    expect(store.sessions).toHaveLength(3);
    expect(store.sessions.find((session) => session.meta?.prKey === "gl-a:repo:2")?.meta).not.toHaveProperty(
      "checkState",
    );
    wrapper.unmount();
  });

  test("records an author aggregate check failure when there is no detailed thread", async () => {
    const appStore = useAppStore();
    const base = buildPayload();
    base.appState.settings.integrations.gitlab = { connections: [{ id: "gl-a", profileId: "p1" }] };
    appStore.payload = base;
    const store = useNotificationStore();
    const { wrapper } = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));
    const failed = {
      id: "aggregate-2",
      kind: "pr-checks-failed",
      role: "author",
      provider: "gitlab",
      connectionId: "gl-a",
      profileId: "p1",
      prKey: "gl-a:repo:3",
      title: "Pipeline failing",
      body: "2 checks failed.",
    };
    function updateActivity(events: (typeof failed)[]) {
      appStore.payload = { ...base, gitlab: { reviewActivity: events, connections: [], pullRequests: {} } };
    }
    updateActivity([failed]);
    await nextTick();
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0].viewId).toBe("pr-checks-failed:gl-a:repo:3");
    expect(store.sessions[0].meta).toMatchObject({
      kind: "pipeline",
      checkState: "failed",
      aggregateChecks: true,
      profileId: "p1",
    });
    const passed = { ...failed, id: "passed", kind: "pr-checks-passed" };
    const aggregateId = store.sessions[0].id;
    updateActivity([passed, failed]);
    await nextTick();
    expect(store.sessions.find((session) => session.id === aggregateId)?.state).toBe("resolved");

    updateActivity([{ ...failed, id: "failed-again" }, passed, failed]);
    await nextTick();
    expect(store.sessions.find((session) => session.id === aggregateId)?.state).toBe("finished");
    wrapper.unmount();
  });

  test("a payload without a gitlab slice (older host) raises nothing and does not throw", async () => {
    const appStore = useAppStore();
    const payload = buildPayload();
    delete payload.gitlab;
    appStore.payload = payload;
    const { wrapper } = mountHarness();
    await nextTick();
    expect(useNotificationStore().sessions).toHaveLength(0);
    wrapper.unmount();
  });
});
