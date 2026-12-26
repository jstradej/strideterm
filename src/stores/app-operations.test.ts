import { describe, it, expect, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { ref, shallowRef, computed } from "vue";
import { isMobileViewport } from "../composables/useIsNarrow.js";
import { createWorkspaceActions } from "./app-workspace-actions.js";
import { needsNotificationAttention, useNotificationStore } from "./notifications.js";
import type { OperationFinished } from "../../electron/shared/operation-events.js";

interface AnyApi {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}

function makeActions(profileId = "profile-a") {
  const payload = shallowRef<AnyApi>({
    appState: { workspaces: [{ id: "ws-task", name: "Implement plan" }], activeWorkspaceId: "" },
  });
  const myActiveProfileId = ref<string | null>(profileId);
  const ctx = {
    payload,
    activeViewId: ref(null),
    activeSessionId: ref(null),
    myActiveWorkspaceId: computed(() => ""),
    myActiveProfileId,
    isRemoteTransport: ref(false),
    splitGroup: ref(null),
    hiddenViewIds: ref(new Set<string>()),
    workspaceTabs: computed(() => []),
    overlay: ref(null),
    overlayProps: ref({}),
    optimisticallyDeletedIds: ref(new Set<string>()),
    getApi: () => ({}),
    adoptPayload: () => {},
    withSuppressedBroadcast: async (fn: () => Promise<void>) => fn(),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { actions: createWorkspaceActions(ctx as any), myActiveProfileId };
}

const started: OperationFinished = {
  operationId: "op-1",
  kind: "task.provision",
  profileId: "profile-a",
  workspaceId: "ws-task",
  finishedAt: "2026-10-17T10:00:00.000Z",
  result: { workspaceId: "ws-task", taskId: "t1", name: "Implement plan", awaitingUserInTerminal: ["worker", "judge"] },
};
const failed: OperationFinished = {
  operationId: "op-2",
  kind: "task.provision",
  profileId: "profile-a",
  finishedAt: "2026-10-17T10:01:00.000Z",
  error: { code: "checkout_conflict", message: "Branch already exists" },
};

describe("operation:finished reporting", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });
  it("restores past operations silently on phones but shows live failures", () => {
    const previous = isMobileViewport.value;
    isMobileViewport.value = true;
    try {
      const { actions } = makeActions();
      const notifications = useNotificationStore();
      actions.reportOperationRuns([started]);
      expect(notifications.sessions).toHaveLength(1);
      expect(notifications.latestToast).toBeNull();
      actions.reportOperationFinished(failed);
      expect(notifications.latestToast?.kind).toBe("error");
    } finally {
      isMobileViewport.value = previous;
    }
  });

  it("leaves the outcome of a GitHub Actions command to its view", () => {
    const { actions } = makeActions();
    actions.reportOperationFinished({
      ...started,
      operationId: "op-actions",
      kind: "github-actions-command",
      result: { kind: "rejected" },
    });
    expect(useNotificationStore().sessions).toHaveLength(0);
  });

  it("reports automation worktree creation as a navigable operation", () => {
    const { actions } = makeActions();
    actions.reportOperationFinished({
      operationId: "op-auto",
      kind: "automation.provision",
      profileId: "profile-a",
      workspaceId: "ws-task",
      finishedAt: "2026-10-17T10:00:00.000Z",
      result: { workspaceId: "ws-task", name: "Nightly" },
    });
    const session = useNotificationStore().sessions[0];
    expect(session.workspaceId).toBe("ws-task");
    expect(session.events[0].title).toBe("Automation created");
    expect(session.events[0].body).toContain("Nightly");
  });

  it("reports agent changes once and only in the matching profile", () => {
    const change = {
      changeId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
      workspaceId: "ws-task",
      profileId: "profile-a",
      workspaceName: "Daily",
      action: "created",
      summary: "Daily; Claude",
      at: "2026-10-17T10:00:00.000Z",
    };
    const { actions, myActiveProfileId } = makeActions("profile-b");
    actions.reportAutomationAgentChanges([change]);
    expect(useNotificationStore().sessions).toHaveLength(0);
    myActiveProfileId.value = "profile-a";
    actions.reportAutomationAgentChanges([change, change]);
    const session = useNotificationStore().sessions[0];
    expect(session.events).toHaveLength(1);
    expect(session.events[0].title).toBe("Agent created automation Daily");
    expect(session.viewId).toBe("automation:ws-task");
  });

  it("labels system disablements without attributing them to an agent", () => {
    const { actions } = makeActions();
    actions.reportAutomationAgentChanges([
      {
        changeId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
        workspaceId: "ws-task",
        profileId: "profile-a",
        workspaceName: "Daily",
        action: "disabled",
        source: "system",
        summary: "Disabled: parent-removed",
        at: "2026-10-17T10:00:00.000Z",
      },
    ]);
    expect(useNotificationStore().sessions[0].events[0].title).toBe("Automation Daily disabled");
  });

  it("replays automation completions only in their profile and deduplicates live delivery and reload", () => {
    const run = {
      workspaceId: "ws-task",
      profileId: "profile-a",
      runId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
      state: "succeeded" as const,
      resultExcerpt: "Done",
    };
    const { actions, myActiveProfileId } = makeActions("profile-b");
    actions.reportAutomationRun(run);
    expect(useNotificationStore().sessions).toHaveLength(0);
    myActiveProfileId.value = "profile-a";
    actions.reportAutomationRuns([{ ...run, finishedAt: "2026-10-17T10:00:00.000Z" }]);
    actions.reportAutomationRun(run);
    const session = useNotificationStore().sessions[0];
    expect(session.category).toBe("automation");
    expect(session.viewId).toBe("automation:ws-task");
    expect(session.events).toHaveLength(1);
    useNotificationStore().clearAll();
    setActivePinia(createPinia());
    makeActions().actions.reportAutomationRuns([{ ...run, finishedAt: "2026-10-17T10:00:00.000Z" }]);
    expect(useNotificationStore().sessions).toHaveLength(0);
  });
  it("keeps scheduled completion quiet and lets the newest replayed outcome own attention", () => {
    const { actions } = makeActions();
    const olderFailure = {
      workspaceId: "ws-task",
      profileId: "profile-a",
      runId: "79a7cd7a-1e1b-4d80-9572-9dd68cf50ba4",
      state: "failed" as const,
      reason: "missing token",
      finishedAt: "2026-10-17T10:00:00.000Z",
    };
    const newerSuccess = {
      ...olderFailure,
      runId: "c52ef4b4-62a9-4c62-9e90-d5abc7d300ec",
      state: "succeeded" as const,
      reason: undefined,
      finishedAt: "2026-10-17T11:00:00.000Z",
    };
    actions.reportAutomationRuns([newerSuccess, olderFailure]);
    const notifications = useNotificationStore();
    const session = notifications.sessions[0];
    expect(session.meta?.automationFailure).toBe(false);
    expect(session.events[0].title).toBe("Automation completed");
    expect(notifications.latestToast).toBeNull();
  });
  it("keeps a live scheduled success in history without interrupting", () => {
    const { actions } = makeActions();
    actions.reportAutomationRun({
      workspaceId: "ws-task",
      profileId: "profile-a",
      runId: "ac7e38de-45dd-4482-b186-b437708f1ed2",
      state: "succeeded",
      resultExcerpt: "Completed the scheduled work.",
    });
    const notifications = useNotificationStore();
    expect(notifications.sessions[0].events[0].title).toBe("Automation completed");
    expect(notifications.latestToast).toBeNull();
  });
  it("reports an automatic disable alongside its failed run", () => {
    const { actions } = makeActions();
    const run = {
      workspaceId: "ws-task",
      profileId: "profile-a",
      runId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
      state: "failed" as const,
      disabledReason: "failures" as const,
    };
    actions.reportAutomationRun(run);
    actions.reportAutomationRun(run);
    const events = useNotificationStore().sessions.flatMap((session) => session.events);
    expect(events.map((event) => event.title)).toContain("Automation disabled after failures");
    expect(needsNotificationAttention(useNotificationStore().sessions[0])).toBe(true);
    expect(events).toHaveLength(1);
    expect(useNotificationStore().sessions[0].meta?.automationFailure).toBe(true);
  });
  it("clears the automation reminder when the owner re-enables it", () => {
    const { actions } = makeActions();
    actions.reportAutomationAgentChanges([
      {
        changeId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
        workspaceId: "ws-task",
        profileId: "profile-a",
        workspaceName: "Daily",
        action: "disabled",
        source: "system",
        summary: "Disabled after repeated failures",
        at: "2026-10-17T10:00:00.000Z",
      },
    ]);
    const notifications = useNotificationStore();
    expect(notifications.sessions[0].meta?.automationFailure).toBe(true);
    actions.reportAutomationAgentChanges([
      {
        changeId: "49f95d88-ad67-4240-8d85-67cdf3f5e1b4",
        workspaceId: "ws-task",
        profileId: "profile-a",
        workspaceName: "Daily",
        action: "enabled",
        summary: "Enabled by owner",
        at: "2026-10-17T11:00:00.000Z",
      },
    ]);
    expect(notifications.sessions[0].meta?.automationFailure).toBe(false);
  });
  it("keeps replayed system disablement actionable without interrupting on reconnect", () => {
    const { actions } = makeActions();
    actions.reportAutomationAgentChanges(
      [
        {
          changeId: "d312a102-e7bb-4898-9c54-9aa9c3e26858",
          workspaceId: "ws-task",
          profileId: "profile-a",
          workspaceName: "Daily",
          action: "disabled",
          source: "system",
          summary: "Disabled after repeated failures",
          at: "2026-10-17T10:00:00.000Z",
        },
      ],
      { late: true },
    );
    const notifications = useNotificationStore();
    expect(notifications.sessions[0].meta?.automationFailure).toBe(true);
    expect(notifications.latestToast).toBeNull();
  });

  it("reports a live task.provision success once, naming the trust dialog panels", () => {
    const { actions } = makeActions();
    actions.reportOperationFinished(started);
    actions.reportOperationFinished(started);
    const events = useNotificationStore().sessions.flatMap((s: AnyApi) => s.events);
    expect(events).toHaveLength(1);
    expect(events[0].title).toBe("Task agents started");
    expect(events[0].body).toContain("Worker and Judge");
    expect(events[0].body).toContain("trust dialog");
    expect(events[0].body).toContain("not mean the implementation is done");
  });

  it("reports an error outcome as an error notification with the message", () => {
    const { actions } = makeActions();
    actions.reportOperationFinished(failed);
    const events = useNotificationStore().sessions.flatMap((s: AnyApi) => s.events);
    expect(events[0].title).toBe("Task agents could not be started");
    expect(events[0].body).toBe("Branch already exists");
    expect(events[0].kind).toBe("error");
  });

  it("takes results from the payload snapshot and ignores malformed entries", () => {
    const { actions } = makeActions();
    actions.reportOperationRuns([started, { operationId: "" }, "x"]);
    expect(useNotificationStore().sessions.flatMap((s: AnyApi) => s.events)).toHaveLength(1);
  });

  it("skips another profile and reports it after the user switches to it", () => {
    const { actions, myActiveProfileId } = makeActions("profile-b");
    actions.reportOperationFinished(started);
    expect(useNotificationStore().sessions).toHaveLength(0);
    myActiveProfileId.value = "profile-a";
    actions.reportOperationRuns([started]);
    expect(useNotificationStore().sessions.flatMap((s: AnyApi) => s.events)).toHaveLength(1);
  });

  it("does not re-show a snapshot result after reload even when the notification was removed", () => {
    const first = makeActions();
    first.actions.reportOperationFinished(started);
    useNotificationStore().clearAll();
    setActivePinia(createPinia());
    const reloaded = makeActions();
    reloaded.actions.reportOperationRuns([started]);
    expect(useNotificationStore().sessions).toHaveLength(0);
  });

  it("keeps the stored list bounded", () => {
    const { actions } = makeActions();
    for (let i = 0; i < 230; i += 1) {
      actions.reportOperationFinished({ ...started, operationId: `op-${i}` });
    }
    const stored = JSON.parse(window.localStorage.getItem("strideterm-operations-notified-ids") || "[]");
    expect(stored).toHaveLength(200);
    expect(stored.at(-1)).toBe("op-229");
  });
});

describe("New worktree agent outcome", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });
  const base = {
    kind: "worktree.agent-start",
    profileId: "profile-a",
    workspaceId: "ws-task",
    finishedAt: "2026-10-17T10:00:00.000Z",
  };

  it("says the worktree is ready when its agent did not start, and nothing when it did", () => {
    const { actions } = makeActions();
    const notifications = useNotificationStore();
    actions.reportOperationFinished({ ...base, operationId: "op-ok", result: { launched: true } });
    expect(notifications.sessions).toHaveLength(0);
    actions.reportOperationFinished({
      ...base,
      operationId: "op-bad",
      error: { code: "internal_error", message: "CLI is signed out" },
    });
    expect(notifications.latestToast).toMatchObject({
      kind: "error",
      title: "Worktree ready, agent not started",
      body: expect.stringContaining("CLI is signed out"),
    });
  });
});

describe("agent handoff outcome", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });

  const finished = (result: Record<string, unknown>): OperationFinished => ({
    operationId: "handoff-1",
    kind: "agent.handoff",
    profileId: "profile-a",
    workspaceId: "ws-task",
    finishedAt: "2026-11-20T10:00:00.000Z",
    result,
  });
  const outcome = {
    sourceSessionId: "ws-task:source",
    sourceProvider: "claude",
    directory: ".strideterm/handoffs/20261120-100000-abcdef",
    summary: false,
  };

  it("leads to the target tab and says the message waits for Enter and why there is no summary", () => {
    makeActions().actions.reportOperationFinished(
      finished({
        ...outcome,
        noSummary: "not-written",
        target: "open-tab",
        targetSessionId: "ws-task:target",
        targetProvider: "codex",
      }),
    );
    const [session] = useNotificationStore().sessions;
    expect(session).toMatchObject({ workspaceId: "ws-task", viewId: "ws-task:target", state: "finished" });
    expect(session!.events[0]!.title).toBe("Handoff message is waiting in the Codex CLI tab");
    expect(session!.events[0]!.body).toContain("Press Enter there to send it.");
    expect(session!.events[0]!.body).toContain(".strideterm/handoffs/20261120-100000-abcdef");
    expect(session!.events[0]!.body).toContain("The agent did not write the summary.");
  });

  it("leads to the source tab when only files were written", () => {
    makeActions().actions.reportOperationFinished(finished({ ...outcome, summary: true, target: "files" }));
    const [session] = useNotificationStore().sessions;
    expect(session!.viewId).toBe("ws-task:source");
    expect(session!.events[0]!.title).toBe("Handoff files saved");
  });
});
