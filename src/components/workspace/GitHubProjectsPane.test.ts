import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import { h, ref } from "vue";
import GitHubProjectsPane from "./GitHubProjectsPane.vue";
import type { GitHubIssueSearchResult } from "../../../electron/shared/github-issue.js";
import type { GitHubPullRequestLookup } from "../../../electron/shared/github-pr-lookup.js";
import type { GitHubProjectsNavigation } from "../../stores/github-projects-navigation.js";
import { gitHubProjectPageRetryMessage, type GitHubProjectBoard } from "../../../electron/shared/github-project.js";

const { api, openGitHubIssueDevelopment, openGitHubPullRequest } = vi.hoisted(() => ({
  api: {
    getGitHubProjectBoard: vi.fn(),
    searchGitHubIssues: vi.fn(),
    setGitHubProjectCardField: vi.fn(),
    githubQuickFixCreate: vi.fn(),
    lookupGitHubPullRequest: vi.fn(),
  },
  openGitHubIssueDevelopment: vi.fn(),
  openGitHubPullRequest: vi.fn(),
}));
vi.mock("../../stores/app.js", () => ({
  useAppStore: () => ({ getApi: () => api, openGitHubIssueDevelopment, openGitHubPullRequest }),
}));
vi.mock("../../stores/notifications.js", () => ({ useNotificationStore: () => ({ showError: vi.fn() }) }));

const issueUrl = "https://github.com/acme/web/issues/42";
const board: GitHubProjectBoard = {
  title: "Work",
  url: "https://github.com/orgs/acme/projects/1",
  viewer: "",
  fields: [],
  items: [
    {
      id: "issue-1",
      type: "ISSUE",
      title: "Report",
      number: 42,
      repository: "acme/web",
      url: issueUrl,
      fields: {},
      fieldsPartial: false,
      assignees: [],
    },
    {
      id: "draft-1",
      type: "DRAFT_ISSUE",
      title: "Draft",
      draftDetail: { body: "Draft proposal", author: "alice", truncated: true },
      fields: {},
      fieldsPartial: false,
      assignees: [],
    },
  ],
  partial: false,
  nextCursor: null,
};
const detail: GitHubIssueSearchResult = {
  issues: [
    {
      provider: "github",
      connectionId: "gh",
      repository: "ACME/web",
      number: 42,
      id: "123",
      title: "Report",
      state: "open",
      updatedAt: "",
      url: issueUrl,
      body: "Full report body",
    },
  ],
  exact: true,
  partial: false,
};

afterEach(() => {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("strideterm.github-project-view.")) localStorage.removeItem(key);
  }
});

async function mountBoard(result = board, connectionId = "gh", initialView: GitHubProjectsNavigation | null = null) {
  api.getGitHubProjectBoard.mockReset().mockResolvedValue(result);
  api.searchGitHubIssues.mockReset();
  api.setGitHubProjectCardField.mockReset();
  const wrapper = mount(GitHubProjectsPane, {
    props: {
      initialView,
      connections: [
        { id: connectionId, projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }] },
      ],
    },
  });
  await flushPromises();
  return wrapper;
}

test("loads a project issue only after opening its card and shows the verified detail", async () => {
  const card = { ...board.items[0], contentId: "issue-node" };
  const wrapper = await mountBoard({ ...board, items: [card, board.items[1]] });
  const result = { ...detail, issues: [{ ...detail.issues[0], nodeId: card.contentId }] };
  api.searchGitHubIssues.mockResolvedValue(result);
  expect(api.searchGitHubIssues).not.toHaveBeenCalled();
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  expect(api.searchGitHubIssues).toHaveBeenCalledWith(
    { connectionId: "gh", query: issueUrl, includeBody: true },
    expect.any(AbortSignal),
  );
  expect(wrapper.get(".github-projects__preview").text()).toContain("Full report body");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Start development")!
    .trigger("click");
  expect(openGitHubIssueDevelopment).toHaveBeenCalledExactlyOnceWith(result.issues[0]);
  wrapper.unmount();
});

test("reloads the board and discards an open issue when credentials change for the same view", async () => {
  api.getGitHubProjectBoard.mockReset().mockResolvedValue(board);
  api.searchGitHubIssues.mockReset();
  const connection = { id: "gh", projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }] };
  const tokenRef = ref("original-credential");
  const wrapper = mount({
    setup: () => () => h(GitHubProjectsPane, { connections: [{ ...connection, tokenRef: tokenRef.value }] }),
  });
  await flushPromises();
  let resolveIssue!: (value: GitHubIssueSearchResult) => void;
  api.searchGitHubIssues.mockReturnValueOnce(
    new Promise<GitHubIssueSearchResult>((resolve) => {
      resolveIssue = resolve;
    }),
  );
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  expect(api.searchGitHubIssues).toHaveBeenCalledOnce();
  const signal = api.searchGitHubIssues.mock.calls[0][1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  const replacement = { ...board, items: [{ ...board.items[0], title: "Current account card" }] };
  api.getGitHubProjectBoard.mockResolvedValueOnce(replacement);
  tokenRef.value = "replacement-credential";
  await flushPromises();
  expect(signal.aborted).toBe(true);
  resolveIssue(detail);
  await flushPromises();

  expect(api.getGitHubProjectBoard).toHaveBeenCalledTimes(2);
  expect(api.searchGitHubIssues).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).toContain("Current account card");
  expect(wrapper.text()).not.toContain("Full report body");
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  wrapper.unmount();
});

test("rejects a project issue response from a different host even when the issue number is the same", async () => {
  const wrapper = await mountBoard();
  api.searchGitHubIssues.mockResolvedValueOnce({
    ...detail,
    issues: [{ ...detail.issues[0], url: "https://other.example/acme/web/issues/42" }],
  });
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("GitHub did not return this issue");
  expect(wrapper.text()).not.toContain("Full report body");
  wrapper.unmount();
});

test("restarts a pending board read when navigation requests a specific draft", async () => {
  const wrapper = await mountBoard();
  let finishOldRead!: (value: typeof board) => void;
  api.getGitHubProjectBoard
    .mockReturnValueOnce(new Promise<typeof board>((resolve) => (finishOldRead = resolve)))
    .mockResolvedValueOnce({ ...board, items: [board.items[0]], sourceDraft: board.items[1] });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Refresh")!
    .trigger("click");
  const previousSignal = api.getGitHubProjectBoard.mock.lastCall?.[1] as AbortSignal;
  const navigation = {
    workspaceId: "github-inbox",
    connectionId: "gh",
    projectId: "p1",
    repository: "",
    draftItemId: "draft-1",
  };
  await wrapper.setProps({ initialView: navigation } as Parameters<typeof wrapper.setProps>[0]);
  expect(previousSignal.aborted).toBe(true);
  expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
    expect.objectContaining({ sourceDraftId: "draft-1" }),
    expect.any(AbortSignal),
  );
  finishOldRead({ ...board, items: [] });
  await flushPromises();
  expect(wrapper.get(".github-projects__preview pre").text()).toBe("Draft proposal");
  wrapper.unmount();
});

test("consumes same-view draft navigation once when the connection revision changes", async () => {
  const wrapper = await mountBoard();
  api.getGitHubProjectBoard.mockResolvedValueOnce({ ...board, items: [board.items[0]], sourceDraft: board.items[1] });
  const navigation = {
    workspaceId: "inbox",
    connectionId: "gh",
    projectId: "p1",
    repository: "",
    draftItemId: "draft-1",
  };
  await wrapper.setProps({
    initialView: navigation,
    connections: [
      {
        id: "gh",
        connectionScopeRevision: 2,
        projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }],
      },
    ],
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(wrapper.emitted("view-consumed")).toEqual([[navigation]]);
  expect(api.getGitHubProjectBoard).toHaveBeenCalledTimes(2);
  expect(wrapper.get(".github-projects__preview pre").text()).toBe("Draft proposal");
  wrapper.unmount();
});

test("opens a directly verified draft even when it is outside the loaded board cards", async () => {
  const request = {
    workspaceId: "github-inbox",
    connectionId: "gh",
    projectId: "p1",
    repository: "",
    draftItemId: "draft-1",
  };
  const wrapper = await mountBoard({ ...board, items: [board.items[0]], sourceDraft: board.items[1] }, "gh", request);
  expect(api.getGitHubProjectBoard).toHaveBeenCalledWith(
    expect.objectContaining({ sourceDraftId: "draft-1" }),
    expect.any(AbortSignal),
  );
  expect(wrapper.get(".github-projects__preview").get("pre").text()).toBe("Draft proposal");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(1);
  const refresh = () => wrapper.findAll("button").find((button) => button.text() === "Refresh")!;
  api.getGitHubProjectBoard.mockResolvedValueOnce({
    ...board,
    items: [board.items[0]],
    sourceDraft: { ...board.items[1], title: "Updated draft" },
  });
  await refresh().trigger("click");
  await flushPromises();
  expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
    expect.objectContaining({ sourceDraftId: "draft-1" }),
    expect.any(AbortSignal),
  );
  expect(wrapper.get(".github-projects__preview").text()).toContain("Updated draft");

  api.getGitHubProjectBoard.mockResolvedValueOnce({ ...board, items: [board.items[0]], hiddenItemIds: ["draft-1"] });
  await refresh().trigger("click");
  await flushPromises();
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  expect(wrapper.text()).toContain("The source draft is unavailable");
  wrapper.unmount();
});

test("drops a directly loaded draft when a later page contradicts its identity", async () => {
  const draft = { ...board.items[1], contentId: "draft-content" };
  const wrapper = await mountBoard(
    { ...board, items: [board.items[0]], sourceDraft: draft, nextCursor: "second" },
    "gh",
    { workspaceId: "github-inbox", connectionId: "gh", projectId: "p1", repository: "", draftItemId: draft.id },
  );
  expect(wrapper.get(".github-projects__preview pre").text()).toBe("Draft proposal");
  api.getGitHubProjectBoard.mockResolvedValueOnce({
    ...board,
    items: [{ ...draft, contentId: "different-content" }],
  });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more cards")!
    .trigger("click");
  await flushPromises();
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(1);
  expect(wrapper.text()).toContain("GitHub returned an incomplete board");
  wrapper.unmount();
});

test("opens the source draft when its project card becomes available on a later page", async () => {
  const request = {
    workspaceId: "github-inbox",
    connectionId: "gh",
    projectId: "p1",
    repository: "",
    draftItemId: "draft-1",
  };
  const wrapper = await mountBoard({ ...board, items: [board.items[0]], nextCursor: "second" }, "gh", request);
  expect(wrapper.emitted("view-consumed")).toEqual([[request]]);
  expect(wrapper.text()).toContain("Load more cards to find the source draft");
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);

  api.getGitHubProjectBoard.mockResolvedValueOnce({ ...board, items: [board.items[1]], nextCursor: null });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more cards")!
    .trigger("click");
  await flushPromises();

  expect(wrapper.get(".github-projects__preview").get("pre").text()).toBe("Draft proposal");
  expect(wrapper.text()).not.toContain("Load more cards to find the source draft");
  expect(api.searchGitHubIssues).not.toHaveBeenCalled();
  wrapper.unmount();
});

test("discards a late issue response after switching to a draft card", async () => {
  const wrapper = await mountBoard();
  let resolve!: (_value: GitHubIssueSearchResult) => void;
  api.searchGitHubIssues.mockReturnValue(
    new Promise<GitHubIssueSearchResult>((done) => {
      resolve = done;
    }),
  );
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  expect(wrapper.get('[role="status"]').text()).toContain("Loading issue details");
  await wrapper.findAll(".github-projects__card")[1].trigger("click");
  resolve(detail);
  await flushPromises();
  const preview = wrapper.get(".github-projects__preview");
  expect(preview.text()).toContain("Draft issue");
  expect(preview.text()).toContain("Created by alice");
  expect(preview.get("pre").text()).toBe("Draft proposal");
  expect(preview.text()).toContain("Showing the beginning");
  expect(wrapper.text()).not.toContain("Full report body");
  expect(api.searchGitHubIssues).toHaveBeenCalledOnce();
  wrapper.unmount();
});

test("keeps the card open when the issue response has the wrong identity", async () => {
  const wrapper = await mountBoard();
  api.searchGitHubIssues.mockResolvedValue({ ...detail, issues: [{ ...detail.issues[0], number: 43 }] });
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("GitHub did not return this issue");
  expect(wrapper.text()).not.toContain("Full report body");
  expect(wrapper.get(".github-projects__preview a").attributes("href")).toBe(issueUrl);
  wrapper.unmount();
});

const prUrl = "https://github.com/acme/web/pull/43";
const pullRequestBoard: GitHubProjectBoard = {
  ...board,
  items: [
    {
      ...board.items[0],
      id: "pr-card",
      contentId: "pr-node",
      type: "PULL_REQUEST",
      title: "Changes",
      number: 43,
      url: prUrl,
    },
    board.items[1],
  ],
};
const pullRequestDetail: GitHubPullRequestLookup = {
  prKey: "gh:ACME/Web:43",
  pullRequestNodeId: "pr-node",
  repository: "acme/web",
  number: 43,
  title: "Changes in the request",
  webUrl: prUrl,
  state: "open",
  draft: true,
  sourceBranch: "fix/project",
  targetBranch: "main",
  body: "Changes under review",
};

test("does not open a Project card PR whose identity changes after preview", async () => {
  api.lookupGitHubPullRequest
    .mockReset()
    .mockResolvedValueOnce(pullRequestDetail)
    .mockResolvedValueOnce({
      ...pullRequestDetail,
      pullRequestNodeId: "replacement-node",
    });
  openGitHubPullRequest.mockClear();
  const wrapper = await mountBoard(pullRequestBoard);
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  await wrapper
    .get(".github-projects__preview")
    .findAll("button")
    .find((button) => button.text() === "Review in worktree")!
    .trigger("click");
  await flushPromises();
  expect(api.lookupGitHubPullRequest).toHaveBeenCalledTimes(2);
  expect(openGitHubPullRequest).not.toHaveBeenCalled();
  wrapper.unmount();
});

test("reads pull request details before opening the verified worktree", async () => {
  api.lookupGitHubPullRequest.mockReset().mockResolvedValue(pullRequestDetail);
  openGitHubPullRequest.mockClear();
  const wrapper = await mountBoard(pullRequestBoard);
  expect(api.lookupGitHubPullRequest).not.toHaveBeenCalled();
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  expect(api.lookupGitHubPullRequest).toHaveBeenCalledExactlyOnceWith(
    { connectionId: "gh", reference: prUrl },
    expect.any(AbortSignal),
  );
  const preview = wrapper.get(".github-projects__preview");
  expect(preview.get("h3").text()).toBe(pullRequestDetail.title);
  expect(preview.text()).toContain("fix/project → main");
  expect(preview.text()).toContain("Draft");
  expect(preview.get("pre").text()).toBe(pullRequestDetail.body);
  expect(openGitHubPullRequest).not.toHaveBeenCalled();
  await preview
    .findAll("button")
    .find((button) => button.text() === "Review in worktree")!
    .trigger("click");
  expect(openGitHubPullRequest).toHaveBeenCalledExactlyOnceWith(pullRequestDetail.prKey, "", {
    forceReview: true,
    expectedNodeId: "pr-node",
  });
  expect(preview.text()).not.toContain("Work here");
  await preview
    .findAll("button")
    .find((button) => button.text() === "Close card")!
    .trigger("click");
  api.lookupGitHubPullRequest.mockResolvedValue({ ...pullRequestDetail, canWorkHere: true });
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  await wrapper
    .get(".github-projects__preview")
    .findAll("button")
    .find((button) => button.text() === "Work here")!
    .trigger("click");
  expect(openGitHubPullRequest).toHaveBeenLastCalledWith(pullRequestDetail.prKey, "", {
    forceReview: false,
    expectedNodeId: "pr-node",
  });
  wrapper.unmount();
});

test("shows the opening label only on the button that was clicked", async () => {
  let finish!: (value: unknown) => void;
  api.lookupGitHubPullRequest
    .mockReset()
    .mockResolvedValueOnce({ ...pullRequestDetail, canWorkHere: true })
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  openGitHubPullRequest.mockClear();
  const wrapper = await mountBoard(pullRequestBoard);
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  const find = (label: string) =>
    wrapper
      .get(".github-projects__preview")
      .findAll("button")
      .find((button) => button.text() === label);
  await find("Work here")!.trigger("click");
  expect(find("Opening…")?.classes()).toContain("button--busy");
  expect(find("Opening…")?.attributes("disabled")).toBeDefined();
  expect(find("Review in worktree")?.attributes("disabled")).toBeDefined();
  expect(find("Review in worktree")?.classes()).not.toContain("button--busy");
  finish({ ...pullRequestDetail, canWorkHere: true });
  await flushPromises();
  expect(find("Work here")).toBeDefined();
  wrapper.unmount();
});

test("keeps merged pull requests readable and rejects keys from another account", async () => {
  api.lookupGitHubPullRequest
    .mockReset()
    .mockResolvedValueOnce({ ...pullRequestDetail, state: "merged", draft: false })
    .mockResolvedValueOnce({ ...pullRequestDetail, prKey: "another:acme/web:43" });
  const wrapper = await mountBoard(pullRequestBoard);
  const openCard = () => wrapper.findAll(".github-projects__card")[0].trigger("click");
  await openCard();
  await flushPromises();
  const preview = wrapper.get(".github-projects__preview");
  expect(preview.text()).toContain("merged");
  expect(preview.text()).not.toContain("Review in worktree");
  await preview.get("button").trigger("click");
  await openCard();
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("GitHub did not return this pull request");
  expect(wrapper.text()).not.toContain(pullRequestDetail.body);
  wrapper.unmount();
});

test("rejects a project pull request preview with a substituted content ID", async () => {
  openGitHubPullRequest.mockClear();
  api.lookupGitHubPullRequest.mockReset().mockResolvedValue({ ...pullRequestDetail, pullRequestNodeId: "other-node" });
  const wrapper = await mountBoard(pullRequestBoard);
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();

  expect(wrapper.get('[role="alert"]').text()).toContain("GitHub did not return this pull request");
  expect(wrapper.text()).not.toContain("Review in worktree");
  expect(openGitHubPullRequest).not.toHaveBeenCalled();
  wrapper.unmount();
});

test("discards a late pull request preview after opening another project card", async () => {
  let resolve!: (value: typeof pullRequestDetail) => void;
  api.lookupGitHubPullRequest.mockReset().mockReturnValue(
    new Promise<typeof pullRequestDetail>((done) => {
      resolve = done;
    }),
  );
  const wrapper = await mountBoard(pullRequestBoard);
  const cards = wrapper.findAll(".github-projects__card");
  await cards[0].trigger("click");
  expect(wrapper.get('[role="status"]').text()).toContain("Loading pull request details");
  await cards[1].trigger("click");
  resolve(pullRequestDetail);
  await flushPromises();
  const preview = wrapper.get(".github-projects__preview");
  expect(preview.text()).toContain("Draft proposal");
  expect(preview.text()).not.toContain(pullRequestDetail.body);
  expect(preview.text()).not.toContain("Review in worktree");
  wrapper.unmount();
});

test("restores local filters and the column field independently for each account", async () => {
  const withFields = {
    ...board,
    viewer: "alice",
    fields: [
      { id: "status", name: "Status", options: [{ id: "open", name: "Open" }] },
      { id: "priority", name: "Priority", options: [{ id: "high", name: "High" }] },
    ],
  };
  const wrapper = await mountBoard(withFields);
  const fieldSelector = (view: typeof wrapper) => view.get('button[aria-label="Board column field"]');
  expect(fieldSelector(wrapper).text()).toBe("Status");
  await fieldSelector(wrapper).trigger("click");
  const priority = [
    ...document.querySelectorAll('[role="listbox"][aria-label="Board column field"] [role="option"]'),
  ].find((option) => option.textContent?.trim() === "Priority");
  expect(priority).toBeDefined();
  priority?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await wrapper.get('input[type="search"]').setValue("Report");
  await wrapper.get('input[type="checkbox"]').setValue(true);
  await wrapper.get('button[aria-label="Project repository"]').trigger("click");
  const repository = [
    ...document.querySelectorAll('[role="listbox"][aria-label="Project repository"] [role="option"]'),
  ].find((option) => option.textContent?.trim() === "acme/web");
  expect(repository).toBeDefined();
  repository?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await flushPromises();
  wrapper.unmount();

  const otherAccount = await mountBoard(withFields, "other-account");
  expect(fieldSelector(otherAccount).text()).toBe("Status");
  expect(otherAccount.get<HTMLInputElement>('input[type="search"]').element.value).toBe("");
  expect(otherAccount.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(false);
  expect(otherAccount.get('button[aria-label="Project repository"]').text()).toBe("All repositories");
  otherAccount.unmount();

  const restored = await mountBoard(withFields);
  expect(fieldSelector(restored).text()).toBe("Priority");
  expect(restored.get<HTMLInputElement>('input[type="search"]').element.value).toBe("Report");
  expect(restored.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true);
  expect(restored.get('button[aria-label="Project repository"]').text()).toBe("acme/web");
  restored.unmount();
});

test("removes a newly hidden card from earlier pages and dismisses its detail", async () => {
  const wrapper = await mountBoard({ ...board, nextCursor: "page-2" });
  api.searchGitHubIssues.mockResolvedValue(detail);
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  expect(wrapper.get(".github-projects__preview").text()).toContain("Full report body");

  api.getGitHubProjectBoard.mockResolvedValue({
    ...board,
    items: [],
    hiddenItemIds: ["issue-1"],
    partial: true,
  });
  const button = wrapper.findAll("button").find((candidate) => candidate.text() === "Load more cards");
  expect(button).toBeDefined();
  await button?.trigger("click");
  await flushPromises();

  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  expect(wrapper.findAll(".github-projects__card").map((card) => card.text())).toEqual(["DraftDraft issue"]);
  expect(wrapper.text()).not.toContain("Full report body");
  wrapper.unmount();
});

test("aborts a Projects board page when the connection scope changes", async () => {
  const wrapper = await mountBoard({ ...board, nextCursor: "page-2" });
  let finishPage!: (result: GitHubProjectBoard) => void;
  api.getGitHubProjectBoard.mockReturnValueOnce(
    new Promise<GitHubProjectBoard>((resolve) => {
      finishPage = resolve;
    }),
  );
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more cards")
    ?.trigger("click");
  const signal = api.getGitHubProjectBoard.mock.calls[1][1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  api.getGitHubProjectBoard.mockResolvedValueOnce({ ...board, items: [] });
  await wrapper.setProps({
    connections: [
      {
        id: "gh",
        connectionScopeRevision: 2,
        projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }],
      },
    ],
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(signal.aborted).toBe(true);
  finishPage(board);
  await flushPromises();
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(0);
  wrapper.unmount();
});

test("discards a selected issue response after the Projects connection is replaced", async () => {
  const wrapper = await mountBoard();
  let finishIssue!: (result: GitHubIssueSearchResult) => void;
  api.searchGitHubIssues.mockReturnValueOnce(
    new Promise<GitHubIssueSearchResult>((resolve) => {
      finishIssue = resolve;
    }),
  );
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  const signal = api.searchGitHubIssues.mock.lastCall?.[1] as AbortSignal;
  await wrapper.setProps({
    connections: [
      {
        id: "gh",
        connectionScopeRevision: 2,
        projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }],
      },
    ],
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(signal.aborted).toBe(true);
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);

  api.searchGitHubIssues.mockResolvedValueOnce({
    ...detail,
    issues: [{ ...detail.issues[0], body: "Issue detail from the new connection" }],
  });
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await flushPromises();
  finishIssue(detail);
  await flushPromises();
  expect(wrapper.get(".github-projects__preview").text()).toContain("Issue detail from the new connection");
  expect(wrapper.text()).not.toContain("Full report body");
  wrapper.unmount();
});

test("keeps the previous board and retries the cursor when a page belongs to another view", async () => {
  const wrapper = await mountBoard({ ...board, nextCursor: "page-2" });
  api.getGitHubProjectBoard
    .mockResolvedValueOnce({
      ...board,
      url: "https://github.com/orgs/acme/projects/2",
      items: [{ ...board.items[0], title: "Foreign card" }],
      hiddenItemIds: [board.items[1].id],
    })
    .mockResolvedValueOnce({ ...board, items: [{ ...board.items[0], id: "another-card", title: "New card" }] });
  const loadMore = () => wrapper.findAll("button").find((button) => button.text() === "Load more cards")!;
  await loadMore().trigger("click");
  await flushPromises();
  expect(wrapper.text()).not.toContain("Foreign card");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(2);
  await loadMore().trigger("click");
  await flushPromises();
  expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: "page-2" }),
    expect.any(AbortSignal),
  );
  expect(wrapper.text()).toContain("New card");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(3);
  wrapper.unmount();
});

test("keeps conflicting and hidden cards out of later overlapping pages", async () => {
  const first = { ...board.items[0], contentId: "issue-node" };
  const wrapper = await mountBoard({ ...board, items: [first, board.items[1]], nextCursor: "page-2" });
  api.getGitHubProjectBoard
    .mockResolvedValueOnce({
      ...board,
      items: [{ ...first, contentId: "different-node" }],
      hiddenItemIds: ["draft-1"],
      nextCursor: "page-3",
    })
    .mockResolvedValueOnce({ ...board, items: [first, board.items[1]] });
  for (const cursor of ["page-2", "page-3"]) {
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more cards")
      ?.trigger("click");
    await flushPromises();
    expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor }),
      expect.any(AbortSignal),
    );
    expect(wrapper.findAll(".github-projects__card")).toHaveLength(0);
    expect(wrapper.text()).toContain("GitHub returned an incomplete board");
  }
  wrapper.unmount();
});

test("stops a pagination cycle and keeps the loaded cards", async () => {
  const wrapper = await mountBoard({ ...board, nextCursor: "page-2" });
  api.getGitHubProjectBoard
    .mockResolvedValueOnce({ ...board, items: [], nextCursor: "page-3" })
    .mockResolvedValueOnce({ ...board, items: [], nextCursor: "page-2" });

  for (const cursor of ["page-2", "page-3"]) {
    const more = wrapper.findAll("button").find((button) => button.text() === "Load more cards");
    expect(more).toBeDefined();
    await more?.trigger("click");
    await flushPromises();
    expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor }),
      expect.any(AbortSignal),
    );
  }
  expect(wrapper.text()).toContain("GitHub returned an incomplete board");
  expect(wrapper.text()).not.toContain("Load more cards");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(2);

  api.getGitHubProjectBoard.mockResolvedValue({ ...board, nextCursor: "page-2" });
  const refresh = wrapper.findAll("button").find((button) => button.text() === "Refresh");
  expect(refresh).toBeDefined();
  await refresh?.trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Load more cards");
  wrapper.unmount();
});

test("distinguishes cards with unavailable status from cards with no status", async () => {
  const wrapper = await mountBoard({
    ...board,
    fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
    items: [{ ...board.items[0], fieldsPartial: true }, board.items[1]],
    partial: true,
  });
  const columns = wrapper.findAll(".github-projects__columns section");
  const unavailable = columns.find((column) => column.get("h3").text() === "Status unavailable");
  const noStatus = columns.find((column) => column.get("h3").text() === "No status");
  expect(unavailable?.get(".github-projects__card strong").text()).toBe("Report");
  expect(noStatus?.get(".github-projects__card strong").text()).toBe("Draft");
  await unavailable?.get(".github-projects__card").trigger("click");
  expect(wrapper.get(".github-projects__card-fields dt").text()).toBe("Status");
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Unavailable");
  await noStatus?.get(".github-projects__card").trigger("click");
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Not set");
  wrapper.unmount();
});

test("uses a Git navigation repository once and can show the whole project without refetching", async () => {
  const preference = `strideterm.github-project-view.${encodeURIComponent(
    JSON.stringify(["default", "gh", "a", board.url, JSON.stringify(["p1", null])]),
  )}`;
  localStorage.setItem(preference, JSON.stringify({ repository: "acme/other" }));
  const twoRepositories = {
    ...board,
    items: [...board.items, { ...board.items[0], id: "issue-2", title: "Other", repository: "acme/other" }],
  };
  const navigation = { workspaceId: "inbox", connectionId: "gh", projectId: "p1", repository: "ACME/web" };
  const wrapper = await mountBoard(twoRepositories, "gh", navigation);
  expect(wrapper.emitted("view-consumed")).toEqual([[navigation]]);
  const selector = wrapper.get('button[aria-label="Project repository"]');
  expect(selector.text()).toBe("ACME/web");
  await selector.trigger("click");
  const options = document.querySelectorAll('[role="listbox"][aria-label="Project repository"] [role="option"]');
  expect(Array.from(options, (option) => option.textContent?.trim().toLowerCase()).sort()).toEqual([
    "acme/other",
    "acme/web",
    "all repositories",
  ]);
  await selector.trigger("click");
  await wrapper.get('input[type="search"]').setValue("Report");
  await wrapper.get('input[type="search"]').setValue("");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(1);
  expect(JSON.parse(localStorage.getItem(preference) || "{}")).toMatchObject({ repository: "acme/other" });

  const clear = wrapper.findAll("button").find((button) => button.text() === "Show whole project");
  expect(clear).toBeDefined();
  await clear?.trigger("click");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(3);
  expect(JSON.parse(localStorage.getItem(preference) || "{}")).toMatchObject({ repository: "acme/other" });
  expect(api.getGitHubProjectBoard).toHaveBeenCalledOnce();
  await wrapper
    .findAll(".github-projects__card")
    .find((card) => card.text().includes("Other"))!
    .trigger("click");
  expect(wrapper.get(".github-projects__preview h3").text()).toBe("Other");
  await wrapper.setProps({ initialView: { ...navigation } } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(1);
  expect(api.getGitHubProjectBoard).toHaveBeenCalledOnce();
  wrapper.unmount();

  const reopened = await mountBoard(twoRepositories);
  expect(reopened.get('button[aria-label="Project repository"]').text()).toBe("acme/other");
  expect(reopened.findAll(".github-projects__card")).toHaveLength(1);
  reopened.unmount();
});

test.each([1, 2])(
  "drops the previous saved view response during Git navigation (connection revision %s)",
  async (revision) => {
    const firstView = {
      projectId: "p1",
      viewId: "v1",
      title: board.title,
      url: `${board.url}/views/1`,
      accountId: "a",
    };
    const secondView = { ...firstView, viewId: "v2", url: `${board.url}/views/2` };
    const preference = `strideterm.github-project-view.${encodeURIComponent(
      JSON.stringify(["default", "gh", "a", secondView.url, JSON.stringify(["p1", "v2"])]),
    )}`;
    localStorage.setItem(preference, JSON.stringify({ repository: "acme/other" }));
    let finishFirstRead!: (value: GitHubProjectBoard) => void;
    api.getGitHubProjectBoard
      .mockReset()
      .mockReturnValueOnce(new Promise<GitHubProjectBoard>((resolve) => (finishFirstRead = resolve)))
      .mockResolvedValueOnce({ ...board, url: secondView.url });
    const wrapper = mount(GitHubProjectsPane, {
      props: { connections: [{ id: "gh", connectionScopeRevision: 1, projects: [firstView, secondView] }] },
    });
    const firstSignal = api.getGitHubProjectBoard.mock.lastCall?.[1] as AbortSignal;
    const navigation = {
      workspaceId: "inbox",
      connectionId: "gh",
      projectId: "p1",
      viewId: "v2",
      repository: "acme/web",
    };
    await wrapper.setProps({
      initialView: navigation,
      connections: [{ id: "gh", connectionScopeRevision: revision, projects: [firstView, secondView] }],
    } as Parameters<typeof wrapper.setProps>[0]);
    await flushPromises();
    expect(firstSignal.aborted).toBe(true);
    expect(api.getGitHubProjectBoard).toHaveBeenCalledTimes(2);
    expect(api.getGitHubProjectBoard).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionId: "gh", projectId: "p1", viewId: "v2" }),
      expect.any(AbortSignal),
    );
    finishFirstRead({ ...board, url: firstView.url, items: [] });
    await flushPromises();
    expect(wrapper.emitted("view-consumed")).toEqual([[navigation]]);
    expect(wrapper.get('button[aria-label="Project repository"]').text()).toBe("acme/web");
    expect(wrapper.findAll(".github-projects__card")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(preference) || "{}")).toMatchObject({ repository: "acme/other" });
    wrapper.unmount();
  },
);

test("keeps the active board when navigation targets a detached project view", async () => {
  const wrapper = await mountBoard();
  const target = { workspaceId: "inbox", connectionId: "gh", projectId: "detached", repository: "acme/foreign" };
  await wrapper.setProps({ initialView: target } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.emitted("view-consumed")).toEqual([[target]]);
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(2);
  expect(wrapper.get('button[aria-label="Project repository"]').text()).toBe("All repositories");
  expect(api.getGitHubProjectBoard).toHaveBeenCalledOnce();
  wrapper.unmount();
});

test("shows current select field labels in a table card detail", async () => {
  const wrapper = await mountBoard({
    ...board,
    layout: "TABLE_LAYOUT",
    fields: [
      { id: "status", name: "Status", options: [{ id: "open", name: "In progress" }] },
      { id: "priority", name: "Priority", options: [{ id: "high", name: "High" }] },
    ],
    items: [{ ...board.items[1], fields: { status: "open", priority: "high" } }],
  });
  await wrapper.get(".github-projects__card").trigger("click");
  expect(wrapper.findAll(".github-projects__card-fields dt").map((label) => label.text())).toEqual([
    "Status",
    "Priority",
  ]);
  expect(wrapper.findAll(".github-projects__card-fields dd").map((label) => label.text())).toEqual([
    "In progress",
    "High",
  ]);
  wrapper.unmount();
});

test.each([false, true, undefined])(
  "shows a read-only hint only when GitHub reports it (%s)",
  async (viewerCanUpdate) => {
    const wrapper = await mountBoard({ ...board, viewerCanUpdate });
    expect(wrapper.text().includes("read-only access")).toBe(viewerCanUpdate === false);
    await wrapper.findAll(".github-projects__card")[1].trigger("click");
    expect(wrapper.get(".github-projects__preview").text()).toContain("Draft proposal");
    wrapper.unmount();
  },
);

test("requires a confirmation before changing a project card status", async () => {
  const wrapper = await mountBoard({
    ...board,
    viewerCanUpdate: true,
    fields: [
      {
        id: "status",
        name: "Status",
        options: [
          { id: "open", name: "Open" },
          { id: "done", name: "Done" },
        ],
      },
    ],
    items: [{ ...board.items[1], contentId: "draft-content", fields: { status: "open" } }],
  });
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  const chooseDone = async () => {
    await button("Change status")?.trigger("click");
    await wrapper.get('button[aria-label="New project field value"]').trigger("click");
    const option = [
      ...document.querySelectorAll('[role="listbox"][aria-label="New project field value"] [role="option"]'),
    ].find((candidate) => candidate.textContent?.trim() === "Done");
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
  };

  await wrapper.get(".github-projects__card").trigger("click");
  await chooseDone();
  expect(wrapper.get(".github-projects__preview").text()).toContain("Open → Done");
  await button("Cancel")?.trigger("click");
  expect(api.setGitHubProjectCardField).not.toHaveBeenCalled();

  api.setGitHubProjectCardField.mockResolvedValue({ state: "confirmed", optionId: "done" });
  await chooseDone();
  await button("Confirm change")?.trigger("click");
  await flushPromises();
  expect(api.setGitHubProjectCardField).toHaveBeenCalledExactlyOnceWith({
    connectionId: "gh",
    projectId: "p1",
    viewId: undefined,
    itemId: "draft-1",
    expectedItemType: "DRAFT_ISSUE",
    expectedContentId: "draft-content",
    fieldId: "status",
    fieldName: "Status",
    expectedOptionId: "open",
    expectedOptionName: "Open",
    targetOptionId: "done",
    targetOptionName: "Done",
  });
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Done");
  expect(wrapper.text()).toContain("Project field updated.");

  await button("Clear status")?.trigger("click");
  expect(wrapper.get(".github-projects__preview").text()).toContain("Done → Not set");
  await button("Cancel")?.trigger("click");
  expect(api.setGitHubProjectCardField).toHaveBeenCalledOnce();

  api.setGitHubProjectCardField.mockResolvedValue({ state: "confirmed", optionId: null });
  await button("Clear status")?.trigger("click");
  await button("Confirm change")?.trigger("click");
  await flushPromises();
  expect(api.setGitHubProjectCardField).toHaveBeenLastCalledWith(
    expect.objectContaining({
      expectedOptionId: "done",
      expectedOptionName: "Done",
      targetOptionId: null,
      targetOptionName: null,
    }),
  );
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Not set");
  expect(button("Clear status")).toBeUndefined();
  wrapper.unmount();
});

test("keeps the last known card value after an uncertain change without readback", async () => {
  const wrapper = await mountBoard({
    ...board,
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "done", name: "Done" }] }],
    items: [{ ...board.items[1], fields: { status: "done" } }],
  });
  api.setGitHubProjectCardField.mockResolvedValueOnce({ state: "uncertain" });
  await wrapper.get(".github-projects__card").trigger("click");
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  await button("Clear status")!.trigger("click");
  await button("Confirm change")!.trigger("click");
  await flushPromises();
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Done");
  expect(wrapper.text()).toContain("GitHub could not confirm the change.");
  expect(button("Clear status")).toBeUndefined();
  wrapper.unmount();
});

test("an uncertain change is a warning callout, and the card cannot be closed while it is saving", async () => {
  const wrapper = await mountBoard({
    ...board,
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "done", name: "Done" }] }],
    items: [{ ...board.items[1], fields: { status: "done" } }],
  });
  let finish!: (value: unknown) => void;
  api.setGitHubProjectCardField.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await wrapper.get(".github-projects__card").trigger("click");
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  await button("Clear status")!.trigger("click");
  await button("Confirm change")!.trigger("click");
  await flushPromises();
  expect(button("Close card")!.attributes("disabled")).toBeDefined();
  finish({ state: "uncertain" });
  await flushPromises();
  expect(button("Close card")!.attributes("disabled")).toBeUndefined();
  expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toContain(
    "GitHub could not confirm the change.",
  );
  wrapper.unmount();
});

test.each([true, false])(
  "dragging a card opens confirmation only on a writable board (%s)",
  async (viewerCanUpdate) => {
    const wrapper = await mountBoard({
      ...board,
      viewerCanUpdate,
      nextCursor: "page-2",
      fields: [
        {
          id: "status",
          name: "Status",
          options: [
            { id: "open", name: "Open" },
            { id: "done", name: "Done" },
          ],
        },
      ],
      items: [{ ...board.items[1], fields: { status: "open" } }],
    });
    const column = (name: string) =>
      wrapper.findAll(".github-projects__columns section").find((section) => section.get("h3").text() === name)!;
    const card = column("Open").get(".github-projects__card");
    expect(card.attributes("draggable")).toBe(String(viewerCanUpdate));

    await card.trigger("dragstart");
    await column("No status").trigger("drop");
    expect(wrapper.find(".github-projects__preview").exists()).toBe(false);

    await card.trigger("dragstart");
    await column("Done").trigger("dragover");
    expect(column("Done").classes().includes("github-projects__drop-target")).toBe(viewerCanUpdate);
    await column("Done").trigger("drop");
    expect(api.setGitHubProjectCardField).not.toHaveBeenCalled();
    expect(column("Open").find(".github-projects__card").exists()).toBe(true);
    if (viewerCanUpdate) {
      expect(wrapper.get(".github-projects__preview").text()).toContain("Open → Done");
      const confirm = wrapper.findAll("button").find((button) => button.text() === "Confirm change");
      expect(confirm).toBeDefined();
      let finishWrite!: () => void;
      api.setGitHubProjectCardField.mockReturnValue(
        new Promise((resolve) => {
          finishWrite = () => resolve({ state: "confirmed", optionId: "done" });
        }),
      );
      await confirm?.trigger("click");
      for (const label of ["Refresh", "Load more cards"]) {
        const button = wrapper.findAll("button").find((candidate) => candidate.text() === label);
        expect(button?.attributes("disabled")).toBeDefined();
        await button?.trigger("click");
      }
      expect(api.getGitHubProjectBoard).toHaveBeenCalledOnce();
      finishWrite();
      await flushPromises();
      expect(api.setGitHubProjectCardField).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          itemId: "draft-1",
          fieldId: "status",
          expectedOptionId: "open",
          targetOptionId: "done",
        }),
      );
      expect(column("Done").find(".github-projects__card").exists()).toBe(true);
    } else {
      expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
    }
    wrapper.unmount();
  },
);

test("waits for a card page before submitting a field change", async () => {
  const wrapper = await mountBoard({
    ...board,
    nextCursor: "page-2",
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
    items: [{ ...board.items[1], fields: { status: "open" } }],
  });
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  await wrapper.get(".github-projects__card").trigger("click");
  await button("Clear status")?.trigger("click");
  let finishPage!: () => void;
  api.getGitHubProjectBoard.mockReturnValue(
    new Promise((resolve) => {
      finishPage = () =>
        resolve({
          ...board,
          nextCursor: null,
          viewerCanUpdate: true,
          fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
          items: [],
        });
    }),
  );
  await button("Load more cards")?.trigger("click");
  const confirm = button("Confirm change");
  expect(confirm?.attributes("disabled")).toBeDefined();
  await confirm?.trigger("click");
  expect(api.setGitHubProjectCardField).not.toHaveBeenCalled();
  expect(wrapper.get(".github-projects__card").attributes("draggable")).toBe("false");

  finishPage();
  await flushPromises();
  expect(wrapper.get(".github-projects__card").attributes("draggable")).toBe("true");
  wrapper.unmount();
});

test("clears a pending Projects card drop when the connection revision changes", async () => {
  const writableBoard = {
    ...board,
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "done", name: "Done" }] }],
    items: [board.items[1]],
  };
  const wrapper = await mountBoard(writableBoard);
  const targetColumn = () =>
    wrapper.findAll(".github-projects__columns section").find((section) => section.get("h3").text() === "Done")!;
  await wrapper.get(".github-projects__card").trigger("dragstart");
  await targetColumn().trigger("dragover");
  expect(targetColumn().classes()).toContain("github-projects__drop-target");
  await wrapper.setProps({
    connections: [
      {
        id: "gh",
        connectionScopeRevision: 2,
        projects: [{ projectId: "p1", title: board.title, url: board.url, accountId: "a" }],
      },
    ],
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(targetColumn().classes()).not.toContain("github-projects__drop-target");
  await targetColumn().trigger("drop");
  expect(wrapper.find(".github-projects__preview").exists()).toBe(false);
  expect(api.setGitHubProjectCardField).not.toHaveBeenCalled();
  wrapper.unmount();
});

test.each([undefined, true])("preserves read-only permission when a later page reports %s", async (pagePermission) => {
  const wrapper = await mountBoard({
    ...board,
    viewerCanUpdate: true,
    nextCursor: "page-2",
    fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
    items: [{ ...board.items[1], fields: { status: "open" } }],
  });
  api.setGitHubProjectCardField.mockResolvedValue({
    state: "rejected",
    optionId: "open",
    viewerCanUpdate: false,
  });
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  await wrapper.get(".github-projects__card").trigger("click");
  await button("Clear status")?.trigger("click");
  await button("Confirm change")?.trigger("click");
  await flushPromises();

  expect(wrapper.text()).toContain("GitHub reports read-only access");
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Open");
  expect(button("Change status")).toBeUndefined();
  expect(wrapper.get(".github-projects__card").attributes("draggable")).toBe("false");

  api.getGitHubProjectBoard.mockResolvedValue({ ...board, items: [], viewerCanUpdate: pagePermission });
  await button("Load more cards")?.trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("This GitHub account has read-only access");
  expect(button("Change status")).toBeUndefined();
  wrapper.unmount();
});

test("uses a write result on its original card when another card has been opened", async () => {
  const wrapper = await mountBoard({
    ...board,
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
    items: [
      { ...board.items[1], fields: { status: "open" } },
      { ...board.items[1], id: "draft-2", title: "Another card", fields: { status: "open" } },
    ],
  });
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
  await wrapper.findAll(".github-projects__card")[0].trigger("click");
  await button("Clear status")?.trigger("click");

  let finishWrite!: () => void;
  api.setGitHubProjectCardField.mockReturnValue(
    new Promise((resolve) => {
      finishWrite = () => resolve({ state: "confirmed", optionId: null });
    }),
  );
  await button("Confirm change")?.trigger("click");
  await wrapper.findAll(".github-projects__card")[1].trigger("click");
  finishWrite();
  await flushPromises();

  expect(wrapper.get(".github-projects__preview h3").text()).toBe("Another card");
  expect(wrapper.get(".github-projects__card-fields dd").text()).toBe("Open");
  expect(wrapper.text()).not.toContain("Project field updated.");
  const emptyColumn = wrapper
    .findAll(".github-projects__columns section")
    .find((section) => section.get("h3").text() === "No status");
  expect(emptyColumn?.get(".github-projects__card strong").text()).toBe("Draft");
  wrapper.unmount();
});

test("loads an unrelated project while a card write is still pending", async () => {
  const firstView = { projectId: "p1", title: board.title, url: board.url, accountId: "a" };
  const siblingView = { ...firstView, viewId: "v2", url: `${board.url}/views/2` };
  const otherProject = { ...firstView, projectId: "p2", url: `${board.url}0` };
  const writableBoard = {
    ...board,
    viewerCanUpdate: true,
    fields: [{ id: "status", name: "Status", options: [{ id: "open", name: "Open" }] }],
    items: [{ ...board.items[1], fields: { status: "open" } }],
  };
  api.getGitHubProjectBoard.mockReset().mockResolvedValueOnce(writableBoard);
  let finishWrite!: () => void;
  api.setGitHubProjectCardField.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      finishWrite = () => resolve({ state: "confirmed", optionId: null });
    }),
  );
  const wrapper = mount(GitHubProjectsPane, {
    props: { connections: [{ id: "gh", projects: [firstView, siblingView, otherProject] }] },
  });
  await flushPromises();
  await wrapper.get(".github-projects__card").trigger("click");
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label)!;
  await button("Clear status").trigger("click");
  await button("Confirm change").trigger("click");
  const navigation = { workspaceId: "inbox", connectionId: "gh", repository: "" };
  await wrapper.setProps({
    initialView: { ...navigation, projectId: "p1", viewId: "v2" },
  } as Parameters<typeof wrapper.setProps>[0]);
  expect(api.getGitHubProjectBoard).toHaveBeenCalledOnce();

  api.getGitHubProjectBoard.mockResolvedValueOnce({
    ...board,
    url: otherProject.url,
    items: [{ ...board.items[1], title: "Other project card" }],
  });
  await wrapper.setProps({
    initialView: { ...navigation, projectId: "p2" },
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(wrapper.get(".github-projects__card").text()).toContain("Other project card");
  finishWrite();
  await flushPromises();
  expect(api.getGitHubProjectBoard).toHaveBeenCalledTimes(2);
  expect(wrapper.get(".github-projects__card").text()).toContain("Other project card");
  wrapper.unmount();
});

test("keeps the active card during a retryable page failure and retries the same cursor", async () => {
  const wrapper = await mountBoard({ ...board, nextCursor: "page-2" });
  api.getGitHubProjectBoard
    .mockRejectedValueOnce(
      new Error(`Error invoking remote method 'github:project-board': Error: ${gitHubProjectPageRetryMessage}`),
    )
    .mockResolvedValueOnce({ ...board, items: [{ ...board.items[1], id: "new", title: "Later card" }] });
  await wrapper.findAll(".github-projects__card")[1].trigger("click");
  const more = () => wrapper.findAll("button").find((button) => button.text() === "Load more cards");
  await more()?.trigger("click");
  await flushPromises();

  expect(wrapper.get('[role="alert"]').text()).toBe(gitHubProjectPageRetryMessage);
  expect(wrapper.get(".github-projects__preview").text()).toContain("Draft proposal");
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(2);
  await more()?.trigger("click");
  await flushPromises();

  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  expect(wrapper.findAll(".github-projects__card")).toHaveLength(3);
  expect(api.getGitHubProjectBoard.mock.calls.map(([request]) => request.cursor)).toEqual([
    undefined,
    "page-2",
    "page-2",
  ]);
  wrapper.unmount();
});
