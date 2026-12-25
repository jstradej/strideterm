/**
 * Shared set-up for the `JiraInboxPane*.test.ts` files: the hooks and the helpers that several of them use.
 */
import { afterEach, beforeEach, expect, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import CustomSelect from "../../src/components/common/CustomSelect.vue";
import { resetJiraMyIssuesForTests } from "../../src/composables/useJiraMyIssues.js";
import JiraInboxPane from "../../src/components/workspace/JiraInboxPane.vue";
import JiraStartDevelopmentDialog from "../../src/components/workspace/jira/JiraStartDevelopmentDialog.vue";
import { transport, mockStoreState } from "./JiraInboxPane-mocks.js";

/** Board choosing lives in the Board view only; the helper switches there first, like a user would. */
export async function showBoardView(wrapper: ReturnType<typeof mount>) {
  if (wrapper.find(".jira-board-controls").exists()) return;
  await wrapper
    .findAll(".jira-view-tab")
    .find((tab) => tab.text() === "Board")
    ?.trigger("click");
  await flushPromises();
}

export const COMMENT_BOX = 'textarea[placeholder="Write a comment… (Ctrl+Enter to send)"]';

/** Writes a comment in the composer and sends it with the form's own submit. */
export async function sendComment(wrapper: ReturnType<typeof mount>, text: string) {
  await wrapper.get(COMMENT_BOX).setValue(text);
  await wrapper.get(".jira-comment-composer").trigger("submit");
  await flushPromises();
}

/** Switches the Jira inbox to its Settings view, where the open panel belongs to the selected connection. */
export async function openSettingsView(wrapper: ReturnType<typeof mount>) {
  await wrapper
    .findAll(".jira-view-tab")
    .find((tab) => tab.text() === "Settings")!
    .trigger("click");
  await flushPromises();
}

/** Opens the selected connection's Edit form on its Connection tab: address and credentials. */
export async function openConnectionTab(wrapper: ReturnType<typeof mount>) {
  await wrapper
    .findAll(".jira-settings-manager__actions button")
    .find((button) => button.text() === "Edit")!
    .trigger("click");
  await flushPromises();
  await wrapper
    .findAll(".jira-connection-edit-card__tab")
    .find((tab) => tab.text() === "Connection")!
    .trigger("click");
  await flushPromises();
}

/** Picks an item of the Views menu by its label, the way a click on the open menu does. */
export async function chooseView(wrapper: ReturnType<typeof mount>, label: string | RegExp) {
  const item = wrapper
    .findAll(".jira-views-menu__panel [role=menuitem]")
    .find((candidate) => (typeof label === "string" ? candidate.text().includes(label) : label.test(candidate.text())));
  if (!item) throw new Error(`The Views menu has no item ${String(label)}.`);
  await item.trigger("click");
  await flushPromises();
}

/** Picks an item of the toolbar's ⋯ menu. */
export async function openToolbarMenuItem(wrapper: ReturnType<typeof mount>, label: string) {
  const item = wrapper
    .findAll(".jira-toolbar-more [role=menuitem]")
    .find((candidate) => candidate.text().includes(label));
  if (!item) throw new Error(`The toolbar menu has no item ${label}.`);
  await item.trigger("click");
  await flushPromises();
}

/** The pane now opens with a default search; queue its answer first so a test's own queued answers keep their order. */
export function answerFirstOpenSearch(result: unknown = []) {
  transport.searchJiraIssues.mockResolvedValueOnce(result);
}

/** The Start development dialog is teleported to the body; the pane's component tree still holds it. */
export function branchPanel(wrapper: ReturnType<typeof mount>) {
  return wrapper.findComponent(JiraStartDevelopmentDialog);
}

export async function chooseCustomSelect(
  wrapper: ReturnType<typeof mount>,
  selector: string,
  value: string | number,
  index = 0,
) {
  if (selector === ".jira-board-controls") await showBoardView(wrapper);
  if (selector === ".jira-board-controls" && index === 0) {
    const chooser = wrapper.find(".jira-board-controls > label");
    if (chooser.exists()) {
      await chooser.find(".custom-select__button").trigger("click");
      await flushPromises();
      if (typeof value === "number" && value > 0) {
        const api = mockStoreState.transportApi as {
          searchJiraBoards?: { mock?: { results?: Array<{ value: unknown }> } };
        } | null;
        const request =
          api?.searchJiraBoards?.mock?.results?.at(-1)?.value ?? transport.listJiraBoards.mock.results.at(-1)?.value;
        if (request && typeof (request as Promise<unknown>).then === "function") await request;
        await flushPromises();
      }
    }
  }
  if ((selector === ".jira-board-controls" && index > 0) || selector === ".jira-board-options") {
    const options = wrapper.find(".jira-board-options");
    if (options.exists() && !(options.element as HTMLDetailsElement).open) {
      await options.find("summary").trigger("click");
    }
  }
  const selectRoot =
    selector === ".jira-board-controls" && index > 0
      ? wrapper.find(".jira-board-options")
      : selector === ".jira-branch-start"
        ? branchPanel(wrapper)
        : wrapper.find(selector);
  const selectIndex = selector === ".jira-board-controls" && index > 0 ? index - 1 : index;
  const select = selectRoot.findAllComponents(CustomSelect)[selectIndex];
  if (!select) throw new Error(`Custom select ${selector} at index ${index} was not found.`);
  await select.vm.$emit("update:modelValue", value);
  await select.vm.$emit("change", value);
  await flushPromises();
}

/** Indicators appear only after `useDelayedFlag`'s delay, so a fast cache hit never flashes one. */
export async function pastDelayedIndicators() {
  await vi.advanceTimersByTimeAsync(250);
  await flushPromises();
}

/** What a button sends is held to the real zod schema of its IPC channel, not only to the test's own expectation. */
export function expectEveryCallToMatch(
  schema: { safeParse(value: unknown): { success: boolean; error?: unknown } },
  mock: { mock: { calls: unknown[][] } },
) {
  expect(mock.mock.calls.length).toBeGreaterThan(0);
  for (const [payload] of mock.mock.calls) {
    const result = schema.safeParse(payload);
    expect(result.success, JSON.stringify(result.error ?? payload)).toBe(true);
  }
}

/** The shape a failed Jira call has on desktop (preload `invokeJira`) and on the remote transport. */
export function desktopJiraFailure(message: string, code: string, retryAfterMs?: number) {
  return Object.assign(new Error(message), {
    code,
    jiraError: { code, ...(retryAfterMs ? { retryAfterMs } : {}) },
  });
}

export function customSelectProps(select: { props(): unknown }) {
  return select.props() as {
    options: Array<{ value: unknown; label: string }>;
    searchable: boolean;
    hasMore: boolean;
  };
}

/** Call first inside the suite of every test file of this suite. */
export function registerJiraInboxPaneHooks(): void {
  // Every test shares one transport mock: a pane left mounted keeps its timers (rate-limit retry, polling) and
  // can consume the next test's queued answers.
  enableAutoUnmount(afterEach);
  afterEach(() => {
    vi.useRealTimers();
    // The remote-transport tests create a real transport whose socket keeps reconnecting on timers; one
    // that fires after the jsdom environment is gone throws "window is not defined" as an unhandled error.
    (window as unknown as Record<string, { suspend?: () => void } | undefined>).__stridetermRemote?.suspend?.();
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    localStorage.clear();
    transport.confirmInApp.mockResolvedValue(true);
    mockStoreState.transportApi = new Proxy(transport, {
      get(target, property, receiver) {
        if (
          [
            "getJiraWorkspaceViews",
            "saveJiraWorkspaceView",
            "removeJiraWorkspaceView",
            "setJiraWorkspaceActiveView",
            "refreshJiraWorkspaceViews",
          ].includes(String(property))
        )
          return undefined;
        return Reflect.get(target, property, receiver);
      },
    });
    mockStoreState.isMobileSession = false;
    mockStoreState.jiraBoardChooserRequest = null;
    mockStoreState.jiraIssueOpenRequest = null;
    mockStoreState.jiraSearchRequest = null;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        activeWorkspaceId: "ws-1",
        workspaces: [{ id: "ws-1", name: "Payments", profileId: "default", workItems: [] }],
        settings: {
          integrations: {
            azureDevops: { connections: [{ id: "az-1", label: "Azure", profileId: "default" }] },
            github: { connections: [{ id: "gh-1", label: "GitHub", profileId: "default" }] },
          },
        },
      },
    });
    transport.listJiraConnections.mockResolvedValue([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://jira.example.com/jira",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "Build Bot" },
        ownIdentity: { kind: "data-center", name: "alice", displayName: "Alice" },
      },
    ]);
    transport.getJiraWorkspaceProjectScope.mockResolvedValue(null);
    transport.setJiraWorkspaceProjectScope.mockImplementation(
      async ({ projectKeys }: { projectKeys: string[] | null }) => projectKeys,
    );
    transport.getJiraRecentSearches.mockResolvedValue([]);
    transport.getJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
      activeViewId: "issues",
      syncByViewId: {},
    });
    transport.saveJiraWorkspaceView.mockReset();
    transport.setJiraWorkspaceActiveView.mockReset();
    transport.refreshJiraWorkspaceViews.mockReset();
    transport.getJiraMyIssues.mockReset();
    transport.getJiraMyIssues.mockResolvedValue({ connections: [] });
    resetJiraMyIssuesForTests();
    transport.getJiraRecentIssues.mockResolvedValue([]);
    transport.getJiraWriteHistory.mockResolvedValue([]);
    transport.deleteWorkspace.mockResolvedValue(undefined);
    transport.rememberJiraSearch.mockResolvedValue(undefined);
    transport.rememberJiraIssueViewed.mockResolvedValue(undefined);
    transport.searchJiraIssues.mockResolvedValue([
      { ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" }, summary: "Fix login" },
    ]);
    transport.buildJiraOwnIssuesQuery.mockResolvedValue({
      jql: 'assignee = "alice" ORDER BY updated DESC',
      identityLabel: "Alice",
    });
    transport.getJiraIssue.mockResolvedValue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Fix login",
      status: "In Progress",
      description: "Login fails on refresh",
      attachments: [],
    });
    transport.saveJiraIssueAttachment.mockResolvedValue({ saved: true, filePath: "C:/Downloads/log.txt" });
    transport.uploadJiraIssueAttachment.mockResolvedValue({
      ok: true,
      data: { status: "succeeded", journalId: "upload-1" },
    });
    transport.saveJiraConnection.mockResolvedValue({ ok: true });
    transport.testJiraConnection.mockResolvedValue({ ok: true, identity: { displayName: "Gateway User" } });
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "kanban" }]);
    transport.listJiraProjects.mockResolvedValue([
      { id: "1", key: "ENG", name: "Engineering" },
      { id: "2", key: "OPS", name: "Operations" },
    ]);
    transport.saveWorkspace.mockResolvedValue(undefined);
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "backlog",
      columns: [
        { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
        { name: "Doing", statuses: [{ id: "2", name: "In Progress" }] },
      ],
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "Fix login",
          status: "Open",
        },
      ],
    });
    transport.listJiraBoardQuickFilters.mockResolvedValue({ filters: [], hasMore: false });
    transport.searchJiraUsers.mockResolvedValue([]);
    transport.previewJiraWrite.mockResolvedValue({
      token: "confirm-1",
      intent: "Share reviewed findings",
      preview: "[Posted by a connected Jira account]\nReviewed this change.",
    });
    transport.executeJiraWrite.mockResolvedValue({ ok: true, data: { status: "succeeded", journalId: "write-1" } });
    transport.verifyJiraConnection.mockResolvedValue({
      ok: true,
      identity: { displayName: "Build Bot" },
      serverTitle: "Jira",
      health: { state: "verified", checkedAt: "now" },
    });
    transport.updateJiraConnectionMetadata.mockResolvedValue({ ok: true });
    transport.listJiraQueries.mockResolvedValue([
      {
        id: "query-1",
        connectionId: "jira-1",
        name: "My issues",
        jql: "assignee = currentUser()",
        notificationsEnabled: false,
      },
    ]);
    transport.listJiraFavoriteFilters.mockResolvedValue([{ id: "20", name: "Assigned to me" }]);
    transport.getJiraSavedFilter.mockResolvedValue({
      id: "20",
      name: "Assigned to me",
      jql: "assignee = currentUser() ORDER BY updated DESC",
    });
    transport.getJiraSavedFilter.mockResolvedValue({
      id: "99",
      name: "Private filter",
      jql: "project = APP AND assignee = currentUser()",
    });
    transport.saveJiraQuery.mockResolvedValue({ id: "query-2" });
    transport.listJiraComments.mockResolvedValue([
      { id: "comment-1", author: "Alice (Example s.r.o.)", created: "today", body: "Reviewed" },
    ]);
    transport.listJiraCommentDrafts.mockResolvedValue([]);
    transport.deleteJiraCommentDraft.mockResolvedValue({ deleted: true });
    transport.verifyJiraOwnIdentity.mockResolvedValue({ ok: true });
    transport.setJiraOwnIdentity.mockResolvedValue({ ok: true });
    transport.attachJiraIssueToWorkspace.mockResolvedValue({ ok: true });
    transport.detachJiraIssueFromWorkspace.mockResolvedValue({ ok: true });
    transport.listJiraTransitions.mockResolvedValue([
      {
        id: "31",
        name: "Start progress",
        to: "In Progress",
        requiredFields: [
          { id: "resolution", name: "Resolution note", type: "string", required: true, supported: true },
        ],
      },
    ]);
    transport.azureQuickFixListProjects.mockResolvedValue({ projects: [{ id: "project-1", name: "Engineering" }] });
    transport.azureQuickFixListRepositories.mockResolvedValue({
      repositories: [
        { id: "repo-1", name: "web", remoteUrl: "https://dev.azure.com/org/project/_git/web", defaultBranch: "main" },
      ],
    });
    transport.azureQuickFixListBranches.mockResolvedValue({ branches: ["main", "develop"] });
    transport.azureQuickFixCreate.mockResolvedValue({
      appState: { workspaces: [{ id: "ws-1" }, { id: "ws-new", name: "feature/ENG-1-fix-login" }] },
    });
    transport.githubQuickFixCreate.mockResolvedValue({
      appState: { workspaces: [{ id: "ws-1" }, { id: "ws-gh-new", name: "feature/ENG-1-fix-login" }] },
    });
    transport.startJiraDevelopment.mockResolvedValue({ started: true, operationId: "op-dev-1", replayed: false });
  });
}
export function headerButton(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper
    .get(".jira-detail-header__actions")
    .findAll("button")
    .find((button) => button.text() === text);
}
export async function openFirstIssue() {
  const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
  await flushPromises();
  await wrapper.find("form.jira-search").trigger("submit");
  await flushPromises();
  await wrapper.find(".jira-issue").trigger("click");
  await flushPromises();
  return wrapper;
}
export function branchSelects(wrapper: ReturnType<typeof mount>) {
  return branchPanel(wrapper).findAllComponents(CustomSelect) as unknown as Array<
    ReturnType<typeof mount> & { props(key: string): unknown }
  >;
}
