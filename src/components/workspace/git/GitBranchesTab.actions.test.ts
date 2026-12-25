import { describe, expect, test, vi } from "vitest";
import { reactive } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import GitBranchesTab from "./GitBranchesTab.vue";
import GitChangeTree from "./GitChangeTree.vue";
import GitHistoryFilters from "./GitHistoryFilters.vue";
import {
  registerGitBranchesTabHooks,
  mountTab,
  gitLoadGraph,
  historySelection,
  mockState,
  mountedWrappers,
  gitCheckoutRemoteBranch,
  fakeApi,
  showError,
  createPullRequest,
  openDialog,
  closeDialog,
  addEvent,
  listRemoteBranches,
  updateTopDialogProps,
  gitListBranches,
} from "../../../../test/helpers/GitBranchesTab-harness.js";

vi.mock("../../shared/MonacoDiffPanel.vue", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockMonacoDiffPanel(),
);
vi.mock("../../../stores/app.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockAppStore(),
);
vi.mock("../../../stores/git-ui.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockGitUiStore(),
);
vi.mock("../../../stores/notifications.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockNotificationsStore(),
);
vi.mock("../../../composables/useIsNarrow.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockIsNarrow(),
);

registerGitBranchesTabHooks();

describe("GitBranchesTab branch tree grouping", () => {
  test("full Branches reuses History rows while branch selection still filters its commit query", async () => {
    vi.useFakeTimers();
    const picker = mountTab({
      branchList: {
        current: "main",
        upstream: "origin/main",
        local: [
          { name: "main", isCurrent: true },
          { name: "topic", isCurrent: false },
        ],
        remotes: [],
        defaultBranch: "main",
        defaultRemote: "",
      },
      graph: { commits: [], head: "", refs: {} },
    });
    await flushPromises();
    const commitGraph = picker.findComponent({ name: "GitTreeGraph" });
    expect(commitGraph.props("historyLayout")).toBe(true);
    expect(commitGraph.props("history")).toBe(false);
    gitLoadGraph.mockClear();

    const localSection = picker
      .findAll(".branch-node--section > .branch-node__row")
      .find((row) => row.text().includes("Local"))!;
    await localSection.trigger("click");
    await picker
      .findAll(".branch-node--branch-local > .branch-node__row")
      .find((row) => row.text().includes("topic"))!
      .trigger("click");
    await vi.advanceTimersByTimeAsync(400);
    await flushPromises();

    expect(historySelection.ref).toBe("topic");
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ branch: "topic" }));
    picker.unmount();
    vi.useRealTimers();
  });

  test("pins default, configured base, and exact favorite refs without merging local and remote identities", async () => {
    mockState.historyPreferences = {
      favorites: ["people/alice/topic", "origin/people/alice/topic", "refs/tags/v1.0", "missing/ref"],
      recent: [],
    };
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-important-refs",
        profileId: "profile-a",
        snapshot: { dirty: false, branch: "feature/work" },
        baseBranch: "origin/people/alice/topic",
        remoteNames: ["origin", "upstream"],
        gitUi: {
          branchList: {
            current: "feature/work",
            upstream: "origin/feature/work",
            local: [
              { name: "feature/work", isCurrent: true },
              { name: "main", isCurrent: false },
              { name: "people/alice/topic", isCurrent: false },
              { name: "release/base", isCurrent: false },
            ],
            remotes: [
              { name: "origin/main", remote: "origin", shortName: "main", isDefault: true },
              {
                name: "origin/people/alice/topic",
                remote: "origin",
                shortName: "people/alice/topic",
                isDefault: false,
              },
              { name: "upstream/main", remote: "upstream", shortName: "main", isDefault: true },
            ],
            defaultBranch: "main",
            defaultRemote: "origin",
          },
          graph: { commits: [], head: "", refs: {} },
          selectedCommit: "",
        },
        activeRootPath: "/repo/a",
      },
      attachTo: document.body,
    });
    mountedWrappers.push(picker);
    await flushPromises();

    const importantSection = picker
      .findAll(".branch-node--section")
      .find((section) => section.text().includes("Important"));
    expect(importantSection).toBeTruthy();
    const importantRows = Array.from(importantSection!.element.querySelectorAll(":scope > ul [role=treeitem]"));
    const rowLabels = importantRows.map((row) => row.querySelector(".branch-node__label")?.textContent?.trim());
    expect(rowLabels).toEqual(["origin/main", "origin/people/alice/topic", "people/alice/topic"]);
    expect(importantRows[0].textContent).toContain("default");
    expect(importantRows[1].textContent).toContain("base");
    expect(
      importantRows.filter((row) => row.querySelector(".branch-node__label")?.textContent?.trim() === "origin/main"),
    ).toHaveLength(1);
    const importantRemote = picker
      .findAll(".branch-node--branch-remote > .branch-node__row")
      .find((row) => row.text().includes("origin/people/alice/topic"));
    expect(importantRemote).toBeTruthy();
    await importantRemote!.trigger("dblclick");
    await flushPromises();
    expect(gitCheckoutRemoteBranch).toHaveBeenCalledWith("ws-important-refs", "origin/people/alice/topic");
    expect(
      picker
        .findAll(".branch-node--section > .branch-node__row")
        .find((row) => row.text().includes("Remote · origin"))
        ?.attributes("aria-expanded"),
    ).toBe("false");

    await picker.setProps({ baseBranch: "release/base" } as never);
    await flushPromises();
    const dynamicBaseRow = picker.findAll(".branch-node__label").find((label) => label.text() === "release/base");
    expect(dynamicBaseRow).toBeTruthy();
    expect(dynamicBaseRow!.element.parentElement?.textContent).toContain("base");
    await picker.setProps({ baseBranch: "not/a-real-branch" } as never);
    await flushPromises();
    expect(picker.findAll(".branch-node__label").map((label) => label.text())).not.toContain("not/a-real-branch");

    const remoteChip = picker.findAll(".git-branches__chips button").find((button) => button.text() === "Remote")!;
    await remoteChip.trigger("click");
    await flushPromises();
    const visibleImportantRows = picker
      .findAll(".branch-node--section")
      .find((section) => section.text().includes("Important"))!
      .findAll(":scope > ul [role=treeitem]");
    expect(visibleImportantRows.map((row) => row.find(".branch-node__label").text())).toEqual(["people/alice/topic"]);
    await picker
      .findAll(".git-branches__chips button")
      .find((button) => button.text() === "Remote")!
      .trigger("click");
    await flushPromises();

    await picker.get('input[aria-label="Filter branches and commits"]').setValue("alice");
    await flushPromises();
    expect(picker.findAll(".branch-node__label").map((label) => label.text())).toContain("origin/people/alice/topic");
    expect(
      picker
        .findAll(".branch-node--section > .branch-node__row")
        .find((row) => row.text().includes("Remote · origin"))
        ?.attributes("aria-expanded"),
    ).toBe("true");
    expect(
      picker
        .findAll(".branch-node--folder > .branch-node__row")
        .find((row) => row.text().includes("people"))
        ?.attributes("aria-expanded"),
    ).toBe("true");
    await picker.get('input[aria-label="Filter branches and commits"]').setValue("");
    await flushPromises();
    expect(
      picker
        .findAll(".branch-node--section > .branch-node__row")
        .find((row) => row.text().includes("Remote · origin"))
        ?.attributes("aria-expanded"),
    ).toBe("false");
  });

  test("scopes saved expansion across root and profile changes", async () => {
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "same-workspace",
        profileId: "profile-one",
        snapshot: { dirty: false, branch: "main" },
        activeRootPath: "/repo/one",
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
        },
      },
    });
    mountedWrappers.push(wrapper);
    const branchTree = () => wrapper.findComponent({ name: "BranchTreePane" });
    const localRow = () =>
      branchTree()
        .findAll(".branch-node--section > .branch-node__row")
        .find((row) => row.text().includes("Local"))!;
    const keyOne = branchTree().props("stateKey") as string;
    const keyRootTwo = keyOne.replace("%2Frepo%2Fone", "%2Frepo%2Ftwo");
    const keyProfileTwo = keyOne.replace("profile-one", "profile-two");
    localStorage.removeItem(keyOne);
    localStorage.removeItem(keyRootTwo);
    localStorage.removeItem(keyProfileTwo);
    await localRow().trigger("click");
    expect(localRow().attributes("aria-expanded")).toBe("true");

    await wrapper.setProps({ activeRootPath: "/repo/two" } as never);
    expect(branchTree().props("stateKey")).toContain("%2Frepo%2Ftwo");
    expect(localRow().attributes("aria-expanded")).toBe("false");
    await localRow().trigger("click");

    await wrapper.setProps({ activeRootPath: "/repo/one" } as never);
    expect(localRow().attributes("aria-expanded")).toBe("true");
    await wrapper.setProps({ profileId: "profile-two" } as never);
    expect(branchTree().props("stateKey")).toContain("profile-two");
    expect(localRow().attributes("aria-expanded")).toBe("false");
    await wrapper.setProps({ profileId: "profile-one" } as never);
    expect(localRow().attributes("aria-expanded")).toBe("true");
    localStorage.removeItem(keyOne);
    localStorage.removeItem(keyRootTwo);
    localStorage.removeItem(keyProfileTwo);
  });
});

/**
 * Category A (code-review batch, 2026-07): loadCommitFiles used to swallow
 * a failed fileCommitFiles call into an empty `commitFiles` array, which is
 * indistinguishable from "this commit genuinely touched zero files."
 */
describe("GitBranchesTab — loadCommitFiles surfaces a load failure", () => {
  test("a rejected fileCommitFiles call shows a distinct error, not the empty-changes message", async () => {
    fakeApi.fileCommitFiles = vi.fn().mockRejectedValue(new Error("git show failed: bad object"));
    const wrapper = mountTab({ selectedCommit: "abc1234" });
    await flushPromises();

    const placeholder = wrapper.find(".git-branches__commit-files .git-branches__placeholder");
    expect(placeholder.exists()).toBe(true);
    expect(placeholder.text()).toContain("git show failed: bad object");
    // The GitChangeTree (which would render "No local changes." for a
    // genuinely empty list) must not be the thing rendered on failure.
    expect(wrapper.findComponent(GitChangeTree).exists()).toBe(false);
  });

  test("a successful load renders the files and never shows the empty/error placeholder", async () => {
    fakeApi.fileCommitFiles = vi.fn().mockResolvedValue({ files: [{ path: "src/foo.ts", code: "M" }] });
    const wrapper = mountTab({ selectedCommit: "def5678" });
    await flushPromises();

    expect(wrapper.find(".git-branches__commit-files .git-branches__placeholder").exists()).toBe(false);
    expect(wrapper.findComponent(GitChangeTree).exists()).toBe(true);
  });

  test("reloads commit files when the repository root changes but the selected hash is the same", async () => {
    let finishA!: (result: { files: Array<{ path: string; code: string }> }) => void;
    fakeApi.fileCommitFiles = vi.fn(({ rootPath }: { rootPath: string }) =>
      rootPath === "/repo"
        ? new Promise<{ files: Array<{ path: string; code: string }> }>((resolve) => (finishA = resolve))
        : Promise.resolve({ files: [{ path: "from-b.ts", code: "M" }] }),
    );
    const wrapper = mountTab({ selectedCommit: "same-sha" });
    await vi.waitFor(() => expect(fakeApi.fileCommitFiles).toHaveBeenCalledTimes(1));

    await wrapper.setProps({ activeRootPath: "/repo-b" } as never);
    await flushPromises();
    expect(fakeApi.fileCommitFiles).toHaveBeenNthCalledWith(1, { rootPath: "/repo", hash: "same-sha" });
    expect(fakeApi.fileCommitFiles).toHaveBeenNthCalledWith(2, { rootPath: "/repo-b", hash: "same-sha" });
    finishA({ files: [{ path: "from-a.ts", code: "M" }] });
    await flushPromises();
    expect(wrapper.text()).toContain("from-b.ts");
    expect(wrapper.text()).not.toContain("from-a.ts");
  });
});

/**
 * Category B (code-review batch, 2026-07): copyToClipboard did
 * `navigator.clipboard.writeText(...).catch(() => {})` (best-effort, no
 * feedback) — a failed copy was invisible.
 */
describe("GitBranchesTab — copyToClipboard surfaces a failure notification", () => {
  test("copying the absolute path when the clipboard write rejects shows an error toast", async () => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("clipboard blocked")) },
      configurable: true,
    });
    fakeApi.fileCommitFiles = vi.fn().mockResolvedValue({ files: [{ path: "src/foo.ts", code: "M" }] });
    const wrapper = mountTab({ selectedCommit: "abc1234" });
    await flushPromises();

    const tree = wrapper.findComponent(GitChangeTree);
    expect(tree.exists()).toBe(true);
    tree.vm.$emit("context-menu", { path: "src/foo.ts", name: "foo.ts", kind: "file", x: 10, y: 10 });
    await flushPromises();

    const copyAbsBtn = Array.from(document.body.querySelectorAll(".context-menu__item")).find((el) =>
      el.textContent?.includes("Copy absolute path"),
    ) as HTMLButtonElement;
    expect(copyAbsBtn).toBeTruthy();
    copyAbsBtn.click();
    await flushPromises();

    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError.mock.calls[0][0]).toBe("Copy failed");
    expect(showError.mock.calls[0][1]).toMatchObject({ message: "clipboard blocked" });
  });
});

/**
 * §5.4(d): the CreatePullRequestDialog's onSubmit handler now goes through
 * the same submitPullRequest() helper as GitPullRequestTab's inline form —
 * this pins that both success (close + toast) and failure (throw, dialog
 * stays open) behave the way CreatePullRequestDialog's own try/catch expects.
 */
describe("GitBranchesTab — create-pr dialog submission (shared submitPullRequest)", () => {
  function mountForPrDialog(gitUi: Record<string, unknown>) {
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false, branch: "feature/x" },
        gitUi,
        activeRootPath: "/repo",
        reviewProvider: "azure-devops",
        reviewConnectionId: "conn-1",
      },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  test("submits via submitPullRequest and closes + toasts on success", async () => {
    const gitUi: Record<string, unknown> = {
      branchList: { current: "feature/x", locals: [], remotes: [], defaultBranch: "", defaultRemote: "" },
      graph: { commits: [], head: "", refs: {} },
      selectedCommit: "",
      remoteBranches: [],
      lastResult: null,
    };
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });

    const wrapper = mountForPrDialog(gitUi);
    await flushPromises();
    const branchTree = wrapper.findComponent({ name: "BranchTreePane" });
    expect(branchTree.exists()).toBe(true);
    branchTree.vm.$emit("create-pr", "feature/x");
    await flushPromises();

    expect(openDialog).toHaveBeenCalledTimes(1);
    const [dialogName, dialogConfig] = openDialog.mock.calls[0];
    expect(dialogName).toBe("CreatePullRequestDialog");

    await dialogConfig.onSubmit({ title: "My PR", description: "", targetBranch: "main", isDraft: false });

    expect(createPullRequest).toHaveBeenCalledWith(
      "ws1",
      "azure-devops",
      expect.objectContaining({ title: "My PR", sourceBranch: "feature/x", targetBranch: "main" }),
    );
    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(addEvent).toHaveBeenCalledTimes(1);
    expect(addEvent.mock.calls[0][0].body).toContain("PR #42 created.");
  });

  test("throws with the backend summary on failure, leaving the dialog open", async () => {
    const gitUi: Record<string, unknown> = {
      branchList: { current: "feature/x", locals: [], remotes: [], defaultBranch: "", defaultRemote: "" },
      graph: { commits: [], head: "", refs: {} },
      selectedCommit: "",
      remoteBranches: [],
      lastResult: null,
    };
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: false, summary: "A pull request already exists for this branch." };
    });

    const wrapper = mountForPrDialog(gitUi);
    await flushPromises();
    const branchTree = wrapper.findComponent({ name: "BranchTreePane" });
    branchTree.vm.$emit("create-pr", "feature/x");
    await flushPromises();

    const [, dialogConfig] = openDialog.mock.calls[0];
    await expect(
      dialogConfig.onSubmit({ title: "My PR", description: "", targetBranch: "main", isDraft: false }),
    ).rejects.toThrow("A pull request already exists for this branch.");

    expect(closeDialog).not.toHaveBeenCalled();
  });

  function prDialogGitUi(local: Record<string, unknown>, remotes: Array<Record<string, unknown>>) {
    return {
      branchList: { current: "main", local: [local], remotes, defaultBranch: "", defaultRemote: "" },
      graph: { commits: [], head: "", refs: {} },
      selectedCommit: "",
      remoteBranches: [],
      lastResult: null,
    };
  }

  test("GitLab: fork targets and branches that arrive after the dialog opened are pushed into it", async () => {
    const gitUi: Record<string, unknown> = {
      ...prDialogGitUi({ name: "feature/x", upstream: "origin/feature/x", ahead: 0 }, [
        { name: "origin/feature/x", remote: "origin", shortName: "feature/x" },
      ]),
      remoteTargetProjects: [],
      remoteBranchesLoading: true,
    };
    listRemoteBranches.mockImplementation(async () => {
      await Promise.resolve(); // the real load is a network round trip: it lands after the dialog opened
      gitUi.remoteBranches = ["origin/main"];
      gitUi.remoteTargetProjects = [
        { id: "7", label: "me/fork" },
        { id: "3", label: "upstream/proj" },
      ];
      gitUi.remoteBranchesLoading = false;
    });
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false, branch: "feature/x" },
        gitUi,
        activeRootPath: "/repo",
        reviewProvider: "gitlab",
        reviewConnectionId: "gl-1",
      },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();

    expect(openDialog).toHaveBeenCalledWith(
      "CreatePullRequestDialog",
      expect.objectContaining({ provider: "gitlab", targetProjects: [] }),
    );
    expect(listRemoteBranches).toHaveBeenCalledWith("ws1", "gitlab");
    expect(updateTopDialogProps).toHaveBeenCalledWith({
      remoteBranches: ["origin/main"],
      loadingBranches: false,
      targetProjects: [
        { id: "7", label: "me/fork" },
        { id: "3", label: "upstream/proj" },
      ],
    });
  });

  test("a failed branch load is a toast, and a replaced dialog is not overwritten", async () => {
    const gitUi: Record<string, unknown> = {
      ...prDialogGitUi({ name: "feature/x", upstream: "origin/feature/x", ahead: 0 }, [
        { name: "origin/feature/x", remote: "origin", shortName: "feature/x" },
      ]),
    };
    listRemoteBranches.mockImplementation(async () => {
      gitUi.remoteBranchesError = "GitLab said no";
    });
    mockState.topDialogName = "ConfirmDialog";
    const wrapper = mountForPrDialog(gitUi);
    await flushPromises();
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();
    expect(updateTopDialogProps).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith("Pull request failed", "GitLab said no", expect.anything());
  });

  test("GitLab wording: toasts and the branch menu say merge request, not PR", async () => {
    const gitUi = prDialogGitUi({ name: "feature/x", upstream: "", ahead: 0 }, []);
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false, branch: "feature/x" },
        gitUi,
        activeRootPath: "/repo",
        reviewProvider: "gitlab",
        reviewConnectionId: "gl-1",
      },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    expect(wrapper.findComponent({ name: "BranchTreePane" }).props("prNoun")).toBe("merge request");
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();
    expect(showError).toHaveBeenCalledWith(
      "Merge request failed",
      expect.stringContaining("so no MR can be opened from it"),
      expect.anything(),
    );
  });

  test("a local branch that is not on the remote asks to publish it instead of opening the dialog", async () => {
    const wrapper = mountForPrDialog(prDialogGitUi({ name: "feature/x", upstream: "", ahead: 0 }, []));
    await flushPromises();
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();

    expect(openDialog).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(
      "Pull request failed",
      expect.stringContaining("Publish feature/x first"),
      expect.anything(),
    );
  });

  test("a published branch with unpushed commits asks to push them first", async () => {
    const wrapper = mountForPrDialog(
      prDialogGitUi({ name: "feature/x", upstream: "origin/feature/x", ahead: 2 }, [
        { name: "origin/feature/x", remote: "origin", shortName: "feature/x" },
      ]),
    );
    await flushPromises();
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();

    expect(openDialog).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(
      "Pull request failed",
      expect.stringContaining("2 commits are not on the remote yet"),
      expect.anything(),
    );
  });

  test("a published, fully pushed branch opens the dialog", async () => {
    const wrapper = mountForPrDialog(
      prDialogGitUi({ name: "feature/x", upstream: "origin/feature/x", ahead: 0 }, [
        { name: "origin/feature/x", remote: "origin", shortName: "feature/x" },
      ]),
    );
    await flushPromises();
    wrapper.findComponent({ name: "BranchTreePane" }).vm.$emit("create-pr", "feature/x");
    await flushPromises();

    expect(openDialog).toHaveBeenCalledWith("CreatePullRequestDialog", expect.anything());
  });

  test("the commit search filters the graph and the header count, and range base reaches the graphs", async () => {
    const mk = (hash: string, subject: string) => ({
      hash,
      shortHash: hash.slice(0, 7),
      parents: [],
      subject,
      author: "Ada Example",
      relativeDate: "today",
      isoDate: "2026-10-21T00:00:00.000Z",
      refs: [],
    });
    const gitUi = reactive({
      branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
      graph: {
        commits: [
          mk("a1".repeat(10), "ABC-1 first"),
          mk("b2".repeat(10), "other work"),
          mk("c3".repeat(10), "ABC-3 third"),
        ],
        head: "a1".repeat(10),
        refs: {},
      },
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-commit-search-count",
        snapshot: { dirty: false, branch: "main" },
        gitUi,
        compactHistory: true,
        baseBranch: "origin/develop",
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    const graph = () => picker.findComponent({ name: "GitTreeGraph" });
    expect(graph().props("commits")).toHaveLength(3);
    expect(picker.get(".git-branches__pane-count").text()).toBe("3 commits");
    expect(picker.get(".git-branches__pane-vs").text()).toBe("vs origin/develop");
    for (const g of picker.findAllComponents({ name: "GitTreeGraph" })) {
      expect(g.props("rangeBase")).toBe("origin/develop");
    }

    await picker.get('[aria-label="Search commits"]').setValue("ABC");
    await flushPromises();
    expect((graph().props("commits") as Array<{ subject: string }>).map((c) => c.subject)).toEqual([
      "ABC-1 first",
      "ABC-3 third",
    ]);
    expect(picker.get(".git-branches__pane-count").text()).toBe("2 of 3");
    for (const g of picker.findAllComponents({ name: "GitTreeGraph" })) {
      expect(g.props("flat")).toBe(true);
      expect(g.props("reachCommits")).toHaveLength(3);
    }

    await picker.get('[aria-label="Search commits"]').setValue("");
    await flushPromises();
    for (const g of picker.findAllComponents({ name: "GitTreeGraph" })) expect(g.props("flat")).toBe(false);
  });

  test("legacy Branches view passes no range base to the graphs", async () => {
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-legacy-range-base",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
        },
        compactHistory: false,
        baseBranch: "develop",
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    for (const g of picker.findAllComponents({ name: "GitTreeGraph" })) expect(g.props("rangeBase")).toBe("");
  });
});

describe("GitBranchesTab history toolbar", () => {
  function mountMode(compactHistory: boolean, snapshot: Record<string, unknown> = {}) {
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-toolbar",
        snapshot: { dirty: false, branch: "main", ...snapshot },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
        },
        activeRootPath: "/repo",
        compactHistory,
      },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  test("history mode has no branch-tree toolbar; legacy mode has it", () => {
    expect(mountMode(true).find(".git-branches__toolbar").exists()).toBe(false);
    expect(mountMode(false).find(".git-branches__toolbar").exists()).toBe(true);
  });

  test("filters live in the History toolbar, or in the commits pane in legacy mode", () => {
    const history = mountMode(true);
    expect(history.get(".git-history-picker").findComponent(GitHistoryFilters).exists()).toBe(true);
    expect(history.get(".git-branches__commits-pane").findComponent(GitHistoryFilters).exists()).toBe(false);
    const legacy = mountMode(false);
    expect(legacy.find(".git-history-picker").exists()).toBe(false);
    expect(legacy.get(".git-branches__commits-pane").findComponent(GitHistoryFilters).exists()).toBe(true);
  });

  test("Clear filters shows only with an active filter, search or ref and resets the search", async () => {
    const picker = mountMode(true);
    const clearButton = () => picker.findAll("button").find((b) => b.text() === "Clear filters");
    expect(clearButton()).toBeUndefined();
    await picker.get('input[aria-label="Search commits"]').setValue("fix");
    expect(clearButton()).toBeDefined();
    await clearButton()!.trigger("click");
    expect(historySelection.commitSearch).toBe("");
    expect(clearButton()).toBeUndefined();
    historySelection.ref = "main";
    await flushPromises();
    expect(clearButton()).toBeDefined();
    await clearButton()!.trigger("click");
    expect(historySelection.ref).toBe("");
    historySelection.topoOrder = true;
    await flushPromises();
    expect(clearButton()).toBeDefined();
    await clearButton()!.trigger("click");
    expect(historySelection.topoOrder).toBe(false);
  });

  test("neither History nor Branches adds a duplicate Refresh button to its toolbar", () => {
    expect(
      mountMode(true)
        .findAll("button")
        .some((b) => b.text() === "Refresh"),
    ).toBe(false);
    expect(
      mountMode(false)
        .findAll("button")
        .some((b) => b.text() === "Refresh"),
    ).toBe(false);
  });

  test("bumping the refresh token force-reloads branches and the graph", async () => {
    vi.useFakeTimers();
    const gitUi = reactive({
      branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
      graph: { commits: [], head: "", refs: {} },
      historyRefreshToken: 0,
    });
    const picker = mount(GitBranchesTab, {
      props: { workspaceId: "ws-token", snapshot: { dirty: false, branch: "main" }, gitUi, compactHistory: true },
    });
    mountedWrappers.push(picker);
    await vi.advanceTimersByTimeAsync(500);
    gitLoadGraph.mockClear();
    gitUi.historyRefreshToken = 1;
    await vi.advanceTimersByTimeAsync(500);
    expect(gitListBranches).toHaveBeenCalledWith("ws-token", { force: true });
    expect(gitLoadGraph).toHaveBeenCalledWith("ws-token", expect.objectContaining({ force: true }));
    vi.useRealTimers();
  });

  test("HEAD is a valid selection: no notice, selection kept, graph queried with HEAD", async () => {
    vi.useFakeTimers();
    Object.assign(historySelection, { ref: "HEAD", commitSearch: "" });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-head-valid",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
          tags: [{ name: "v1" }],
          branchesLoading: false,
          tagsLoading: false,
        },
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await vi.advanceTimersByTimeAsync(500);
    expect(picker.find(".git-history-picker__notice").exists()).toBe(false);
    expect(historySelection.ref).toBe("HEAD");
    expect(gitLoadGraph).toHaveBeenCalledWith("ws-head-valid", expect.objectContaining({ branch: "HEAD" }));
    vi.useRealTimers();
  });

  test("a missing-ref notice is a slim status line that can be dismissed", async () => {
    Object.assign(historySelection, { ref: "gone", commitSearch: "" });
    const gitUi = reactive({
      branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
      graph: { commits: [], head: "", refs: {} },
      tags: [] as Array<{ name: string }>,
      branchesLoading: false,
      tagsLoading: false,
    });
    const picker = mount(GitBranchesTab, {
      props: { workspaceId: "ws-notice", snapshot: { dirty: false, branch: "main" }, gitUi, compactHistory: true },
    });
    mountedWrappers.push(picker);
    gitUi.tags = [{ name: "t" }];
    await flushPromises();
    const notice = picker.get(".git-history-picker__notice");
    expect(notice.classes()).not.toContain("git-branches__placeholder");
    expect(notice.text()).toContain("no longer available");
    await notice.get('[aria-label="Dismiss notice"]').trigger("click");
    expect(picker.find(".git-history-picker__notice").exists()).toBe(false);
  });

  test("Last fetch sits in the status line, not the toolbar", () => {
    const picker = mountMode(true, { lastFetchAt: "2026-03-01T10:00:00Z" });
    expect(picker.get(".git-branches__pane-head").text()).toContain("Last fetch:");
    expect(picker.get(".git-history-picker").text()).not.toContain("Last fetch");
    expect(picker.get(".git-history-picker").text()).not.toContain("Working branch");
  });
});

describe("GitBranchesTab graph start", () => {
  test("starts the graph once on mount from the snapshot branch, without waiting for branches", async () => {
    mountTab({ branchList: undefined, graph: undefined, graphLoading: true });
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenCalledTimes(1);
    expect(gitLoadGraph).toHaveBeenCalledWith("ws1", expect.objectContaining({ branch: "main" }));
    expect(historySelection.ref).toBe("main");
  });

  test("does not start twice when branches resolve afterwards", async () => {
    const wrapper = mountTab({ branchList: undefined, graph: undefined, graphLoading: true });
    await flushPromises();
    await wrapper.setProps({
      gitUi: { branchList: { current: "main", locals: [], remotes: [] }, graph: undefined, graphLoading: true },
    } as never);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenCalledTimes(1);
  });

  test("shows a spinner, not 'No commits found.', before the first graph request", async () => {
    const wrapper = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false },
        gitUi: { branchList: undefined, graph: undefined, selectedCommit: "" },
        activeRootPath: "/repo",
      },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);
    expect(gitLoadGraph).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain("No commits found.");
    expect(wrapper.find(".git-tree__placeholder .spinner").exists()).toBe(true);
  });

  test("shows the background-load spinner in the commits pane header", async () => {
    const wrapper = mountTab({ graphLoadingMore: true });
    await flushPromises();
    expect(wrapper.find('.git-branches__pane-more[title="Loading more commits…"]').exists()).toBe(true);
  });
});
