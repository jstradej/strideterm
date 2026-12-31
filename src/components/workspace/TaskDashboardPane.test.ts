import { describe, expect, test, beforeEach, vi } from "vitest";
import { shallowMount, mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createPinia, setActivePinia } from "pinia";
import TaskDashboardPane from "./TaskDashboardPane.vue";
import { apiKey } from "../../types/keys.js";
import TaskDashboardStatusTab from "./TaskDashboardStatusTab.vue";
import AgentProviderConfig from "../dialogs/AgentProviderConfig.vue";
import TaskDashboardCompanionStatusTab from "./TaskDashboardCompanionStatusTab.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

/**
 * Component-level coverage for TaskDashboardPane.
 *
 * These replace the e2e checks in test/e2e/advanced.spec.ts that were
 * skipped (TODO(task-dashboard-e2e)) because the chromium runner couldn't
 * reliably bring up the full split layout — Worker/Judge xterms are empty
 * by definition (no agent runs in tests) and that interacted badly with
 * Vite's lazy-chunk loading. At component level the dashboard is just Vue
 * over Pinia state, so we can drive it deterministically with a stub task
 * workspace and assert the same things in milliseconds without touching a
 * browser.
 */

interface TaskOverride {
  state?: string;
  description?: string;
  startedAt?: number | null;
  finishedAt?: number | null;
  pausedAt?: number | null;
  totalPausedMs?: number;
  currentRound?: number;
  maxRounds?: number;
  parentWorkspaceId?: string;
  worktreeBase?: string;
  worktreeBranch?: string;
  jiraIssueRefs?: Array<{ provider: "jira"; connectionId: string; issueId: string; issueKey: string }>;
  jiraIssueSnapshots?: Array<{
    ref: { connectionId: string; issueId: string; issueKey: string };
    fields: { summary: string; status: string; issueType: string; projectKey: string; updated: string };
  }>;
  jiraCommentDrafts?: Array<{ id: string; ref: { issueKey: string }; body: string }>;
}

function buildTaskWorkspace(taskOverrides: TaskOverride = {}) {
  return {
    id: "ws-task",
    name: "Auth Refactor Task",
    icon: "🤖",
    color: "#7C4DFF",
    kind: "task",
    profileId: "default",
    cwd: "/home/user/projects/myapp",
    activePanelId: "panel-dashboard",
    activeViewId: "task-dashboard:panel-dashboard",
    panels: [
      { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__", shell: false, startup: "none" },
      { id: "panel-worker", title: "Worker", command: "claude", shell: true, startup: "default" },
      { id: "panel-judge", title: "Judge", command: "claude", shell: true, startup: "default" },
    ],
    task: {
      taskId: "task-001",
      description: "Refactor the authentication module to use JWT tokens.",
      state: "idle",
      currentRound: 0,
      maxRounds: 8,
      startedAt: null,
      finishedAt: null,
      pausedAt: null,
      totalPausedMs: 0,
      workerProviderConfig: { providerId: "claude", model: "sonnet" },
      judgeProviderConfig: { providerId: "claude", model: "opus" },
      ...taskOverrides,
    },
  };
}

function mountDashboard(
  taskOverrides: TaskOverride = {},
  options: { full?: boolean; apiOverrides?: Record<string, unknown> } = {},
) {
  const ws = buildTaskWorkspace(taskOverrides);
  const appStore = useAppStore();
  appStore.payload = {
    appState: {
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      activeProjectId: ws.id,
      activeProfileId: "default",
      profiles: [{ id: "default", name: "Default", color: "#ffa424", workspaceIds: [ws.id] }],
    },
    workspace: { workspace: ws, project: ws, sessions: [] },
  } as unknown as StatePayload;

  // useTaskFiles reads the injected `api` to load/save TASK.md / JUDGE_PROMPT.md.
  // The composable creates refs eagerly but only touches `api` when the user
  // actually triggers a file action — so a noop stub keeps the component mount
  // hermetic without having to mock every transport method.
  const apiStub = {
    fileRead: () => Promise.resolve({ content: "" }),
    fileWrite: () => Promise.resolve({ ok: true }),
    ...options.apiOverrides,
  };

  // `full: true` performs a real `mount` instead of `shallowMount` — needed
  // for tests that exercise the StatusTab's `defineExpose`d template ref
  // (shallowMount stubs the child, so its exposed state never resolves).
  const mountOptions = {
    props: { workspaceId: ws.id },
    global: {
      provide: { [apiKey]: apiStub },
    },
  };
  return options.full ? mount(TaskDashboardPane, mountOptions) : shallowMount(TaskDashboardPane, mountOptions);
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("TaskDashboardPane — header", () => {
  test("renders the task description as the heading", () => {
    const wrapper = mountDashboard({ description: "Refactor the authentication module to use JWT tokens." });
    const heading = wrapper.find(".td__title h2");
    expect(heading.exists()).toBe(true);
    expect(heading.text()).toContain("Refactor the authentication module");
  });

  test("falls back to a generic heading when description is empty", () => {
    const wrapper = mountDashboard({ description: "" });
    const heading = wrapper.find(".td__title h2");
    expect(heading.text()).toBe("Task workspace");
  });

  test("shows the state badge with the right modifier class for idle state", () => {
    const wrapper = mountDashboard({ state: "idle" });
    const badge = wrapper.find(".td__badge");
    expect(badge.exists()).toBe(true);
    expect(badge.classes()).toContain("td__badge--idle");
    expect(badge.text()).toBe("Idle");
  });
});

describe("TaskDashboardPane — Jira task context and comment drafts", () => {
  const refs = [{ provider: "jira" as const, connectionId: "jira-1", issueId: "123", issueKey: "ENG-1" }];
  const snapshot = (ref: (typeof refs)[number], summary: string) => ({
    ref,
    fields: { summary, status: "Open", issueType: "Bug", projectKey: "ENG", updated: "today" },
  });
  test("shows the saved issue snapshot immediately and saves a local draft without Jira write calls", async () => {
    const saveJiraCommentDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
    const getJiraTaskContext = vi.fn().mockResolvedValue({
      jiraIssueSnapshots: [
        {
          ref: refs[0],
          fields: { summary: "Fix input", status: "Open", issueType: "Bug", projectKey: "ENG", updated: "today" },
        },
      ],
    });
    const listJiraCommentDrafts = vi.fn().mockResolvedValue([]);
    let resolveCurrentIssue!: (issue: unknown) => void;
    const currentIssueRequest = new Promise<unknown>((resolve) => {
      resolveCurrentIssue = resolve;
    });
    const getJiraIssue = vi.fn(() => currentIssueRequest);
    const wrapper = mountDashboard(
      {
        jiraIssueRefs: refs,
        jiraIssueSnapshots: [
          {
            ref: refs[0],
            fields: {
              summary: "Must not be rendered from payload",
              status: "Open",
              issueType: "Bug",
              projectKey: "ENG",
              updated: "today",
            },
          },
        ],
      },
      {
        apiOverrides: {
          getJiraTaskContext,
          getJiraIssue,
          listJiraConnections: vi.fn().mockResolvedValue([
            {
              id: "jira-1",
              profileId: "default",
              enabled: true,
              label: "Primary",
              webUrl: "https://jira.example/jira",
              issueKeyPrefixes: [],
            },
          ]),
          listJiraCommentDrafts,
          saveJiraCommentDraft,
          previewJiraWrite: vi.fn(),
          executeJiraWrite: vi.fn(),
        },
      },
    );
    expect(wrapper.text()).toContain("Must not be rendered from payload");
    expect(wrapper.text()).toContain("ENG-1");
    await flushPromises();
    expect(getJiraTaskContext).toHaveBeenCalledWith("ws-task");
    expect(wrapper.text()).toContain("ENG-1");
    expect(wrapper.find(".td__jira-snapshot a").attributes("href")).toBe("https://jira.example/jira/browse/ENG-1");
    expect(wrapper.text()).toContain("Fix input");
    expect(getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "123", forceRefresh: true });
    expect(wrapper.text()).not.toContain("Current in Jira:");
    resolveCurrentIssue({
      ref: refs[0],
      summary: "Current summary",
      status: "In Progress",
      issueType: "Bug",
      projectKey: "ENG",
      updated: "later",
      assignee: "Alex",
    });
    await flushPromises();
    expect(wrapper.text().replace(/\s+/g, " ")).toContain(
      "Current in Jira: Current summary · In Progress · Bug · ENG · later · Assignee: Alex",
    );
    expect(wrapper.text()).toContain("Prepared: Open · Bug · ENG · today");
    await wrapper
      .findAll(".td__jira-context button")
      .find((button) => button.text().includes("Prepare result"))!
      .trigger("click");
    await wrapper.find(".td__jira-draft-form textarea").setValue("Done; tests pass");
    await wrapper.find(".td__jira-draft-form").trigger("submit");
    await flushPromises();
    expect(saveJiraCommentDraft).toHaveBeenCalledWith({
      sourceWorkspaceId: "ws-task",
      ref: refs[0],
      body: "Done; tests pass",
    });
    expect(wrapper.find(".td__jira-draft-form").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("executeJiraWrite");
  });

  test("ignores a slow Jira refresh after the selected task changes", async () => {
    const secondRef = { provider: "jira" as const, connectionId: "jira-1", issueId: "456", issueKey: "ENG-2" };
    let resolveOldIssue!: (issue: unknown) => void;
    const oldIssueRequest = new Promise<unknown>((resolve) => {
      resolveOldIssue = resolve;
    });
    const getJiraTaskContext = vi.fn(async (workspaceId: string) => ({
      jiraIssueRefs: workspaceId === "ws-task" ? refs : [secondRef],
      jiraIssueSnapshots: [snapshot(workspaceId === "ws-task" ? refs[0] : secondRef, "Prepared summary")],
    }));
    const getJiraIssue = vi.fn(({ issueId }: { issueId: string }) =>
      issueId === "123"
        ? oldIssueRequest
        : Promise.resolve({
            ref: secondRef,
            summary: "Fresh second task",
            status: "Open",
            issueType: "Bug",
            projectKey: "ENG",
            updated: "later",
          }),
    );
    const initialWorkspace = buildTaskWorkspace({
      jiraIssueRefs: refs,
      jiraIssueSnapshots: [snapshot(refs[0], "Prepared summary")],
    });
    const appStore = useAppStore();
    appStore.payload = {
      appState: {
        workspaces: [initialWorkspace],
        activeWorkspaceId: initialWorkspace.id,
        activeProjectId: initialWorkspace.id,
        activeProfileId: "default",
        profiles: [
          {
            id: "default",
            name: "Default",
            color: "#ffa424",
            workspaceIds: [initialWorkspace.id],
          },
        ],
      },
      workspace: { workspace: initialWorkspace, project: initialWorkspace, sessions: [] },
    } as unknown as StatePayload;
    const TaskDashboardHost = defineComponent({
      props: { workspaceId: { type: String, required: true } },
      setup(props) {
        return () => h(TaskDashboardPane, { workspaceId: props.workspaceId });
      },
    });
    const wrapper = mount(TaskDashboardHost, {
      props: { workspaceId: initialWorkspace.id },
      global: {
        provide: {
          [apiKey]: {
            fileRead: () => Promise.resolve({ content: "" }),
            fileWrite: () => Promise.resolve({ ok: true }),
            getJiraTaskContext,
            getJiraIssue,
            listJiraCommentDrafts: vi.fn().mockResolvedValue([]),
          },
        },
      },
    });
    await flushPromises();
    expect(getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "123", forceRefresh: true });

    const nextWorkspace = {
      ...buildTaskWorkspace(),
      id: "ws-other",
      task: {
        ...buildTaskWorkspace().task,
        jiraIssueRefs: [secondRef],
        jiraIssueSnapshots: [snapshot(secondRef, "Prepared second task")],
      },
    };
    appStore.payload = {
      appState: {
        workspaces: [nextWorkspace],
        activeWorkspaceId: nextWorkspace.id,
        activeProjectId: nextWorkspace.id,
        activeProfileId: "default",
        profiles: [{ id: "default", name: "Default", color: "#ffa424", workspaceIds: [nextWorkspace.id] }],
      },
      workspace: { workspace: nextWorkspace, project: nextWorkspace, sessions: [] },
    } as unknown as StatePayload;
    await wrapper.setProps({ workspaceId: nextWorkspace.id });
    await flushPromises();
    expect(wrapper.text()).toContain("Current in Jira: Fresh second task");

    resolveOldIssue({
      ref: refs[0],
      summary: "Stale first task response",
      status: "Open",
      issueType: "Bug",
      projectKey: "ENG",
      updated: "old",
    });
    await flushPromises();
    expect(wrapper.text()).not.toContain("Stale first task response");
    expect(wrapper.text()).toContain("Current in Jira: Fresh second task");
  });

  test("keeps the prepared Jira snapshot visible when current issue refresh fails", async () => {
    const getJiraTaskContext = vi.fn().mockResolvedValue({
      jiraIssueRefs: refs,
      jiraIssueSnapshots: [snapshot(refs[0], "Prepared fallback")],
    });
    const wrapper = mountDashboard(
      { jiraIssueRefs: refs, jiraIssueSnapshots: [snapshot(refs[0], "Prepared fallback")] },
      {
        apiOverrides: {
          getJiraTaskContext,
          getJiraIssue: vi.fn().mockRejectedValue(new Error("offline")),
          listJiraCommentDrafts: vi.fn().mockResolvedValue([]),
        },
      },
    );

    await flushPromises();
    expect(wrapper.text()).toContain("Prepared fallback");
    expect(wrapper.text()).toContain(
      "Current Jira details could not be refreshed. The prepared snapshot is still shown.",
    );
  });

  test("hides lazy Jira context loading when the read-only transport has no task context API", () => {
    const wrapper = mountDashboard({ jiraIssueRefs: refs }, { apiOverrides: {} });
    expect(wrapper.text()).toContain("Saved Jira context is available in the desktop app.");
    expect(wrapper.text()).not.toContain("Load saved Jira context");
    expect(wrapper.find(".td__jira-draft-form").exists()).toBe(false);
  });

  test("renders no Jira block for a task without issue refs and none outside the Status tab", async () => {
    const without = mountDashboard({}, { apiOverrides: { getJiraTaskContext: vi.fn().mockResolvedValue({}) } });
    await flushPromises();
    expect(without.find(".td__jira-context").exists()).toBe(false);

    const getJiraTaskContext = vi.fn().mockResolvedValue({ jiraIssueRefs: refs, jiraIssueSnapshots: [] });
    const wrapper = mountDashboard(
      { jiraIssueRefs: refs },
      { apiOverrides: { getJiraTaskContext, listJiraCommentDrafts: vi.fn().mockResolvedValue([]) } },
    );
    await flushPromises();
    expect(wrapper.find(".td__jira-context").exists()).toBe(true);
    await wrapper
      .findAll(".td__tab")
      .find((tab) => tab.text() === "Log")!
      .trigger("click");
    expect(wrapper.find(".td__jira-context").exists()).toBe(false);
  });

  test("shows the snapshot date in local time instead of raw ISO and keeps a status slot", async () => {
    const iso = "2026-10-31T09:30:00.000Z";
    const wrapper = mountDashboard(
      {
        jiraIssueRefs: refs,
        jiraIssueSnapshots: [
          { ref: refs[0], fields: { summary: "S", status: "Open", issueType: "Bug", projectKey: "ENG", updated: iso } },
        ],
      },
      { apiOverrides: { getJiraTaskContext: vi.fn().mockResolvedValue({}), listJiraCommentDrafts: vi.fn() } },
    );
    expect(wrapper.find(".td__jira-status").exists()).toBe(true);
    expect(wrapper.text()).not.toContain(iso);
    expect(wrapper.text()).toContain("Prepared: Open · Bug · ENG · ");
  });

  test("a failed draft-list reload after a successful save is not reported as a failed save", async () => {
    const saveJiraCommentDraft = vi.fn().mockResolvedValue({ id: "d1" });
    const listJiraCommentDrafts = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("Error invoking remote method 'jira:drafts': Error: db busy"))
      .mockResolvedValueOnce([{ id: "d1", ref: { issueKey: "ENG-1" }, body: "Done" }]);
    const wrapper = mountDashboard(
      { jiraIssueRefs: refs },
      {
        apiOverrides: {
          getJiraTaskContext: vi.fn().mockResolvedValue({ jiraIssueRefs: refs, jiraIssueSnapshots: [] }),
          listJiraCommentDrafts,
          saveJiraCommentDraft,
        },
      },
    );
    await flushPromises();
    await wrapper
      .findAll(".td__jira-context button")
      .find((button) => button.text().includes("Prepare result"))!
      .trigger("click");
    await wrapper.find(".td__jira-draft-form textarea").setValue("Done");
    await wrapper.find(".td__jira-draft-form").trigger("submit");
    await flushPromises();
    expect(saveJiraCommentDraft).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("Draft saved, but the draft list could not be refreshed.");
    expect(wrapper.text()).not.toContain("Could not save");
    expect(wrapper.find(".td__jira-draft-form").exists()).toBe(false);
    await wrapper
      .findAll(".td__jira-status button")
      .find((button) => button.text() === "Reload")!
      .trigger("click");
    await flushPromises();
    expect(saveJiraCommentDraft).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("Comment draft · ENG-1");
  });

  test("a failed save shows a cleaned message and keeps the form for a retry", async () => {
    const saveJiraCommentDraft = vi
      .fn()
      .mockRejectedValue(new Error("Error invoking remote method 'jira:draft:save': Error: disk full"));
    const wrapper = mountDashboard(
      { jiraIssueRefs: refs },
      {
        apiOverrides: {
          getJiraTaskContext: vi.fn().mockResolvedValue({ jiraIssueRefs: refs, jiraIssueSnapshots: [] }),
          listJiraCommentDrafts: vi.fn().mockResolvedValue([]),
          saveJiraCommentDraft,
        },
      },
    );
    await flushPromises();
    await wrapper
      .findAll(".td__jira-context button")
      .find((button) => button.text().includes("Prepare result"))!
      .trigger("click");
    await wrapper.find(".td__jira-draft-form textarea").setValue("Done");
    await wrapper.find(".td__jira-draft-form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".td__jira-error").text()).toContain("Could not save the Jira comment draft. disk full");
    expect(wrapper.text()).not.toContain("Error invoking");
    expect(wrapper.find(".td__jira-draft-form").exists()).toBe(true);
  });

  test("asks before deleting a draft and keeps it when the user declines", async () => {
    const deleteJiraCommentDraft = vi.fn().mockResolvedValue(undefined);
    const listJiraCommentDrafts = vi.fn().mockResolvedValue([{ id: "d1", ref: { issueKey: "ENG-1" }, body: "Keep" }]);
    const wrapper = mountDashboard(
      { jiraIssueRefs: refs },
      {
        apiOverrides: {
          getJiraTaskContext: vi.fn().mockResolvedValue({ jiraIssueRefs: refs, jiraIssueSnapshots: [] }),
          listJiraCommentDrafts,
          deleteJiraCommentDraft,
        },
      },
    );
    await flushPromises();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const deleteButton = () =>
      wrapper.findAll(".td__jira-draft button").find((button) => button.text() === "Delete draft")!;
    await deleteButton().trigger("click");
    await flushPromises();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(deleteJiraCommentDraft).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await deleteButton().trigger("click");
    await flushPromises();
    expect(deleteJiraCommentDraft).toHaveBeenCalledWith({ sourceWorkspaceId: "ws-task", draftId: "d1" });
    confirm.mockRestore();
  });
});

describe("TaskDashboardPane — control buttons by state", () => {
  test("Start button is visible when the task is idle", () => {
    const wrapper = mountDashboard({ state: "idle" });
    const start = wrapper.findAll("button").find((b) => b.text() === "Start");
    expect(start, "expected a Start button while task is idle").toBeTruthy();
  });

  test("Continue and Reset show when the task is paused (and Start does not)", () => {
    const wrapper = mountDashboard({ state: "paused" });
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain("Continue");
    expect(labels).toContain("Reset");
    expect(labels).not.toContain("Start");
  });

  test("Pause shows while the task is running", () => {
    const wrapper = mountDashboard({ state: "running" });
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain("Pause");
    expect(labels).not.toContain("Start");
  });

  test("Send back, Continue and Reset all appear after completion (verdict override flow)", () => {
    const wrapper = mountDashboard({ state: "completed" });
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain("Send back");
    expect(labels).toContain("Continue");
    expect(labels).toContain("Reset");
  });

  // Judge round-5 finding (item 70): commit e27b5e2 gave the Reset button
  // attached-mode wording ("re-captures context from the Primary
  // conversation") with no isAttached guard, so a standard task — which has
  // no Primary conversation or capture step — showed a tooltip describing
  // behavior that cannot happen.
  test("Reset button tooltip describes the standard-mode flow, never a Primary re-capture", () => {
    const wrapper = mountDashboard({ state: "completed" });
    const reset = wrapper.findAll("button").find((b) => b.text() === "Reset")!;
    expect(reset.attributes("title")).toBe(
      "Clear all rounds and return to idle — edit the brief in the Task tab, then press Start",
    );
    expect(reset.attributes("title")).not.toContain("Primary");
  });
});

describe("TaskDashboardPane — tab bar", () => {
  test("Status tab is active by default", () => {
    const wrapper = mountDashboard();
    const activeTab = wrapper.find(".td__tab--active");
    expect(activeTab.exists()).toBe(true);
    expect(activeTab.text()).toBe("Status");
  });

  test("renders the four top-level tabs in the documented order, with no Config tab", () => {
    const wrapper = mountDashboard();
    const labels = wrapper.findAll(".td__tab").map((t) => t.text());
    expect(labels).toEqual(["Status", "Assignment", "Log", "Help"]);
  });

  test("clicking the Assignment tab makes it the active one", async () => {
    const wrapper = mountDashboard();
    const tabs = wrapper.findAll(".td__tab");
    const assignment = tabs.find((t) => t.text() === "Assignment")!;
    await assignment.trigger("click");
    expect(wrapper.find(".td__tab--active").text()).toBe("Assignment");
  });
});

describe("TaskDashboardPane — task settings on the Status tab", () => {
  const updateTaskSettings = vi.fn();
  const settingsApi = () => ({ updateTaskSettings });

  function statusTab(wrapper: ReturnType<typeof mountDashboard>) {
    return wrapper.findComponent(TaskDashboardStatusTab) as unknown as {
      props: (name: string) => unknown;
      vm: { $emit: (event: string, ...args: unknown[]) => void };
    };
  }

  beforeEach(() => {
    updateTaskSettings.mockReset();
    updateTaskSettings.mockResolvedValue({ ok: true });
  });

  test("an idle standard task on the desktop offers editable agents and max rounds", () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    expect(statusTab(wrapper).props("settingsEditable")).toBe(true);
    expect(wrapper.findAll(".agent-config-section")).toHaveLength(2);
    expect(wrapper.find(".td__settings-rounds input").exists()).toBe(true);
  });

  test("changing the worker's model saves just that role", async () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    const worker = wrapper.findAllComponents(AgentProviderConfig)[0];
    worker.vm.$emit("update:provider", { providerId: "claude", model: "opus", effort: "", skipPermissions: false });
    worker.vm.$emit("commit");
    await flushPromises();
    expect(updateTaskSettings).toHaveBeenCalledTimes(1);
    expect(updateTaskSettings).toHaveBeenCalledWith({
      workspaceId: "ws-task",
      workerProvider: { providerId: "claude", model: "opus", effort: "", skipPermissions: false },
    });
  });

  test("an invalid model id is not saved", async () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    const worker = wrapper.findAllComponents(AgentProviderConfig)[0];
    worker.vm.$emit("update:provider", { providerId: "claude", model: "opus[1m]", effort: "", skipPermissions: false });
    worker.vm.$emit("commit");
    await flushPromises();
    expect(updateTaskSettings).not.toHaveBeenCalled();
  });

  test("max rounds saves on change and refuses a value outside 1 to 100", async () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    const input = wrapper.find(".td__settings-rounds input");
    await input.setValue("150");
    await input.trigger("change");
    await flushPromises();
    expect(updateTaskSettings).not.toHaveBeenCalled();
    expect(wrapper.find(".td__settings-error").exists()).toBe(true);
    await input.setValue("12");
    await input.trigger("change");
    await flushPromises();
    expect(updateTaskSettings).toHaveBeenCalledWith({ workspaceId: "ws-task", maxRounds: 12 });
  });

  test("saves run one after another in the order they were made", async () => {
    const order: string[] = [];
    let release!: () => void;
    updateTaskSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => {
            order.push("first done");
            resolve({ ok: true });
          };
        }),
    );
    updateTaskSettings.mockImplementationOnce(async () => {
      order.push("second started");
      return { ok: true };
    });
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    const pane = statusTab(wrapper);
    pane.vm.$emit("update-settings", { maxRounds: 3 });
    pane.vm.$emit("update-settings", { maxRounds: 4 });
    await flushPromises();
    expect(updateTaskSettings).toHaveBeenCalledTimes(1);
    release();
    await flushPromises();
    expect(order).toEqual(["first done", "second started"]);
  });

  test("a failed save is shown to the user and the editor falls back to what is stored", async () => {
    updateTaskSettings.mockRejectedValue(new Error("Claude Code is not available on this machine."));
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    const toastSpy = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
    const worker = wrapper.findAllComponents(AgentProviderConfig)[0];
    worker.vm.$emit("update:provider", { providerId: "claude", model: "opus", effort: "", skipPermissions: false });
    worker.vm.$emit("commit");
    await flushPromises();
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy.mock.calls[0][0].body).toContain("not available");
    expect((worker.props() as { provider: { model: string } }).provider.model).toBe("sonnet");
  });

  test.each([["paused"], ["running"], ["completed"]])("a %s task shows the settings as read-only text", (state) => {
    const wrapper = mountDashboard({ state, currentRound: 1 }, { full: true, apiOverrides: settingsApi() });
    expect(statusTab(wrapper).props("settingsEditable")).toBe(false);
    expect(wrapper.findAll(".agent-config-section")).toHaveLength(0);
    const summary = wrapper.find(".td__summary").text();
    expect(summary).toContain("Claude Code (sonnet)");
    expect(summary).toContain("Claude Code (opus)");
    expect(summary).toContain("/home/user/projects/myapp");
  });

  test("a paired phone edits an idle task without sending permission flags", async () => {
    const wrapper = mountDashboard(
      { state: "idle" },
      { full: true, apiOverrides: { ...settingsApi(), isRemote: true } },
    );
    const app = useAppStore();
    app.isRemoteTransport = true;
    vi.spyOn(app, "isMobileSession").mockReturnValue(true);
    app.payload = { ...app.payload, meta: { capabilities: { mobileTaskSettings: true } } } as StatePayload;
    await flushPromises();
    expect(statusTab(wrapper).props("settingsEditable")).toBe(true);
    const worker = wrapper.findAllComponents(AgentProviderConfig)[0];
    expect(worker.find("input[type=checkbox]").exists()).toBe(false);
    worker.vm.$emit("update:provider", { providerId: "claude", model: "opus", effort: "", skipPermissions: true });
    worker.vm.$emit("commit");
    await flushPromises();
    expect(updateTaskSettings).toHaveBeenCalledWith({
      workspaceId: "ws-task",
      workerProvider: { providerId: "claude", model: "opus", effort: "" },
    });
    wrapper.unmount();
  });

  test("a remote browser has no editor even for an idle task", () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true, apiOverrides: settingsApi() });
    useAppStore().isRemoteTransport = true;
    return wrapper.vm.$nextTick().then(() => {
      expect(statusTab(wrapper).props("settingsEditable")).toBe(false);
    });
  });

  test("a transport without the method has no editor", () => {
    const wrapper = mountDashboard({ state: "idle" }, { full: true });
    expect(statusTab(wrapper).props("settingsEditable")).toBe(false);
    expect(wrapper.findAll(".agent-config-section")).toHaveLength(0);
    expect(wrapper.find(".td__hero-meta").text()).toContain("Claude Code (sonnet)");
  });

  test("a task run by an automation is read-only and says where to change it", () => {
    const wrapper = mountDashboard(
      { state: "idle", parentWorkspaceId: "ws-auto" },
      { full: true, apiOverrides: settingsApi() },
    );
    expect(statusTab(wrapper).props("settingsEditable")).toBe(true);
    const appStore = useAppStore();
    const current = appStore.payload as unknown as { appState: { workspaces: unknown[] } };
    appStore.payload = {
      ...current,
      appState: {
        ...current.appState,
        workspaces: [...current.appState.workspaces, { id: "ws-auto", kind: "automation", profileId: "default" }],
      },
    } as unknown as StatePayload;
    return wrapper.vm.$nextTick().then(() => {
      expect(statusTab(wrapper).props("settingsEditable")).toBe(false);
      expect(statusTab(wrapper).props("settingsLockedHint")).toContain("automation");
    });
  });

  test("shows the worktree branch and its base where the Config tab used to", () => {
    const wrapper = mountDashboard(
      { state: "idle", worktreeBase: "main", worktreeBranch: "task/auth" } as TaskOverride,
      { full: true, apiOverrides: settingsApi() },
    );
    expect(wrapper.find(".td__settings-where").text()).toContain("task/auth");
    expect(wrapper.find(".td__settings-where").text()).toContain("main");
  });
});

// Regression coverage for code review finding 1.8: the header "Start" button
// read the StatusTab's exposed `briefDraft` as `statusTabRef?.briefDraft?.value`.
// `defineExpose({ briefDraft })` in TaskDashboardStatusTab.vue already crosses
// the expose boundary unwrapped (Vue's `proxyRefs` unwraps refs on the exposed
// proxy, same as it does for template refs), so the extra `.value` always
// resolved to `undefined` — silently discarding whatever the user typed into
// the hero textarea. shallowMount stubs the child and never exercises the real
// defineExpose boundary, so these use a full `mount`.
describe("TaskDashboardPane — header Start reads the hero brief draft (review 1.8)", () => {
  test("typing a brief into the hero textarea and clicking the header Start button passes the typed text through, not undefined", async () => {
    const updateTaskDescription = vi.fn().mockResolvedValue({ payload: null });
    const wrapper = mountDashboard(
      { state: "idle", description: "" },
      { full: true, apiOverrides: { updateTaskDescription } },
    );

    const textarea = wrapper.find("#td-hero-brief");
    expect(textarea.exists()).toBe(true);
    await textarea.setValue("Implement the new caching layer.");

    const start = wrapper.findAll("button").find((b) => b.text() === "Start")!;
    await start.trigger("click");
    await flushPromises();

    expect(updateTaskDescription).toHaveBeenCalledTimes(1);
    expect(updateTaskDescription).toHaveBeenCalledWith(
      expect.objectContaining({ description: "Implement the new caching layer." }),
    );
  });
});

// Regression coverage for code review finding 1.8, bug #2: onStartWithBrief's
// catch block used to `console.error` and `return` with no user-visible
// feedback. It now routes through the same `taskToast` -> pushEphemeralToast
// pattern the other error paths in this file already use (see onStart,
// onResend).
describe("TaskDashboardPane — onStartWithBrief surfaces failures as a toast (review 1.8)", () => {
  test("a rejected save-brief call surfaces an error toast instead of failing silently", async () => {
    const updateTaskDescription = vi.fn().mockRejectedValue(new Error("network unreachable"));
    const wrapper = mountDashboard(
      { state: "idle", description: "Old brief." },
      { full: true, apiOverrides: { updateTaskDescription } },
    );
    const notificationStore = useNotificationStore();
    const toastSpy = vi.spyOn(notificationStore, "pushEphemeralToast");

    const statusTab = wrapper.findComponent(TaskDashboardStatusTab);
    await statusTab.vm.$emit("start", "A brand new brief that differs from the persisted one.");
    await flushPromises();

    expect(updateTaskDescription).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const call = toastSpy.mock.calls[0][0];
    expect(call.kind).toBe("error");
    expect(call.body).toContain("network unreachable");
  });
});

// Category C (code-review batch, 2026-07): onStartNewRun, onStop, onReset and
// onRejectVerdict only did `console.error` on failure, with zero user-visible
// feedback — unlike their already-fixed siblings (onStart, onResend,
// onStartWithBrief) which route through `taskToast`. These four now do too.
describe("TaskDashboardPane — remaining handlers surface failures as a toast", () => {
  test("onStartNewRun: a rejected resetTask surfaces an error toast", async () => {
    const resetTask = vi.fn().mockRejectedValue(new Error("disk full"));
    const wrapper = mountDashboard({ state: "completed" }, { full: true, apiOverrides: { resetTask } });
    const notificationStore = useNotificationStore();
    const toastSpy = vi.spyOn(notificationStore, "pushEphemeralToast");

    const statusTab = wrapper.findComponent(TaskDashboardStatusTab);
    await statusTab.vm.$emit("start-new", "A brand new brief for the next run.");
    await flushPromises();

    expect(resetTask).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const call = toastSpy.mock.calls[0][0];
    expect(call.kind).toBe("error");
    expect(call.body).toContain("disk full");
  });

  test("onStop: a rejected stopTask surfaces an error toast", async () => {
    const stopTask = vi.fn().mockRejectedValue(new Error("runtime not responding"));
    const wrapper = mountDashboard({ state: "running" }, { apiOverrides: { stopTask } });
    const notificationStore = useNotificationStore();
    const toastSpy = vi.spyOn(notificationStore, "pushEphemeralToast");

    const pause = wrapper.findAll("button").find((b) => b.text() === "Pause")!;
    await pause.trigger("click");
    await flushPromises();

    expect(stopTask).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const call = toastSpy.mock.calls[0][0];
    expect(call.kind).toBe("error");
    expect(call.body).toContain("runtime not responding");
  });

  test("onReset: a rejected resetTask surfaces an error toast", async () => {
    const resetTask = vi.fn().mockRejectedValue(new Error("control file locked"));
    const wrapper = mountDashboard({ state: "paused" }, { apiOverrides: { resetTask } });
    const notificationStore = useNotificationStore();
    const toastSpy = vi.spyOn(notificationStore, "pushEphemeralToast");

    const reset = wrapper.findAll("button").find((b) => b.text() === "Reset")!;
    await reset.trigger("click");
    await flushPromises();

    expect(resetTask).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const call = toastSpy.mock.calls[0][0];
    expect(call.kind).toBe("error");
    expect(call.body).toContain("control file locked");
  });

  test("onRejectVerdict: a rejected rejectTaskVerdict surfaces an error toast", async () => {
    const rejectTaskVerdict = vi.fn().mockRejectedValue(new Error("verdict already finalized"));
    const wrapper = mountDashboard({ state: "completed" }, { apiOverrides: { rejectTaskVerdict } });
    const appStore = useAppStore();
    const notificationStore = useNotificationStore();
    const toastSpy = vi.spyOn(notificationStore, "pushEphemeralToast");

    const sendBack = wrapper.findAll("button").find((b) => b.text() === "Send back")!;
    await sendBack.trigger("click");

    // onRejectVerdict opens a TextAreaDialog and does the actual API call from
    // its onSubmit callback — invoke that callback directly, the same way the
    // dialog would after the user types feedback and submits.
    const onSubmit = appStore.overlayProps.onSubmit as (feedback: string) => Promise<void>;
    expect(typeof onSubmit).toBe("function");
    await onSubmit("Please redo the git polling section.");
    await flushPromises();

    expect(rejectTaskVerdict).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const call = toastSpy.mock.calls[0][0];
    expect(call.kind).toBe("error");
    expect(call.body).toContain("verdict already finalized");
  });
});

// Plan §14 acceptance criteria: "Dialog i Config explicitně říkají... Dashboard
// používá labely Primary a Reviewer/Planner/Consultant/Critic, nikoli
// Worker/Judge." A standard task must render identically to before — proven
// by every test above still passing unmodified; these prove the attached
// branch is genuinely different and never leaks into the standard one.
describe("TaskDashboardPane — attached mode (Companion loop) labels", () => {
  function mountAttached(
    taskOverrides: Record<string, unknown> = {},
    apiOverrides: Record<string, unknown> = {},
    sourceOverrides: Record<string, unknown> = {},
  ) {
    const ws = {
      id: "ws-companion",
      name: "Reviewer: My Project",
      icon: "🤖",
      color: "#7C4DFF",
      kind: "task",
      profileId: "default",
      cwd: "/home/user/projects/myapp",
      activePanelId: "panel-dashboard",
      panels: [
        { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__", shell: false, startup: "none" },
        { id: "panel-judge", title: "Reviewer (Codex)", command: "codex", shell: true, startup: "default" },
      ],
      task: {
        taskId: "task-companion-1",
        mode: "attached",
        workerWorkspaceId: "ws-source",
        workerPanelId: "panel-source",
        companionRole: "reviewer",
        description: "",
        state: "capturing-context",
        currentRound: 0,
        maxRounds: 5,
        startedAt: null,
        finishedAt: null,
        pausedAt: null,
        totalPausedMs: 0,
        judgeProviderConfig: { providerId: "codex", model: "gpt-5.6-sol" },
        ...taskOverrides,
      },
    };
    const appStore = useAppStore();
    appStore.payload = {
      appState: {
        workspaces: [
          ws,
          { id: "ws-source", name: "My Project", kind: "manual", profileId: "default", ...sourceOverrides },
        ],
        activeWorkspaceId: ws.id,
        activeProfileId: "default",
        profiles: [{ id: "default", name: "Default", color: "#ffa424", workspaceIds: [ws.id] }],
      },
      workspace: { workspace: ws, project: ws, sessions: [] },
    } as unknown as StatePayload;
    const apiStub = {
      fileRead: () => Promise.resolve({ content: "" }),
      fileWrite: () => Promise.resolve({ ok: true }),
      ...apiOverrides,
    };
    return mount(TaskDashboardPane, {
      props: { workspaceId: ws.id },
      global: { provide: { [apiKey]: apiStub } },
    });
  }

  test("renders the Companion status tab, never the standard Worker/Judge one", () => {
    const wrapper = mountAttached();
    expect(wrapper.findComponent(TaskDashboardCompanionStatusTab).exists()).toBe(true);
    expect(wrapper.findComponent(TaskDashboardStatusTab).exists()).toBe(false);
  });

  test("state badge shows 'Capturing context…' instead of a generic label", () => {
    const wrapper = mountAttached();
    expect(wrapper.find(".td__badge").text()).toBe("Capturing context…");
  });

  test("header shows an Open Primary control, and resend buttons say Primary/Reviewer, never Worker/Judge", () => {
    const wrapper = mountAttached({ state: "running" });
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain("Open Primary");
    expect(labels.some((l) => l.includes("↻ Primary"))).toBe(true);
    expect(labels.some((l) => l.includes("↻ Reviewer"))).toBe(true);
    expect(labels.some((l) => l.includes("Worker"))).toBe(false);
    expect(labels.some((l) => l === "↻ Judge")).toBe(false);
  });

  test("a refused answer says why: an earlier answer still on its way, or the task no longer waiting", async () => {
    const answerCompanionTask = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "answer-in-flight" })
      .mockResolvedValueOnce({ ok: false });
    const wrapper = mountAttached({ state: "awaiting-user" }, { answerCompanionTask });
    const toastSpy = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
    const statusTab = wrapper.findComponent(TaskDashboardCompanionStatusTab);

    await statusTab.vm.$emit("answer", { questionIds: ["q1"], answer: "Use the v2 API." });
    await flushPromises();
    await statusTab.vm.$emit("answer", { questionIds: ["q1"], answer: "Use the v2 API." });
    await flushPromises();

    expect(toastSpy).toHaveBeenCalledTimes(2);
    expect(toastSpy.mock.calls[0][0].body).toContain("previous answer is still on its way");
    expect(toastSpy.mock.calls[0][0].body).not.toContain("no longer be awaiting");
    expect(toastSpy.mock.calls[1][0].body).toContain("no longer be awaiting your input");
  });

  test("brief-ready shows a role-specific 'Start Reviewer loop' button instead of the generic Start", () => {
    const wrapper = mountAttached({ state: "brief-ready" });
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain("Start Reviewer loop");
    expect(labels).not.toContain("Start");
  });

  test("Status tab shows Primary/Judge role/Evaluator instead of Worker/Judge agent fields", async () => {
    const wrapper = mountAttached({ state: "running" });
    expect(wrapper.findAll(".td__tab").some((t) => t.text() === "Config")).toBe(false);
    const text = wrapper.find(".tdc__facts").text();
    expect(text).toContain("Primary");
    expect(text).toContain("Judge role");
    expect(text).toContain("Evaluator");
    expect(text).toContain("Primary permissions");
    expect(text).not.toContain("Worker agent");
    // Reports the permission mode the loop actually runs under, read off the
    // persisted judge config rather than restating a fixed contract.
    expect(text).toContain("Judge permissions");
    expect(text).toContain("Permission prompts on");
  });

  test("Status tab reports a bypassed judge as running unattended", async () => {
    const wrapper = mountAttached({
      state: "running",
      judgeProviderConfig: { providerId: "codex", model: "gpt-5.6-terra", skipPermissions: true },
    });
    expect(wrapper.find(".tdc__facts").text()).toContain("Permission prompts bypassed");
  });

  // Judge round-4 finding (item 68): the attached Assignment tab never showed
  // the WORKER.md "Worker rules" artifact (plan §13 Frontend test 6: "Your
  // focus / Context / Worker rules / role customization").
  test("Assignment tab lists Your focus / Context / Worker rules / Handoff / Verification / role customization", async () => {
    const wrapper = mountAttached({ state: "running" });
    await flushPromises();
    const assignment = wrapper.findAll(".td__tab").find((t) => t.text() === "Assignment")!;
    await assignment.trigger("click");
    await flushPromises();
    const labels = wrapper.findAll(".td__file-tab").map((t) => t.text());
    expect(labels).toEqual([
      "Your focus",
      "Context",
      "Worker rules",
      "Handoff",
      "Verification",
      "Reviewer customization",
    ]);
  });

  test("Worker rules tab is hidden until WORKER.md exists on disk", async () => {
    const wrapper = mountAttached(
      { state: "running" },
      {
        fileRead: ({ relativePath }: { relativePath: string }) =>
          relativePath.endsWith("WORKER.md")
            ? Promise.reject(new Error("not found"))
            : Promise.resolve({ content: "" }),
      },
    );
    await flushPromises();
    const assignment = wrapper.findAll(".td__tab").find((t) => t.text() === "Assignment")!;
    await assignment.trigger("click");
    await flushPromises();
    const labels = wrapper.findAll(".td__file-tab").map((t) => t.text());
    expect(labels).not.toContain("Worker rules");
    expect(labels).toEqual(["Your focus", "Context", "Handoff", "Verification", "Reviewer customization"]);
  });

  // Judge round-4 finding (item 69, frontend half): the "Send back" control
  // on a completed/failed attached Dashboard still said "Worker"/"Judge said
  // complete" even though every neighbouring control is already role-aware.
  test.each(["completed", "failed"])(
    "Send back button and dialog use Primary/role labels for an attached %s task",
    async (state) => {
      const wrapper = mountAttached({ state });
      const sendBack = wrapper.findAll("button").find((b) => b.text() === "Send back")!;
      expect(sendBack.attributes("title")).toContain("Primary");
      expect(sendBack.attributes("title")).not.toContain("Worker");

      const appStore = useAppStore();
      await sendBack.trigger("click");

      expect(appStore.overlayProps.title).toBe("Send Primary back with feedback");
      expect(appStore.overlayProps.label as string).toContain("runs one more round");
      expect(appStore.overlayProps.label as string).not.toContain("Worker");
      if (state === "completed") {
        expect(appStore.overlayProps.label as string).toContain("Reviewer said complete");
      }
    },
  );

  // Judge round-5 finding (item 70): the Reset button tooltip must branch on
  // isAttached like every sibling control — this is the attached-mode half of
  // that guard (the standard-mode half is covered in the sibling describe
  // block above).
  test("Reset button tooltip describes the Primary re-capture, never the standard-mode Task-tab flow", () => {
    const wrapper = mountAttached({ state: "completed" });
    const reset = wrapper.findAll("button").find((b) => b.text() === "Reset")!;
    expect(reset.attributes("title")).toContain("Primary conversation");
    expect(reset.attributes("title")).not.toContain("Task tab");
  });

  // Once the Primary is gone the runner refuses Start/Continue/Send back/Send
  // decision outright and Reset doesn't lift the flag — so the header must stop
  // offering controls whose only possible outcome is a silent no-op.
  describe("primaryMissing", () => {
    test.each(["idle", "brief-ready", "paused", "completed", "failed"])("hides every dead control in %s", (state) => {
      const wrapper = mountAttached({ state, primaryMissing: true });
      const labels = wrapper.findAll("button").map((b) => b.text());
      expect(labels).not.toContain("Start capture");
      expect(labels).not.toContain("Start Reviewer loop");
      expect(labels).not.toContain("Continue");
      expect(labels).not.toContain("Send back");
      expect(labels).not.toContain("Reset");
      expect(labels).not.toContain("Open Primary");
      expect(labels.some((l) => l.includes("↻ Primary"))).toBe(false);
      // The Reviewer resend is just as dead: re-running the evaluation only
      // produces a verdict whose every outcome has to reach the Primary.
      expect(labels.some((l) => l.includes("↻ Reviewer"))).toBe(false);
    });

    test("keeps offering them while the Primary is alive", () => {
      const wrapper = mountAttached({ state: "completed" });
      const labels = wrapper.findAll("button").map((b) => b.text());
      expect(labels).toContain("Continue");
      expect(labels).toContain("Send back");
      expect(labels).toContain("Reset");
    });

    test("the hero's Delete task deletes this task workspace, never the Primary's", async () => {
      const wrapper = mountAttached({ state: "paused", primaryMissing: true });
      const appStore = useAppStore();
      const deleteWorkspace = vi.spyOn(appStore, "deleteWorkspace").mockResolvedValue(undefined);
      const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete task")!;
      await deleteBtn.trigger("click");
      await flushPromises();
      expect(deleteWorkspace).toHaveBeenCalledWith("ws-companion");
    });
  });

  // Deleting only the tab that hosts the conversation leaves the source
  // workspace in place, so a workspace-level check alone kept offering a jump
  // to a Primary that no longer exists.
  test("Open Primary is hidden when the source workspace still exists but its Primary panel is gone", () => {
    const wrapper = mountAttached({ state: "running" }, {}, { panels: [{ id: "panel-other" }] });
    expect(wrapper.findAll("button").map((b) => b.text())).not.toContain("Open Primary");
  });

  test("Open Primary is offered when the source panel is still listed", () => {
    const wrapper = mountAttached({ state: "running" }, {}, { panels: [{ id: "panel-source" }] });
    expect(wrapper.findAll("button").map((b) => b.text())).toContain("Open Primary");
  });

  // `panels` is a required field on a workspace, so an empty list is a real
  // answer ("every panel is gone"), not the missing-field case the fallback
  // exists for.
  test("Open Primary is hidden when the source workspace lists no panels at all", () => {
    const wrapper = mountAttached({ state: "running" }, {}, { panels: [] });
    expect(wrapper.findAll("button").map((b) => b.text())).not.toContain("Open Primary");
  });
});
