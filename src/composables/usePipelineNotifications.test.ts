/**
 * Profile-scoping tests for usePipelineNotifications.
 *
 * Pipeline check state lives in the shared payload (PR summary per
 * provider). Without profile scoping, a "pipeline failed" toast from
 * profile A would fire on profile B's window too. The composable
 * resolves the owning profile from the parent PR's connection /
 * workspace before pushing into the notification store.
 */
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { defineComponent, nextTick } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { usePipelineNotifications } from "./usePipelineNotifications.js";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";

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
  return mount(
    defineComponent({
      setup() {
        usePipelineNotifications();
        return () => null;
      },
    }),
  );
}

function makePr({
  prKey,
  title,
  connectionId,
  checks,
}: {
  prKey: string;
  title: string;
  connectionId: string;
  checks: Array<{ id: string; name: string; state: string }>;
}) {
  return {
    [prKey]: {
      pullRequest: { title },
      connectionId,
      reviewWorkspaceId: "",
      existingWorkspaceId: "",
      checks: { items: checks },
    },
  };
}

describe("usePipelineNotifications — profile scoping", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
  });

  afterEach(() => {
    delete window.StridetermHost;
  });

  test("keeps resumed check results in Alerts and announces later foreground transitions", async () => {
    window.StridetermHost = { postMessage: vi.fn() };
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const withCheck = (state: string) =>
      buildPayload({
        azureDevops: {
          pullRequests: makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state }],
          }),
        },
      });
    appStore.payload = withCheck("pending");
    const wrapper = mountHarness();
    const setHostVisible = (visible: boolean) =>
      window.dispatchEvent(new CustomEvent("strideterm:host-visibility", { detail: { visible } }));
    setHostVisible(false);
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));
    setHostVisible(true);

    appStore.payload = withCheck("failed");
    await nextTick();
    expect(notifStore.sessions[0].events[0].body).toBe("Pipeline failed");
    expect(notifStore.latestToast).toBeNull();

    appStore.payload = withCheck("pending");
    await nextTick();
    appStore.payload = withCheck("failed");
    await nextTick();
    expect(notifStore.latestToast?.body).toBe("Pipeline failed");
    wrapper.unmount();
  });

  test("drops pipeline transitions whose PR belongs to a different profile", async () => {
    const appStore = useAppStore();
    // Seed initial pending state for both PRs so the composable knows
    // they're "running" before they transition.
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          ...makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state: "pending" }],
          }),
          ...makePr({
            prKey: "pr-2",
            title: "P2 PR",
            connectionId: "conn-b",
            checks: [{ id: "check-2", name: "build", state: "pending" }],
          }),
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });

    const notifStore = useNotificationStore();
    const wrapper = mountHarness();

    // Skip startup grace
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    // Both pipelines transition to succeeded simultaneously.
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          ...makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state: "succeeded" }],
          }),
          ...makePr({
            prKey: "pr-2",
            title: "P2 PR",
            connectionId: "conn-b",
            checks: [{ id: "check-2", name: "build", state: "succeeded" }],
          }),
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    const titles = notifStore.sessions.map((s) => s.events[0].title);
    // p1 (active) lands, p2 (other profile) does NOT.
    expect(titles.some((t) => t.includes("P1 PR"))).toBe(true);
    expect(titles.some((t) => t.includes("P2 PR"))).toBe(false);
    wrapper.unmount();
  });

  test("stamps meta.profileId on the pipeline session", async () => {
    const appStore = useAppStore();
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          ...makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state: "pending" }],
          }),
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });

    const notifStore = useNotificationStore();
    const wrapper = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          ...makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state: "failed" }],
          }),
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions[0].meta?.profileId).toBe("p1");
    wrapper.unmount();
  });

  test("resolves a persisted failed check when the authoritative snapshot shows it pending", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: makePr({
          prKey: "pr-1",
          title: "P1 PR",
          connectionId: "conn-a",
          checks: [{ id: "check-1", name: "build", state: "pending" }],
        }),
        connections: [],
        reviewActivity: [],
      },
    });
    notifStore.add({
      title: "Build failed",
      kind: "review",
      category: "review",
      viewId: "pipeline:pr-1:check-1",
      meta: {
        kind: "pipeline",
        provider: "azure-devops",
        prKey: "pr-1",
        checkId: "check-1",
        checkState: "failed",
        connectionId: "conn-a",
        profileId: "p1",
      },
    });
    const failed = notifStore.sessions[0];
    expect(failed?.state).toBe("finished");
    const wrapper = mountHarness();
    await nextTick();
    expect(notifStore.sessions.find((session) => session.id === failed?.id)?.state).toBe("resolved");
    wrapper.unmount();
  });

  test("keeps an aggregate failure without a detailed thread until checks recover, scoped to the active profile", async () => {
    const appStore = useAppStore();
    const notifStore = useNotificationStore();
    const prs = {
      ...makePr({
        prKey: "pr-1",
        title: "P1 PR",
        connectionId: "conn-a",
        checks: [{ id: "check-1", name: "build", state: "failed" }],
      }),
      ...makePr({
        prKey: "pr-2",
        title: "P2 PR",
        connectionId: "conn-b",
        checks: [{ id: "check-2", name: "build", state: "failed" }],
      }),
    };
    appStore.payload = buildPayload({ azureDevops: { pullRequests: prs, connections: [], reviewActivity: [] } });
    const addAggregate = (prKey: string, connectionId: string, profileId: string) => {
      notifStore.add({
        title: "Checks failed",
        kind: "review",
        category: "review",
        viewId: `pr-checks-failed:${prKey}`,
        meta: {
          kind: "pipeline",
          aggregateChecks: true,
          checkState: "failed",
          provider: "azure-devops",
          prKey,
          connectionId,
          profileId,
        },
      });
      return notifStore.sessions[0];
    };
    const p1 = addAggregate("pr-1", "conn-a", "p1");
    const p2 = addAggregate("pr-2", "conn-b", "p2");
    const wrapper = mountHarness();
    await nextTick();
    expect(notifStore.sessions.find((session) => session.id === p1?.id)?.state).toBe("finished");
    expect(notifStore.sessions.find((session) => session.id === p2?.id)?.state).toBe("finished");

    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          ...makePr({
            prKey: "pr-1",
            title: "P1 PR",
            connectionId: "conn-a",
            checks: [{ id: "check-1", name: "build", state: "succeeded" }],
          }),
          ...makePr({
            prKey: "pr-2",
            title: "P2 PR",
            connectionId: "conn-b",
            checks: [{ id: "check-2", name: "build", state: "succeeded" }],
          }),
        },
        connections: [],
        reviewActivity: [],
      },
    });
    await nextTick();
    expect(notifStore.sessions.find((session) => session.id === p1?.id)?.state).toBe("resolved");
    expect(notifStore.sessions.find((session) => session.id === p2?.id)?.state).toBe("finished");
    wrapper.unmount();
  });

  test("routes by PR's backend-stamped profileId even when the connection lookup fails", async () => {
    // The PR summary carries profileId from the owning connection. Even
    // when the connection is no longer in settings (profile-filtered
    // payload, race after a profile switch), the composable must route
    // by the summary's stamp rather than fall back to the active profile.
    const appStore = useAppStore();
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          "pr-stamped": {
            pullRequest: { title: "Stamped PR" },
            connectionId: "conn-missing",
            profileId: "p1",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
            checks: { items: [{ id: "check-x", name: "build", state: "pending" }] },
          },
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });

    const notifStore = useNotificationStore();
    const wrapper = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          "pr-stamped": {
            pullRequest: { title: "Stamped PR" },
            connectionId: "conn-missing",
            profileId: "p1",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
            checks: { items: [{ id: "check-x", name: "build", state: "succeeded" }] },
          },
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions.some((s) => s.events[0].title.includes("Stamped PR"))).toBe(true);
    expect(notifStore.sessions[0].meta?.profileId).toBe("p1");
    wrapper.unmount();
  });

  test("drops checks whose profile can't be resolved from any source", async () => {
    // No backend stamp, no workspace, connection not in settings — every
    // resolver fails. Falling back to active profile would route a stray
    // ping into whichever window happens to be looking; we must drop.
    const appStore = useAppStore();
    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          "pr-orphan": {
            pullRequest: { title: "Orphan PR" },
            connectionId: "conn-missing",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
            checks: { items: [{ id: "check-o", name: "build", state: "pending" }] },
          },
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });

    const notifStore = useNotificationStore();
    const wrapper = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = buildPayload({
      azureDevops: {
        pullRequests: {
          "pr-orphan": {
            pullRequest: { title: "Orphan PR" },
            connectionId: "conn-missing",
            reviewWorkspaceId: "",
            existingWorkspaceId: "",
            checks: { items: [{ id: "check-o", name: "build", state: "succeeded" }] },
          },
        },
        reviewActivity: [],
        connections: [],
        inboxItems: [],
        lastUpdatedAt: null,
        error: "",
      },
    });
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions.some((s) => s.events[0].title.includes("Orphan PR"))).toBe(false);
    wrapper.unmount();
  });
});

describe("usePipelineNotifications — GitLab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
  });

  const gitlabPayload = (jobs: AnyApi[], extra: AnyApi = {}) =>
    buildPayload({
      gitlab: {
        pullRequests: {
          "gl-conn:7:3": {
            pullRequest: { title: "MR three" },
            connectionId: "gl-conn",
            profileId: "p1",
            checks: { items: jobs },
            ...extra,
          },
        },
      },
    });
  const job = (state: string, extra: AnyApi = {}) => ({
    kind: "job",
    name: "test",
    state,
    rawStatus: state,
    projectId: 7,
    pipelineId: 11,
    jobId: 21,
    ...extra,
  });

  test("notifies once when a GitLab job without an id goes from pending to failure, labelled with the registry provider", async () => {
    const appStore = useAppStore();
    appStore.payload = gitlabPayload([job("pending"), { ...job("pending"), kind: "pipeline", jobId: undefined }]);
    const notifStore = useNotificationStore();
    const wrapper = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = gitlabPayload([job("failure"), { ...job("failure"), kind: "pipeline", jobId: undefined }]);
    await nextTick();
    await flushPromises();

    // The pipeline row is skipped because its jobs are listed: one notification, not two.
    expect(notifStore.sessions).toHaveLength(1);
    expect(notifStore.sessions[0].events[0].title).toContain("MR three");
    expect(notifStore.sessions[0].meta).toMatchObject({ provider: "gitlab", checkState: "failed", profileId: "p1" });
    wrapper.unmount();
  });

  test("ignores retried attempts and does not notify for states that were already terminal", async () => {
    const appStore = useAppStore();
    appStore.payload = gitlabPayload([job("failure")]);
    const notifStore = useNotificationStore();
    const wrapper = mountHarness();
    vi.setSystemTime(new Date("2025-01-01T00:00:10Z"));

    appStore.payload = gitlabPayload([job("failure", { retried: true }), job("success", { jobId: 22 })]);
    await nextTick();
    await flushPromises();

    expect(notifStore.sessions).toHaveLength(0);
    wrapper.unmount();
  });

  test("a successful retry retires only the superseded GitLab job, including after reload", async () => {
    const app = useAppStore();
    const store = useNotificationStore();
    const sibling = (state: string) => job(state, { jobId: 31, stage: "integration" });
    app.payload = gitlabPayload([job("pending"), sibling("pending")]);
    const wrapper = mountHarness();
    vi.advanceTimersByTime(10_000);
    app.payload = gitlabPayload([job("failure"), sibling("failure")]);
    await nextTick();
    expect(store.sessions.filter((s) => s.state === "finished")).toHaveLength(2);
    wrapper.unmount();

    // The failed attempt and its replacement have different job IDs. An unrelated job with
    // the same name is still failing. Resolve by the provider's retried flag, never by name.
    app.payload = gitlabPayload([job("failure", { retried: true }), job("success", { jobId: 22 }), sibling("failure")]);
    const restored = mountHarness();
    await nextTick();
    expect(store.sessions.find((s) => s.meta?.checkId === "job:11:21:test")?.state).toBe("resolved");
    expect(store.sessions.find((s) => s.meta?.checkId === "job:11:31:test")?.state).toBe("finished");
    expect(store.sessions).toHaveLength(2);
    restored.unmount();
  });
});
