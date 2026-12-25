import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { beforeEach, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import GitLabIssuesPane from "./GitLabIssuesPane.vue";
import GitLabIssueAttachmentUpload from "./GitLabIssueAttachmentUpload.vue";
import CustomSelect from "../common/CustomSelect.vue";

const peer = vi.hoisted(() => ({ value: false }));
const mobile = vi.hoisted(() => ({ active: false, issueNotes: false, issueCreate: false, repository: false }));
type TestWorkspace = Pick<
  WorkspaceState,
  "id" | "name" | "kind" | "profileId" | "gitRoots" | "quickfix" | "review" | "gitlabIssueSource"
>;
const workspaceState = vi.hoisted((): { value: TestWorkspace[] } => ({ value: [] }));
const openGitLabIssueDevelopment = vi.hoisted(() => vi.fn());
const activateWorkspace = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  listGitLabIssueProjects: vi.fn(),
  listGitLabIssueAssignees: vi.fn(),
  searchGitLabIssues: vi.fn(),
  getGitLabIssueDetail: vi.fn(),
  createGitLabIssue: vi.fn(),
  updateGitLabIssue: vi.fn(),
  commentGitLabIssue: vi.fn(),
  setGitLabIssueStatus: vi.fn(),
  linkGitLabIssueToWorkspace: vi.fn(),
  unlinkGitLabIssueFromWorkspace: vi.fn(),
  gitlabQuickFixListRepos: vi.fn(),
  gitlabQuickFixCreate: vi.fn(),
}));
vi.mock("../../window-backend.js", () => ({ isPeerWindow: () => peer.value }));
vi.mock("../../stores/app.js", () => ({
  useAppStore: () => ({
    getApi: () => ({ ...api, isRemote: mobile.active }),
    isMobileSession: () => mobile.active,
    myActiveProfileId: "profile-1",
    payload: {
      meta: {
        capabilities: {
          mobileGitLabIssueNotes: mobile.issueNotes,
          mobileGitLabIssueCreate: mobile.issueCreate,
          mobileRepositoryActions: mobile.repository,
        },
      },
      appState: {
        get workspaces() {
          return workspaceState.value;
        },
      },
    },
    openGitLabIssueDevelopment,
    activateWorkspace,
  }),
}));

const connection = {
  id: "gl-1",
  label: "GitLab work",
  hostUrl: "https://gitlab.example/prefix",
  currentUserId: "12",
  enabled: true,
};
const project = {
  id: 42,
  name: "payments",
  fullName: "acme/payments",
  webUrl: "https://gitlab.example/prefix/acme/payments",
  defaultBranch: "main",
  canWrite: true,
};
const issue = {
  provider: "gitlab" as const,
  connectionId: "gl-1",
  projectId: 42,
  project: project.fullName,
  id: 9001,
  iid: 1,
  title: "Retry failed payments",
  description: "Use an idempotency key.",
  state: "opened" as const,
  webUrl: "https://gitlab.example/prefix/acme/payments/-/issues/1",
  createdAt: "2026-03-17T10:00:00Z",
  updatedAt: "2026-03-17T10:05:00Z",
  author: "Morgan Lee",
  assignees: [{ id: 7, username: "morgan", name: "Morgan Lee" }],
  labels: ["payments"],
  confidential: false,
  permissions: { edit: true, comment: true, internalNote: true, assign: true, label: true, close: true, reopen: true },
};
const detail = {
  issue,
  notes: [
    {
      id: 51,
      author: "Morgan Lee",
      body: "I can take this.",
      createdAt: "2026-03-17T10:06:00Z",
      system: false,
      internal: false,
    },
  ],
  notesPartial: false,
};

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll("button").find((button) => button.text().trim() === text)!;
}

beforeEach(() => {
  setActivePinia(createPinia());
  peer.value = false;
  mobile.active = false;
  mobile.issueNotes = false;
  mobile.issueCreate = false;
  mobile.repository = false;
  openGitLabIssueDevelopment.mockReset();
  activateWorkspace.mockReset();
  workspaceState.value = [];
  for (const mock of Object.values(api)) mock.mockReset();
  api.listGitLabIssueProjects.mockResolvedValue({ projects: [project], partial: false });
  api.listGitLabIssueAssignees.mockResolvedValue({
    assignees: [{ id: 7, username: "morgan", name: "Morgan Lee" }],
    partial: false,
  });
  api.searchGitLabIssues.mockResolvedValue({ issues: [issue], partial: false });
  api.getGitLabIssueDetail.mockResolvedValue(detail);
  api.createGitLabIssue.mockResolvedValue({ issue: { ...issue, iid: 2, id: 9002, title: "Created issue" } });
  api.updateGitLabIssue.mockResolvedValue({
    issue: { ...issue, title: "Retry payments safely", updatedAt: "2026-03-17T11:00:00Z" },
  });
  api.commentGitLabIssue.mockResolvedValue({ issue, note: detail.notes[0] });
  api.setGitLabIssueStatus.mockResolvedValue({
    issue: { ...issue, state: "closed", updatedAt: "2026-03-17T11:00:00Z" },
  });
  api.linkGitLabIssueToWorkspace.mockResolvedValue({ ok: true });
  api.unlinkGitLabIssueFromWorkspace.mockResolvedValue({ ok: true });
});

test("ignores an older header search response after the query changes", async () => {
  vi.useFakeTimers();
  const headerQuery = ref("payment");
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(GitLabIssuesPane, { connections: [connection], headerQuery: headerQuery.value }),
    }),
  );
  try {
    let finishOld: (result: { issues: (typeof issue)[]; partial: boolean }) => void = () => {};
    api.searchGitLabIssues.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(650);
    headerQuery.value = "Update invoice #35";
    await nextTick();
    await vi.advanceTimersByTimeAsync(650);
    expect(api.searchGitLabIssues).toHaveBeenLastCalledWith({
      connectionId: "gl-1",
      search: "Update invoice #35",
      state: "all",
    });
    finishOld({ issues: [{ ...issue, title: "An older result" }], partial: false });
    await flushPromises();
    expect(wrapper.text()).toContain(issue.title);
    expect(wrapper.text()).not.toContain("An older result");
  } finally {
    wrapper.unmount();
    vi.useRealTimers();
  }
});

test("scopes recent filters to a verified GitLab account without persisting the query text", async () => {
  const account = { ...connection, currentUserId: "42" };
  const connections = ref([account]);
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(GitLabIssuesPane, { connections: connections.value }),
    }),
  );
  localStorage.clear();
  try {
    await flushPromises();
    wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
    await flushPromises();
    await wrapper.get('input[aria-label="Search GitLab issues"]').setValue("Private query terms");
    await wrapper.get('input[aria-label="Filter GitLab issues by labels"]').setValue("bug");
    await buttonByText(wrapper, "Search issues").trigger("submit");
    await flushPromises();
    expect(wrapper.find('[aria-label="Recent filters"]').exists()).toBe(true);
    expect(JSON.stringify({ ...localStorage })).not.toContain("Private query terms");

    connections.value = [{ ...account, currentUserId: "43" }];
    await flushPromises();
    expect(wrapper.find('[aria-label="Recent filters"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain(issue.title);
  } finally {
    localStorage.clear();
    wrapper.unmount();
  }
});

test("searches the selected project and reads issue details and notes", async () => {
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  expect(api.listGitLabIssueProjects).toHaveBeenCalledWith({ connectionId: "gl-1" });
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  expect(api.searchGitLabIssues).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: 42, state: "opened" });
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();
  expect(api.getGitLabIssueDetail).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: 42, iid: 1 });
  expect(wrapper.text()).toContain("Retry failed payments");
  expect(wrapper.text()).toContain("I can take this.");
  expect(wrapper.find('a[title="Open issue #1 on GitLab"]').attributes("href")).toBe(issue.webUrl);
  await buttonByText(wrapper, "Start development").trigger("click");
  expect(openGitLabIssueDevelopment).toHaveBeenCalledWith(issue);
  wrapper.unmount();
});

test("creates a confidential issue with project, labels and assignee identity", async () => {
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  await buttonByText(wrapper, "New issue").trigger("click");
  const form = wrapper.get('[aria-label="Create GitLab issue"]');
  await form.get('input[maxlength="256"]').setValue("Created issue");
  await form.get("textarea").setValue("A description.");
  await form.get("input:not([maxlength]):not([type=checkbox])").setValue("payments, urgent");
  await form.get('input[type="checkbox"]').setValue(true);
  await form.get('input[placeholder="Name or username"]').setValue("Morgan");
  await buttonByText(wrapper, "Find members").trigger("click");
  await flushPromises();
  expect(api.listGitLabIssueAssignees).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: 42, search: "Morgan" });
  const memberLabel = form.findAll("label").find((label) => label.text().includes("@morgan"))!;
  await memberLabel.get('input[type="checkbox"]').setValue(true);
  await form.get("form").trigger("submit");
  await flushPromises();
  expect(api.createGitLabIssue).toHaveBeenCalledWith({
    connectionId: "gl-1",
    projectId: 42,
    title: "Created issue",
    description: "A description.",
    labels: ["payments", "urgent"],
    assigneeIds: [7],
    confidential: true,
  });
  wrapper.unmount();
});

test("edits, comments and closes with the selected project and stale-write identity", async () => {
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();

  await buttonByText(wrapper, "Edit issue").trigger("click");
  const edit = wrapper.findAll(".gitlab-issues__detail form.gitlab-issues__form")[0]!;
  await edit.get('input[maxlength="256"]').setValue("Retry payments safely");
  await edit.trigger("submit");
  await flushPromises();
  expect(api.updateGitLabIssue).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: "gl-1",
      projectId: 42,
      iid: 1,
      expectedUpdatedAt: issue.updatedAt,
      title: "Retry payments safely",
    }),
  );

  await wrapper.get('textarea[maxlength="4000"]').setValue("Please add a regression test.");
  await wrapper.get('[aria-label="Issue notes"] form').trigger("submit");
  await flushPromises();
  expect(api.commentGitLabIssue).toHaveBeenCalledWith({
    connectionId: "gl-1",
    projectId: 42,
    iid: 1,
    body: "Please add a regression test.",
    internal: false,
  });

  await buttonByText(wrapper, "Close issue…").trigger("click");
  await buttonByText(wrapper, "Confirm close").trigger("click");
  await flushPromises();
  expect(api.setGitLabIssueStatus).toHaveBeenCalledWith({
    connectionId: "gl-1",
    projectId: 42,
    iid: 1,
    expectedUpdatedAt: issue.updatedAt,
    action: "close",
  });
  wrapper.unmount();
});

test("keeps an attachment in the draft until the upload finishes and the user posts the note", async () => {
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection], headerQuery: "payments" } });
  try {
    await buttonByText(wrapper, "Search issues").trigger("submit");
    await flushPromises();
    await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
    await flushPromises();
    const form = wrapper.get('[aria-label="Issue notes"] form');
    await form.get("textarea").setValue("Example log");
    const attachment = form.getComponent(GitLabIssueAttachmentUpload);
    attachment.vm.$emit("uploading", true);
    await nextTick();

    expect(buttonByText(wrapper, "Back to issues").attributes("disabled")).toBeDefined();
    expect(buttonByText(wrapper, "Add note").attributes("disabled")).toBeDefined();
    await form.trigger("submit");
    expect(api.commentGitLabIssue).not.toHaveBeenCalled();

    const body =
      "Example log\n\n[log.txt](https://gitlab.example/prefix/-/project/42/uploads/0123456789abcdef0123456789abcdef/log.txt)";
    attachment.vm.$emit("update:modelValue", body);
    attachment.vm.$emit("uploading", false);
    await nextTick();
    expect(api.commentGitLabIssue).not.toHaveBeenCalled();
    await form.trigger("submit");
    expect(api.commentGitLabIssue).toHaveBeenCalledWith({
      connectionId: "gl-1",
      projectId: 42,
      iid: 1,
      body,
      internal: false,
    });
  } finally {
    wrapper.unmount();
  }
});

test("links a GitLab issue to an eligible workspace in the active profile", async () => {
  workspaceState.value = [
    {
      id: "ws-1",
      name: "Payments work",
      kind: "terminal",
      profileId: "profile-1",
      gitRoots: ["/repo"],
      review: null,
      quickfix: null,
    },
    {
      id: "other-profile",
      name: "Other profile",
      kind: "terminal",
      profileId: "profile-2",
      gitRoots: ["/other"],
      review: null,
      quickfix: null,
    },
    { id: "inbox", name: "Inbox", kind: "gitlab", profileId: "profile-1", gitRoots: [], review: null, quickfix: null },
  ];
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();
  const chooser = wrapper.findAllComponents(CustomSelect).at(-1);
  expect(chooser, wrapper.html()).toBeTruthy();
  expect((chooser!.props() as { options: Array<{ value: string; label: string }> }).options).toContainEqual({
    value: "ws-1",
    label: "Payments work",
  });
  chooser!.vm.$emit("update:modelValue", "ws-1");
  await wrapper.get('[aria-label="Linked workspaces"] form').trigger("submit");
  await flushPromises();
  expect(api.linkGitLabIssueToWorkspace).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    connectionId: "gl-1",
    projectId: 42,
    iid: 1,
    expectedUpdatedAt: issue.updatedAt,
  });
  wrapper.unmount();
});

test("unlinks a saved issue source and can open its linked workspace", async () => {
  workspaceState.value = [
    {
      id: "ws-1",
      name: "Payments work",
      kind: "terminal",
      profileId: "profile-1",
      gitRoots: ["/repo"],
      review: null,
      quickfix: null,
      gitlabIssueSource: {
        connectionId: "gl-1",
        projectId: 42,
        projectPath: "acme/payments",
        iid: 1,
        origin: "https://gitlab.example/prefix",
        accountIdentity: "id:12",
        accountFingerprint: "a".repeat(64),
        webUrl: issue.webUrl,
        title: issue.title,
      },
    },
  ];
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();
  await wrapper.get('button[title="Open workspace Payments work"]').trigger("click");
  expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  await wrapper.get('[aria-label="Unlink Payments work"]').trigger("click");
  await flushPromises();
  expect(api.unlinkGitLabIssueFromWorkspace).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    connectionId: "gl-1",
    projectId: 42,
    iid: 1,
    expectedSource: {
      origin: "https://gitlab.example/prefix",
      projectPath: "acme/payments",
      accountIdentity: "id:12",
      accountFingerprint: "a".repeat(64),
    },
  });
  wrapper.unmount();
});

test("keeps remote browsing read-only", async () => {
  peer.value = true;
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  expect(wrapper.findAll("button").some((button) => button.text().trim() === "New issue")).toBe(false);
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();
  expect(wrapper.findAll("button").some((button) => button.text().trim() === "Edit issue")).toBe(false);
  expect(api.createGitLabIssue).not.toHaveBeenCalled();
  wrapper.unmount();
});

test.each([false, true])("shows the mobile issue note form only when the host supports it (%s)", async (supported) => {
  mobile.active = true;
  mobile.issueNotes = supported;
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection], headerQuery: "payments" } });
  try {
    await buttonByText(wrapper, "Search issues").trigger("submit");
    await flushPromises();
    await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
    await flushPromises();
    const form = wrapper.find('[aria-label="Issue notes"] form');
    expect(form.exists()).toBe(supported);
    expect(buttonByText(wrapper, "Edit issue")).toBeUndefined();
    expect(buttonByText(wrapper, "Close issue…")).toBeUndefined();
    if (supported) {
      await form.get("textarea").setValue("Reviewed the report.");
      await form.trigger("submit");
      await flushPromises();
      expect(api.commentGitLabIssue).toHaveBeenCalledExactlyOnceWith({
        connectionId: "gl-1",
        projectId: 42,
        iid: 1,
        body: "Reviewed the report.",
        internal: false,
      });
    } else {
      expect(api.commentGitLabIssue).not.toHaveBeenCalled();
    }
  } finally {
    wrapper.unmount();
  }
});

async function openHeaderPane(query: string) {
  const headerQuery = ref(query);
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(GitLabIssuesPane, { connections: [connection], headerQuery: headerQuery.value }),
    }),
  );
  await flushPromises();
  return wrapper;
}

const newIssueTitle = (wrapper: ReturnType<typeof mount>) =>
  (wrapper.find('[aria-label="Create GitLab issue"] input').element as HTMLInputElement).value;

test.each([
  ["a phone whose desktop supports it", true, true, true],
  ["a phone of an older desktop", true, false, false],
  ["a paired desktop", false, true, false],
])("offers New issue from the header search on %s", async (_name, phone, capability, offered) => {
  mobile.active = phone;
  mobile.issueCreate = capability;
  peer.value = !phone;
  const wrapper = await openHeaderPane("Login fails");
  expect(Boolean(buttonByText(wrapper, "New issue"))).toBe(offered);
  wrapper.unmount();
});

test("lets a phone create an issue from a search with a chosen project, without edit or state actions", async () => {
  mobile.active = true;
  mobile.issueCreate = true;
  api.getGitLabIssueDetail.mockResolvedValue({ ...detail, issue: { ...issue, iid: 2, id: 9002 } });
  const wrapper = await openHeaderPane("Login fails");
  await buttonByText(wrapper, "New issue").trigger("click");
  await flushPromises();
  expect(newIssueTitle(wrapper)).toBe("Login fails");
  await wrapper.find('[aria-label="Create GitLab issue"] form').trigger("submit");
  await flushPromises();
  expect(api.createGitLabIssue).toHaveBeenCalledWith(
    expect.objectContaining({ connectionId: "gl-1", projectId: 42, title: "Login fails" }),
  );
  // The created issue opens, still read only apart from creation.
  expect(wrapper.find('[aria-label="GitLab issue detail"]').exists()).toBe(true);
  expect(wrapper.text()).toContain("Created acme/payments#2.");
  expect(buttonByText(wrapper, "Edit issue")).toBeUndefined();
  expect(buttonByText(wrapper, "Close issue…")).toBeUndefined();
  wrapper.unmount();
});

test("does not put an issue reference into the title", async () => {
  const wrapper = await openHeaderPane("acme/payments#1");
  await buttonByText(wrapper, "New issue").trigger("click");
  await flushPromises();
  expect(newIssueTitle(wrapper)).toBe("");
  wrapper.unmount();
});

test("keeps the typed issue and blocks a retry when the answer to its creation was lost", async () => {
  api.createGitLabIssue.mockRejectedValue(
    Object.assign(new Error("Cannot reach the desktop right now."), {
      isRemoteTransport: true,
      kind: "network",
      statusCode: 0,
    }),
  );
  mobile.active = true;
  mobile.issueCreate = true;
  const wrapper = await openHeaderPane("Login fails");
  await buttonByText(wrapper, "New issue").trigger("click");
  await flushPromises();
  await wrapper.find('[aria-label="Create GitLab issue"] form').trigger("submit");
  await flushPromises();
  expect(wrapper.find('[aria-label="Create GitLab issue"] [role="alert"]').text()).toContain(
    "The issue may have been created. Check acme/payments on GitLab before creating another.",
  );
  expect(newIssueTitle(wrapper)).toBe("Login fails");
  expect(wrapper.find('[aria-label="Create GitLab issue"] [type="submit"]').attributes("disabled")).toBeDefined();
  wrapper.unmount();
});

test("keeps the typed issue while the search text and the project search change", async () => {
  mobile.active = true;
  mobile.issueCreate = true;
  api.getGitLabIssueDetail.mockResolvedValue({ ...detail, issue: { ...issue, iid: 2, id: 9002 } });
  const headerQuery = ref("Login fails");
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(GitLabIssuesPane, { connections: [connection], headerQuery: headerQuery.value }),
    }),
  );
  await flushPromises();
  await buttonByText(wrapper, "New issue").trigger("click");
  await flushPromises();
  await wrapper.find('[aria-label="Create GitLab issue"] textarea').setValue("Steps to reproduce");
  headerQuery.value = "something else";
  await nextTick();
  await (
    wrapper.getComponent(GitLabIssuesPane).vm as unknown as { searchFromHeader(): Promise<void> }
  ).searchFromHeader();
  await wrapper.find('[aria-label="Search GitLab projects for issues"]').setValue("other");
  await flushPromises();
  expect(newIssueTitle(wrapper)).toBe("Login fails");
  await wrapper.find('[aria-label="Create GitLab issue"] form').trigger("submit");
  await flushPromises();
  expect(api.createGitLabIssue).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 42, title: "Login fails", description: "Steps to reproduce" }),
  );
  wrapper.unmount();
});

async function openIssueDetail() {
  const wrapper = mount(GitLabIssuesPane, { props: { connections: [connection] } });
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "42");
  await flushPromises();
  await wrapper.get('button[title="Show details for acme/payments issue #1"]').trigger("click");
  await flushPromises();
  return wrapper;
}

test.each([
  ["a paired phone", true, true, false, true],
  ["a phone on an older desktop", true, false, false, false],
  ["a paired desktop", false, true, true, false],
])("offers editing and closing to %s", async (_name, phone, capability, peerWindow, offered) => {
  mobile.active = phone;
  mobile.repository = capability;
  peer.value = peerWindow;
  const wrapper = await openIssueDetail();
  expect(Boolean(buttonByText(wrapper, "Edit issue"))).toBe(offered);
  expect(Boolean(buttonByText(wrapper, "Close issue…"))).toBe(offered);
  wrapper.unmount();
});

test("keeps the typed edit when the phone lost the answer and says it may have been saved", async () => {
  mobile.active = true;
  mobile.repository = true;
  api.updateGitLabIssue.mockRejectedValue(
    Object.assign(new Error("Cannot reach the desktop right now."), {
      isRemoteTransport: true,
      kind: "network",
      statusCode: 0,
    }),
  );
  const wrapper = await openIssueDetail();
  await buttonByText(wrapper, "Edit issue").trigger("click");
  const title = () => wrapper.get<HTMLInputElement>(".gitlab-issues__form input");
  await title().setValue("A retitled issue");
  await title()
    .element.closest("form")!
    .dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(wrapper.text()).toContain(
    "The change may have reached GitLab. Refresh the issue and check it before trying again.",
  );
  expect(title().element.value).toBe("A retitled issue");
  wrapper.unmount();
});
