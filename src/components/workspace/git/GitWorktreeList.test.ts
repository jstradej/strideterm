import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import type { StatePayload } from "../../../../electron/shared/types/state.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { createRemoteTransport } from "../../../transport.js";
import GitWorktreeList from "./GitWorktreeList.vue";

function makeSnapshot(siblings: Array<Record<string, unknown>>) {
  return {
    siblingWorktrees: siblings,
    isMainWorktree: true,
    remotes: { origin: "url" },
  };
}

function mountList(props: Record<string, unknown> = {}, api?: Record<string, unknown>, teleport = true) {
  setActivePinia(createPinia());
  if (api) vi.spyOn(useAppStore(), "getApi").mockReturnValue(api as never);
  return mount(GitWorktreeList, {
    // The row menu is teleported to <body>.
    global: { stubs: { teleport } },
    props: {
      snapshot: makeSnapshot([
        { path: "/wt/main", branch: "main", isMainWorktree: true, isCurrent: false, lastActivityMs: 1_000 },
        { path: "/wt/old", branch: "old", isMainWorktree: false, isCurrent: false, lastActivityMs: 2_000 },
        { path: "/wt/active", branch: "active", isMainWorktree: false, isCurrent: true, lastActivityMs: 5_000 },
        { path: "/wt/recent", branch: "recent", isMainWorktree: false, isCurrent: false, lastActivityMs: 9_999 },
      ]),
      workspaces: [],
      workspaceId: "ws-1",
      gitUi: { busyAction: "" },
      pushRemote: "origin",
      ...props,
    },
  });
}

type Wrapper = ReturnType<typeof mountList>;
const buttons = (wrapper: Wrapper, text: string) =>
  wrapper.findAll("button").filter((button) => button.text() === text);
const openMenu = async (wrapper: Wrapper, branch: string) => {
  await wrapper.get(`[aria-label="More actions for ${branch}"]`).trigger("click");
  await flushPromises();
  return wrapper.findAll('[role="menuitem"]');
};
// The teleport stub re-creates the menu on a re-render, so look an item up again after clicking it.
const shownItem = (wrapper: Wrapper, text: string) =>
  wrapper.findAll('[role="menuitem"]').some((entry) => entry.text() === text);
const item = async (wrapper: Wrapper, branch: string, text: string) =>
  (await openMenu(wrapper, branch)).find((entry) => entry.text() === text);

describe("GitWorktreeList terminals", () => {
  const path = "/work/feature & test/změna";

  async function mountActiveList(workspaceId = "ws-1") {
    const wrapper = mountList({
      workspaceId,
      snapshot: makeSnapshot([
        { path: "/work/main", branch: "main", isCurrent: true },
        { path, branch: "feature" },
        { path: "/work/gone", prunable: true },
        { path: "/work/bare", bare: true },
      ]),
    });
    const app = useAppStore();
    const workspace = { id: "ws-1", kind: "terminal", cwd: "/work/main", panels: [] };
    app.payload = {
      appState: { workspaces: [workspace], activeWorkspaceId: workspace.id },
      workspace: { workspace, sessions: [] },
    } as unknown as StatePayload;
    await flushPromises();
    const actions = () => wrapper.findAll("button").filter((button) => button.text() === "Open terminal");
    return { wrapper, app, actions };
  }

  test("opens the clicked checkout in the active workspace without a linked workspace", async () => {
    const { wrapper, app, actions } = await mountActiveList();
    const open = vi.spyOn(app, "quickAddTab").mockResolvedValue(undefined);
    expect(actions()).toHaveLength(2);
    await actions()[0].trigger("click");
    expect(open).toHaveBeenCalledExactlyOnceWith(path);
    wrapper.unmount();
  });

  test("offers the main checkout a terminal from its menu, which has no button for it", async () => {
    const wrapper = mountList({
      workspaceId: "ws-1",
      snapshot: makeSnapshot([
        { path: "/work/main", branch: "main", isMainWorktree: true },
        { path, branch: "feature", isCurrent: true },
      ]),
    });
    const app = useAppStore();
    const workspace = { id: "ws-1", kind: "terminal", cwd: path, panels: [] };
    app.payload = {
      appState: { workspaces: [workspace], activeWorkspaceId: workspace.id },
      workspace: { workspace, sessions: [] },
    } as unknown as StatePayload;
    await flushPromises();
    const open = vi.spyOn(app, "quickAddTab").mockResolvedValue(undefined);

    await (await item(wrapper, "main", "Open terminal"))!.trigger("click");

    expect(open).toHaveBeenCalledExactlyOnceWith("/work/main");
    wrapper.unmount();
  });

  test("does not offer to launch a shell on a different workspace", async () => {
    const { wrapper, actions } = await mountActiveList("ws-other");
    expect(actions()).toHaveLength(0);
    wrapper.unmount();
  });

  test("reports a failed terminal launch and allows retry", async () => {
    const { wrapper, app, actions } = await mountActiveList();
    const error = new Error("Save failed");
    vi.spyOn(app, "quickAddTab").mockRejectedValue(error);
    const report = vi.spyOn(useNotificationStore(), "showError");
    await actions()[0].trigger("click");
    await flushPromises();
    expect(report).toHaveBeenCalledWith(expect.any(String), error, { workspaceId: "ws-1" });
    expect(actions()[0].attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });
});

describe("GitWorktreeList rows", () => {
  const names = (wrapper: Wrapper) => wrapper.findAll(".worktree-row__branch").map((name) => name.text());

  test("shows the main checkout in the header and the other rows by last activity", () => {
    const wrapper = mountList();
    expect(wrapper.get(".worktree-rows__main").text()).toContain("main");
    expect(wrapper.findAll(".worktree-row__branch").map((name) => name.text())).toEqual([
      "main",
      "recent",
      "active",
      "old",
    ]);
    expect(wrapper.findAll(".worktree-row")).toHaveLength(3);
    expect(wrapper.findAll(".worktree-row__age").map((age) => age.text())).toHaveLength(3);
    expect(names(wrapper)).not.toContain("/wt/old");
    expect(wrapper.get(".worktree-row__info").attributes("title")).toBe("/wt/main");
  });

  test("marks the current worktree and keeps its Delete disabled", async () => {
    const wrapper = mountList();
    const current = wrapper.get(".worktree-row--current");
    expect(current.text()).toContain("active");
    expect((await item(wrapper, "active", "Delete"))!.attributes("disabled")).toBeDefined();
    expect((await item(wrapper, "old", "Delete"))!.attributes("disabled")).toBeUndefined();
  });

  test("shows the main checkout's changes when the list is open from another worktree", async () => {
    const snapshot = makeSnapshot([
      { path: "/wt/main", branch: "main", isMainWorktree: true, dirtyKnown: false },
      { path: "/wt/old", branch: "old", isCurrent: true },
    ]);
    const wrapper = mountList(
      { snapshot },
      { gitWorktreeStatuses: vi.fn().mockResolvedValue({ targetBranch: "main", mainDirtyCount: 4, rows: [] }) },
    );
    await flushPromises();
    expect(wrapper.get(".worktree-rows__main").text()).toContain("4 dirty");
  });

  test("never offers Delete for the main checkout", async () => {
    expect(await item(mountList(), "main", "Delete")).toBeUndefined();
  });

  test("asks to remove a worktree and keeps the earlier merged flag without a status", async () => {
    const wrapper = mountList({
      snapshot: makeSnapshot([{ path: "/wt/old", branch: "old", branchMerged: true }]),
    });
    const remove = vi.spyOn(useGitUiStore(), "confirmRemoveWorktree");
    await (await item(wrapper, "old", "Delete"))!.trigger("click");
    expect(remove).toHaveBeenCalledWith("ws-1", {
      worktreePath: "/wt/old",
      branch: "old",
      branchMerged: true,
      dirtyCount: 0,
    });
  });

  test("does not call an unscanned worktree clean", () => {
    const wrapper = mountList({
      snapshot: makeSnapshot([
        { path: "/wt/sleeping", branch: "sleeping", dirty: false, dirtyKnown: false, dirtyStale: true },
        { path: "/wt/last-known", branch: "last-known", dirty: true, dirtyKnown: false, dirtyStale: true },
        { path: "/wt/dirty", branch: "dirty", dirty: true, dirtyCount: 3, dirtyKnown: true },
      ]),
    });
    const text = (branch: string) =>
      wrapper
        .findAll(".worktree-row")
        .find((row) => row.get(".worktree-row__branch").text() === branch)!
        .text();
    expect(text("sleeping")).toContain("changes not checked");
    expect(text("sleeping")).not.toContain("clean");
    expect(text("last-known")).toContain("Last known dirty · stale");
    expect(text("dirty")).toContain("3 dirty");
  });

  test("moves focus into the menu and back on Escape, and closes on an outside click", async () => {
    // The real teleport: the stub would re-create the focused item.
    const wrapper = mountList({}, {}, false);
    document.body.appendChild(wrapper.element);
    const menu = () => document.body.querySelector('[role="menu"]');
    const press = async (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      await flushPromises();
    };
    const trigger = wrapper.get('[aria-label="More actions for old"]');
    await trigger.trigger("click");
    await flushPromises();
    const items = [...menu()!.querySelectorAll('[role="menuitem"]')];
    expect(trigger.attributes("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(items[0]);
    await press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    await press("Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger.element);
    await trigger.trigger("click");
    await flushPromises();
    document.body.click();
    await flushPromises();
    expect(menu()).toBeNull();
    wrapper.unmount();
  });
});

describe("GitWorktreeList merge status", () => {
  const row = (branch: string, extra: Record<string, unknown> = {}) => ({
    path: `/wt/${branch}`,
    branch,
    head: "a".repeat(40),
    state: "unmerged",
    ahead: 2,
    behind: 0,
    lastCommitAt: 1_000,
    dirtyCount: 0,
    fastForward: false,
    ...extra,
  });
  const report = {
    targetBranch: "main",
    rows: [
      row("ready", { ahead: 1, fastForward: true }),
      row("behind", { behind: 560, lastCommitAt: 2_000 }),
      row("fresh", { state: "empty", ahead: 0 }),
      row("done", { state: "merged", ahead: 0 }),
      row("picked", { state: "integrated" }),
      row("messy", { state: "merged", ahead: 0, dirtyCount: 4 }),
      row("unread", { state: "merged", ahead: 0, dirtyCount: null }),
      row("", { path: "/wt/loose", state: "unknown", reason: "detached" }),
    ],
  };
  const sibling = (branch: string, extra: Record<string, unknown> = {}) => ({
    path: `/wt/${branch}`,
    branch,
    dirtyKnown: true,
    ...extra,
  });
  const snapshot = {
    ...makeSnapshot([
      sibling("main", { isMainWorktree: true, isCurrent: true }),
      sibling("ready"),
      sibling("behind"),
      sibling("fresh"),
      sibling("done"),
      sibling("picked"),
      sibling("messy", { dirtyKnown: false }),
      sibling("unread", { dirtyKnown: false }),
      { path: "/wt/loose", branch: "detached", detached: true },
    ]),
    stateToken: "one",
  };
  const groups = (wrapper: Wrapper) => wrapper.findAll(".worktree-rows__heading h4").map((head) => head.text());
  const mountStatuses = async (api: Record<string, unknown> = {}, props: Record<string, unknown> = {}) => {
    const wrapper = mountList(
      { snapshot, activeRootPath: "/repo", ...props },
      { gitWorktreeStatuses: vi.fn().mockResolvedValue(report), ...api },
    );
    await flushPromises();
    return wrapper;
  };

  test("groups the rows and summarises what is left", async () => {
    const wrapper = await mountStatuses();
    expect(groups(wrapper)).toEqual(["Not merged 2", "In progress 1", "In main 4", "Unknown 1"]);
    expect(wrapper.text()).toContain("Compared with main");
    // Only "done": "picked" is not an ancestor, "messy" is dirty and "unread" was not checked.
    expect(wrapper.text()).toContain("2 not merged · 1 ready to clean up");
    expect(wrapper.text()).toContain("2 commits not in main · 560 behind");
    expect(wrapper.text()).toContain("1 commit not in main");
    expect(wrapper.text()).toContain("No commits yet");
    expect(wrapper.get('[title^="Clean up skips this worktree"]').text()).toBe("Changes already in main");
    expect(wrapper.text()).toContain("Detached HEAD");
    expect(wrapper.get('[data-group="done"]').text()).toContain("4 dirty");
    expect(wrapper.get('[data-group="unmerged"] .worktree-row__branch').text()).toBe("behind");
  });

  test("does not offer to clean up a branch merged only on the remote", async () => {
    const rows = [row("done", { state: "merged", ahead: 0, inLocalTarget: false })];
    const wrapper = await mountStatuses({
      gitWorktreeStatuses: vi.fn().mockResolvedValue({ targetBranch: "main", rows }),
    });
    expect(wrapper.text()).toContain("0 ready to clean up");
  });

  test("labels a linked worktree on the target branch and does not count it", async () => {
    const onTarget = row("main", { state: "unknown", reason: "target" });
    const wrapper = await mountStatuses(
      { gitWorktreeStatuses: vi.fn().mockResolvedValue({ targetBranch: "main", rows: [onTarget] }) },
      { snapshot: makeSnapshot([sibling("trunk", { isMainWorktree: true }), sibling("main")]) },
    );
    expect(wrapper.get('[data-group="done"]').text()).toContain("Target branch");
    expect(wrapper.text()).toContain("0 ready to clean up");
  });

  test("lists at once and fills the statuses in later", async () => {
    let resolve!: (value: unknown) => void;
    const wrapper = await mountStatuses({
      gitWorktreeStatuses: vi.fn().mockReturnValue(new Promise((done) => (resolve = done))),
    });
    expect(wrapper.findAll(".worktree-row")).toHaveLength(8);
    expect(groups(wrapper)).toEqual([]);
    expect(wrapper.text()).toContain("Checking merge status");
    resolve(report);
    await flushPromises();
    expect(groups(wrapper)).toHaveLength(4);
  });

  test("ignores an outdated response and keeps old statuses while reloading", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const read = vi.fn().mockImplementation(() => new Promise((done) => pending.push(done)));
    const wrapper = await mountStatuses({ gitWorktreeStatuses: read });
    await wrapper.setProps({ snapshot: { ...snapshot, stateToken: "two" } } as never);
    await flushPromises();
    pending[1](report);
    await flushPromises();
    pending[0]({ targetBranch: "stale", rows: [] });
    await flushPromises();
    expect(wrapper.text()).toContain("Compared with main");
    await wrapper.setProps({ snapshot: { ...snapshot, stateToken: "three" } } as never);
    expect(groups(wrapper)).toHaveLength(4);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("reports a failed read and retries", async () => {
    const error = new Error("git broke");
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(report);
    const wrapper = await mountStatuses({ gitWorktreeStatuses: read });
    const notify = vi.spyOn(useNotificationStore(), "showError");
    expect(wrapper.get('[role="alert"]').text()).toContain("git broke");
    expect(wrapper.findAll(".worktree-row")).toHaveLength(8);
    await buttons(wrapper, "Retry")[0].trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(groups(wrapper)).toHaveLength(4);
    read.mockRejectedValue(error);
    await wrapper.setProps({ snapshot: { ...snapshot, stateToken: "two" } } as never);
    await flushPromises();
    expect(notify).toHaveBeenCalledExactlyOnceWith("Could not read worktree merge status", error, {
      workspaceId: "ws-1",
    });
  });

  // The real transport, answered as a host without the route answers, so the error has its real shape.
  const olderHost = () =>
    createRemoteTransport(
      {
        clientId: "peer",
        getToken: () => "",
        setToken: () => {},
        reload: () => {},
        openSocket: () => ({ readyState: 0, send: () => {}, close: () => {}, addEventListener: () => {} }),
        request: async () => ({
          status: 404,
          ok: false,
          headers: { get: () => null },
          text: async () => '{"error":"Not found"}',
          json: async () => ({}),
        }),
      },
      { nativeShell: true },
    ) as unknown as Record<string, unknown>;

  test.each([
    ["has no such method", () => ({})],
    ["has no such route", olderHost],
  ])("shows a plain list when the host %s", async (_label, makeApi) => {
    const api = makeApi();
    const wrapper = mountList({ snapshot }, api);
    const notify = vi.spyOn(useNotificationStore(), "showError");
    await flushPromises();
    expect(wrapper.findAll(".worktree-row")).toHaveLength(8);
    expect(groups(wrapper)).toEqual([]);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  const mergePlan = (extra: Record<string, unknown> = {}) => ({
    targetBranch: "main",
    targetPath: "/wt/main",
    targetHead: "b".repeat(40),
    targetBlocked: "",
    rows: ["ready", "behind"].map((branch) => ({
      ...row(branch, { ahead: 1 }),
      files: ["a.ts"],
      overlap: [],
      merged: false,
      blocked: "",
      ...extra,
    })),
  });
  const cleanupApi = () => ({ gitWorktreeCleanupPlan: vi.fn(), gitWorktreeCleanup: vi.fn() });
  const click = async (wrapper: Wrapper, text: string) => {
    await buttons(wrapper, text)[0].trigger("click");
    await flushPromises();
  };

  test("Merge… opens a check under its row and merges that branch only after the confirm click", async () => {
    const gitWorktreePlan = vi.fn().mockResolvedValue(mergePlan());
    const gitWorktreeIntegrate = vi.fn().mockResolvedValue({ result: { ok: true, summary: "Fast-forwarded." } });
    const wrapper = await mountStatuses(
      { gitWorktreePlan, gitWorktreeIntegrate },
      { workspaces: [{ id: "ws-ready", cwd: "/wt/ready" }] },
    );
    expect(buttons(wrapper, "Merge…")).toHaveLength(1);
    expect(await item(wrapper, "ready", "Open")).toBeDefined();
    await click(wrapper, "Merge…");
    expect(gitWorktreePlan).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      rootPath: "/repo",
      targetBranch: "main",
    });
    expect(buttons(wrapper, "Merge…")[0].attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".worktree-row .worktree-merge").text()).toContain(
      "Fast-forward main to ready: 1 commit, 1 changed file.",
    );
    expect(gitWorktreeIntegrate).not.toHaveBeenCalled();
    await click(wrapper, "Merge into main");
    expect(gitWorktreeIntegrate).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      rootPath: "/repo",
      targetBranch: "main",
      targetHead: "b".repeat(40),
      sources: [{ branch: "ready", head: "a".repeat(40) }],
    });
    expect(wrapper.find(".worktree-merge").exists()).toBe(false);
  });

  test.each([
    ["the row is blocked", mergePlan({ blocked: "Working tree is dirty" }), "Working tree is dirty"],
    ["the target is blocked", { ...mergePlan(), targetBlocked: "Target is dirty" }, "Target is dirty"],
    ["it is already merged", mergePlan({ merged: true }), "ready is already in main."],
    ["the branch is missing", { ...mergePlan(), rows: [] }, "ready is not in the integration plan."],
  ])("offers no merge when %s", async (_label, plan, reason) => {
    const wrapper = await mountStatuses({ gitWorktreePlan: vi.fn().mockResolvedValue(plan) });
    await click(wrapper, "Merge…");
    expect(wrapper.get(".worktree-merge").text()).toContain(reason);
    expect(buttons(wrapper, "Merge into main")).toHaveLength(0);
    await click(wrapper, "Cancel");
    expect(wrapper.find(".worktree-merge").exists()).toBe(false);
  });

  test("keeps a failed merge open with its error after the plan reload", async () => {
    const gitWorktreePlan = vi.fn().mockResolvedValue(mergePlan());
    const gitWorktreeIntegrate = vi.fn().mockRejectedValue(new Error("main moved"));
    const wrapper = await mountStatuses({ gitWorktreePlan, gitWorktreeIntegrate });
    const notify = vi.spyOn(useNotificationStore(), "showError");
    await click(wrapper, "Merge…");
    await click(wrapper, "Merge into main");
    expect(gitWorktreePlan).toHaveBeenCalledTimes(2);
    expect(wrapper.get('.worktree-merge [role="alert"]').text()).toBe("main moved");
    expect(notify).toHaveBeenCalledOnce();
  });

  test("Clean up… loads the review in its group, only where cleanup exists", async () => {
    const remote = await mountStatuses({ gitWorktreePlan: vi.fn() });
    expect(buttons(remote, "Clean up…")).toHaveLength(0);
    const api = cleanupApi();
    api.gitWorktreeCleanupPlan.mockResolvedValue({ targetBranch: "main", token: "t", rows: [] });
    const wrapper = await mountStatuses(api);
    await click(wrapper, "Clean up…");
    expect(wrapper.find('[data-group="done"] .worktree-cleanup').exists()).toBe(true);
    expect(api.gitWorktreeCleanupPlan).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      rootPath: "/repo",
      targetBranch: "main",
    });
    await click(wrapper, "Close");
    expect(wrapper.find(".worktree-cleanup").exists()).toBe(false);
  });

  test("keeps the cleanup results after the group becomes empty", async () => {
    const api = cleanupApi();
    api.gitWorktreeCleanupPlan.mockResolvedValue({
      targetBranch: "main",
      token: "t",
      rows: [{ branch: "done", path: "/wt/done", head: "h", blocked: "", bytes: 1, lastActivityMs: null }],
    });
    api.gitWorktreeCleanup.mockResolvedValue({
      results: [{ branch: "done", removed: true, branchDeleted: false, error: "" }],
    });
    const rows = [row("done", { state: "merged", ahead: 0 })];
    const wrapper = await mountStatuses({
      ...api,
      gitWorktreeStatuses: vi.fn().mockResolvedValue({ targetBranch: "main", rows }),
    });
    await click(wrapper, "Clean up…");
    await click(wrapper, "Review 1 selected");
    await click(wrapper, "Confirm cleanup");
    await wrapper.setProps({
      snapshot: { ...makeSnapshot([sibling("main", { isMainWorktree: true })]), stateToken: "two" },
    } as never);
    await flushPromises();
    expect(groups(wrapper)).toEqual(["In main 0"]);
    expect(wrapper.get('[aria-label="Cleanup results"]').text()).toContain("done: removed");
    expect(buttons(wrapper, "Close")).toHaveLength(1);
  });

  test("keeps only one of merge, cleanup and the several-branch panel open", async () => {
    const api = cleanupApi();
    api.gitWorktreeCleanupPlan.mockResolvedValue({ targetBranch: "main", token: "t", rows: [] });
    const gitWorktreeIntegrate = vi.fn().mockReturnValue(new Promise(() => {}));
    const wrapper = await mountStatuses({
      ...api,
      gitWorktreePlan: vi.fn().mockResolvedValue(mergePlan()),
      gitWorktreeIntegrate,
    });
    const shown = () =>
      [".worktree-merge", ".worktree-cleanup--inline", ".worktree-integrate__body"].map((selector) =>
        wrapper.find(selector).exists(),
      );
    await click(wrapper, "Merge…");
    expect(shown()).toEqual([true, false, false]);
    await click(wrapper, "Clean up…");
    expect(shown()).toEqual([false, true, false]);
    await wrapper.get(".worktree-integrate__toggle").trigger("click");
    await flushPromises();
    expect(shown()).toEqual([false, false, true]);
    await click(wrapper, "Merge…");
    expect(shown()).toEqual([true, false, false]);

    await click(wrapper, "Merge into main");
    for (const button of [
      buttons(wrapper, "Merge…")[0],
      buttons(wrapper, "Clean up…")[0],
      wrapper.get(".worktree-integrate__toggle"),
    ]) {
      expect(button.attributes("disabled")).toBeDefined();
    }
    await wrapper.setProps({ activeRootPath: "/other" } as never);
    await flushPromises();
    expect(shown()).toEqual([false, false, false]);
    expect(buttons(wrapper, "Merge…")[0].attributes("disabled")).toBeUndefined();
  });

  test("shows the dirty count from the report, except for the current worktree", async () => {
    const wrapper = await mountStatuses(
      {
        gitWorktreeStatuses: vi.fn().mockResolvedValue({
          targetBranch: "main",
          rows: [row("here", { dirtyCount: 9 }), row("there", { dirtyCount: 2 }), row("failed", { dirtyCount: null })],
        }),
      },
      {
        snapshot: makeSnapshot([
          sibling("here", { isCurrent: true, dirty: true, dirtyCount: 1 }),
          sibling("there", { dirtyKnown: false }),
          sibling("failed", { dirtyKnown: false }),
        ]),
      },
    );
    const chips = Object.fromEntries(
      wrapper.findAll(".worktree-row").map((item) => [item.get(".worktree-row__branch").text(), item.text()]),
    );
    expect(chips.here).toContain("1 dirty");
    expect(chips.there).toContain("2 dirty");
    expect(chips.failed).toContain("changes not checked");
  });

  test("says nothing about unchecked changes while the report is loading", async () => {
    const wrapper = await mountStatuses(
      { gitWorktreeStatuses: vi.fn().mockReturnValue(new Promise(() => {})) },
      { snapshot: makeSnapshot([sibling("there", { dirtyKnown: false })]) },
    );
    expect(wrapper.text()).not.toContain("changes not checked");
  });

  test("says why a branch cannot be judged, and offers no cleanup for it", async () => {
    const wrapper = await mountStatuses({
      gitWorktreeStatuses: vi.fn().mockResolvedValue({
        targetBranch: "main",
        rows: [
          row("done", { state: "unknown", reason: "undone" }),
          row("picked", { state: "unknown", reason: "no-own-commits" }),
        ],
      }),
    });
    expect(wrapper.text()).toContain("Its commits were undone or rewritten");
    expect(wrapper.text()).toContain("No commits of its own");
    expect(wrapper.text()).toContain("0 ready to clean up");
  });

  test("reads again when the window regains focus and ignores the older answer", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const read = vi.fn().mockImplementation(() => new Promise((done) => pending.push(done)));
    const wrapper = await mountStatuses({ gitWorktreeStatuses: read });
    // A focus while the first read is on its way asks nothing new.
    window.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(1);
    pending[0](report);
    await flushPromises();

    window.dispatchEvent(new Event("focus"));
    await wrapper.setProps({ snapshot: { ...makeSnapshot([sibling("done")]), stateToken: "moved" } } as never);
    await flushPromises();
    pending[2](report);
    pending[1]({ targetBranch: "stale", rows: [] });
    await flushPromises();
    expect(wrapper.text()).toContain("Compared with main");
    wrapper.unmount();
    window.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("offers Merge… by the local target, not by how far behind the branch is", async () => {
    const wrapper = await mountStatuses(
      {
        gitWorktreePlan: vi.fn(),
        gitWorktreeStatuses: vi.fn().mockResolvedValue({
          targetBranch: "main",
          rows: [row("ready", { behind: 0 }), row("behind", { behind: 5, fastForward: true })],
        }),
      },
      { snapshot: makeSnapshot([sibling("main", { isMainWorktree: true }), sibling("ready"), sibling("behind")]) },
    );
    expect(buttons(wrapper, "Merge…")).toHaveLength(1);
    expect(buttons(wrapper, "Merge…")[0].attributes("title")).toContain("behind into main");
  });

  test("hides Clean up… when cleanup would offer nothing", async () => {
    const wrapper = await mountStatuses({
      gitWorktreePlan: vi.fn(),
      gitWorktreeCleanupPlan: vi.fn(),
      gitWorktreeCleanup: vi.fn(),
      gitWorktreeStatuses: vi.fn().mockResolvedValue({
        targetBranch: "main",
        rows: report.rows.filter((item) => item.branch !== "done"),
      }),
    });
    expect(groups(wrapper)).toContain("In main 3");
    expect(buttons(wrapper, "Clean up…")).toHaveLength(0);
  });

  test.each([
    ["done", true, 0],
    ["picked", false, 0],
    // No commits of its own, so none that are not merged.
    ["fresh", true, 0],
    ["messy", true, 4],
    ["unread", true, null],
  ])("tells Delete what removing %s loses", async (branch, branchMerged, dirtyCount) => {
    const wrapper = await mountStatuses();
    const remove = vi.spyOn(useGitUiStore(), "confirmRemoveWorktree");
    await (await item(wrapper, branch, "Delete"))!.trigger("click");
    expect(remove).toHaveBeenCalledWith("ws-1", {
      worktreePath: `/wt/${branch}`,
      branch,
      branchMerged,
      dirtyCount,
    });
  });
});

describe("GitWorktreeList open and push failures", () => {
  const props = { workspaces: [{ id: "ws-old", cwd: "/wt/old" }] };

  test("finds the workspace of a Windows worktree written with other separators", () => {
    const wrapper = mountList({
      snapshot: makeSnapshot([{ path: "C:/Repo/tree/old", branch: "old" }]),
      workspaces: [{ id: "ws-old", cwd: "c:\\repo\\tree\\old" }],
    });
    expect(buttons(wrapper, "Open")).toHaveLength(1);
  });

  test("opens the worktree's workspace from the row", async () => {
    const wrapper = mountList(props);
    const open = vi.spyOn(useAppStore(), "activateWorkspaceInGrid").mockResolvedValue(undefined);
    expect(buttons(wrapper, "Open")).toHaveLength(1);
    await buttons(wrapper, "Open")[0].trigger("click");
    expect(open).toHaveBeenCalledExactlyOnceWith("ws-old");
  });

  test("reports a failed Open", async () => {
    const wrapper = mountList(props);
    const error = new Error("gone");
    vi.spyOn(useAppStore(), "activateWorkspaceInGrid").mockRejectedValue(error);
    const report = vi.spyOn(useNotificationStore(), "showError");
    await buttons(wrapper, "Open")[0].trigger("click");
    await flushPromises();
    expect(report).toHaveBeenCalledWith("Could not open the worktree workspace", error, { workspaceId: "ws-old" });
  });

  test("reports a failed Push", async () => {
    const wrapper = mountList(props);
    const error = new Error("rejected");
    vi.spyOn(useGitUiStore(), "gitPush").mockRejectedValue(error);
    const report = vi.spyOn(useNotificationStore(), "showError");
    await (await item(wrapper, "old", "Push"))!.trigger("click");
    await flushPromises();
    expect(report).toHaveBeenCalledWith("Could not push the worktree branch", error, { workspaceId: "ws-old" });
  });
});

describe("GitWorktreeList push", () => {
  test("offers Push only for a worktree that has a workspace", async () => {
    const wrapper = mountList({ workspaces: [{ id: "ws-old", cwd: "/wt/old" }] });
    const gitPush = vi.spyOn(useGitUiStore(), "gitPush").mockResolvedValue(undefined);
    expect(await item(wrapper, "recent", "Push")).toBeUndefined();
    await (await item(wrapper, "old", "Push"))!.trigger("click");
    expect(gitPush).toHaveBeenCalledExactlyOnceWith("ws-old");
  });
});

describe("GitWorktreeList branch integration", () => {
  const plan = {
    targetBranch: "main",
    targetHead: "target-head",
    targetPath: "/wt/main",
    targetBlocked: "",
    rows: [
      {
        branch: "feature-slow",
        head: "slow-head",
        path: "/wt/slow",
        files: ["z"],
        overlap: [],
        ahead: 4,
        behind: 0,
        blocked: "",
        merged: false,
      },
      {
        branch: "feature-fast",
        head: "fast-head",
        path: "/wt/fast",
        files: ["a", "b"],
        overlap: ["a"],
        ahead: 1,
        behind: 0,
        blocked: "",
        merged: false,
      },
      {
        branch: "blocked",
        head: "blocked-head",
        path: "/wt/blocked",
        files: [],
        overlap: [],
        ahead: 2,
        behind: 0,
        blocked: "Working tree is dirty",
        merged: false,
      },
    ],
  };

  test("refreshes integration and retains cleanup results even when only the target remains", async () => {
    const wrapper = mountList({ activeRootPath: "/repo" });
    const gitWorktreePlan = vi
      .fn()
      .mockResolvedValueOnce(plan)
      .mockResolvedValue({ ...plan, rows: [] });
    const gitWorktreeCleanupPlan = vi.fn().mockResolvedValue({
      ...plan,
      token: "token",
      rows: [{ ...plan.rows[0], merged: true, bytes: 1024, lastActivityMs: null }],
    });
    const gitWorktreeCleanup = vi
      .fn()
      .mockResolvedValue({ results: [{ branch: "feature-slow", removed: true, branchDeleted: false, error: "" }] });
    vi.spyOn(useAppStore(), "getApi").mockReturnValue({
      gitWorktreePlan,
      gitWorktreeCleanupPlan,
      gitWorktreeCleanup,
    } as never);
    await wrapper.get(".worktree-integrate__toggle").trigger("click");
    await flushPromises();
    await wrapper.get(".worktree-cleanup button").trigger("click");
    await flushPromises();
    await wrapper.findAll(".worktree-cleanup button").at(-1)!.trigger("click");
    await wrapper.get(".worktree-cleanup .button--primary").trigger("click");
    await flushPromises();
    expect(gitWorktreePlan).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[aria-label="Cleanup results"]').text()).toContain("feature-slow: removed");
    wrapper.unmount();
  });

  test("loads only after expansion and displays blocked and overlap details", async () => {
    const wrapper = mountList({ activeRootPath: "/repo" });
    const app = useAppStore();
    const gitWorktreePlan = vi.fn().mockResolvedValue(plan);
    vi.spyOn(app, "getApi").mockReturnValue({ gitWorktreePlan } as never);
    expect(gitWorktreePlan).not.toHaveBeenCalled();
    await wrapper.get(".worktree-integrate__toggle").trigger("click");
    await flushPromises();
    expect(gitWorktreePlan).toHaveBeenCalledExactlyOnceWith({ workspaceId: "ws-1", rootPath: "/repo" });
    expect(wrapper.text()).toContain("Working tree is dirty");
    expect(wrapper.text()).toContain("overlapping file: a");
    expect(wrapper.findAll('.worktree-integrate__rows input[type="checkbox"]')).toHaveLength(2);
    wrapper.unmount();
  });

  test("shows partial progress and offers individual cleanup for a clean, integrated sibling", async () => {
    const wrapper = mountList({
      activeRootPath: "/repo",
      snapshot: makeSnapshot([
        { path: "/wt/main", branch: "main", isMainWorktree: true, isCurrent: true },
        { path: "/wt/fast", branch: "feature-fast" },
        { path: "/wt/slow", branch: "feature-slow" },
      ]),
      workspaces: [{ id: "task", cwd: "/wt/fast", name: "Parser" }],
    });
    const app = useAppStore();
    const message = "Fast-forwarded main through feature-fast. Stopped at feature-slow.";
    app.payload = {
      taskRunner: { task: { state: "completed", verifiedHead: "earlier" } },
      operations: {
        lastResults: [
          {
            kind: "git.integrate",
            profileId: "default",
            operationId: "integration-2",
            finishedAt: new Date().toISOString(),
            error: { code: "FAILED", message },
          },
        ],
      },
    } as unknown as StatePayload;
    const updated = {
      ...plan,
      rows: plan.rows.map((row) => ({
        ...row,
        merged: row.branch === "feature-fast",
        blocked: row.branch === "feature-slow" ? "Diverged" : row.blocked,
      })),
    };
    const gitWorktreePlan = vi.fn().mockResolvedValueOnce(plan).mockResolvedValue(updated);
    const gitWorktreeIntegrate = vi.fn().mockResolvedValue({ started: true, operationId: "integration-2" });
    vi.spyOn(app, "getApi").mockReturnValue({ gitWorktreePlan, gitWorktreeIntegrate } as never);
    const remove = vi.spyOn(useGitUiStore(), "confirmRemoveWorktree");
    const notify = vi.spyOn(useNotificationStore(), "showError");
    await wrapper.get(".worktree-integrate__toggle").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Changed since evaluation at earlier");
    for (const checkbox of wrapper.findAll(".worktree-integrate__rows input")) await checkbox.setValue(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Review 2"))!
      .trigger("click");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Confirm integration")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(message);
    expect(notify).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    const cleanup = wrapper.findAll("button").filter((button) => button.text() === "Remove worktree…");
    expect(cleanup).toHaveLength(1);
    await cleanup[0].trigger("click");
    expect(remove).toHaveBeenCalledWith("ws-1", {
      worktreePath: "/wt/fast",
      branch: "feature-fast",
      branchMerged: true,
    });
    wrapper.unmount();
  });

  test("reviews selected branches in ascending ahead order before integration", async () => {
    const wrapper = mountList({ activeRootPath: "/repo" });
    const app = useAppStore();
    const gitWorktreePlan = vi.fn().mockResolvedValue(plan);
    app.payload = {
      operations: {
        lastResults: [
          {
            kind: "git.integrate",
            profileId: "default",
            workspaceId: "ws-1",
            operationId: "integration-1",
            finishedAt: new Date().toISOString(),
            result: { ok: true, summary: "Fast-forwarded both." },
          },
        ],
      },
    } as unknown as StatePayload;
    const gitWorktreeIntegrate = vi.fn().mockResolvedValue({ started: true, operationId: "integration-1" });
    vi.spyOn(app, "getApi").mockReturnValue({ gitWorktreePlan, gitWorktreeIntegrate } as never);
    await wrapper.get(".worktree-integrate__toggle").trigger("click");
    await flushPromises();
    const checkboxes = wrapper.findAll('.worktree-integrate__rows input[type="checkbox"]');
    await checkboxes[0].setValue(true);
    await checkboxes[1].setValue(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Review 2"))!
      .trigger("click");
    expect(wrapper.text()).toContain("feature-fast → feature-slow");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Confirm integration")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Fast-forwarded both.");
    expect(gitWorktreeIntegrate).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      rootPath: "/repo",
      targetBranch: "main",
      targetHead: "target-head",
      sources: [
        { branch: "feature-fast", head: "fast-head" },
        { branch: "feature-slow", head: "slow-head" },
      ],
    });
    wrapper.unmount();
  });
});

describe("GitWorktreeList clipboard", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("copies the clicked worktree's full path and briefly confirms it only on that row", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const path = "C:\\Work trees\\příliš dlouhá cesta\\feature";
    const wrapper = mountList({
      snapshot: makeSnapshot([
        { path: "/wt/active", branch: "active", isCurrent: true },
        { path, branch: "feature", isCurrent: false },
      ]),
    });
    const copy = (await item(wrapper, "feature", "Copy path"))!;
    await copy.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
    expect(shownItem(wrapper, "Copied!")).toBe(true);
    expect(await item(wrapper, "active", "Copy path")).toBeDefined();
    expect(shownItem(wrapper, "Copied!")).toBe(false);
    expect(await item(wrapper, "feature", "Copied!")).toBeDefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(shownItem(wrapper, "Copied!")).toBe(false);
    wrapper.unmount();
  });

  test.each(["missing", "denied"])("reports a %s clipboard without claiming success", async (failure) => {
    const clipboard = failure === "missing" ? undefined : { writeText: vi.fn().mockRejectedValue(new Error("denied")) };
    vi.stubGlobal("navigator", { clipboard });
    const wrapper = mountList();
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await (await item(wrapper, "old", "Copy path"))!.trigger("click");
    await flushPromises();
    expect(showError).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain("Copied!");
    wrapper.unmount();
  });

  test("copies the exact branch name and offers none for a detached checkout", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const branch = "feature/žluťoučký-fix";
    const wrapper = mountList({
      snapshot: makeSnapshot([
        { path: "/wt/feature", branch },
        { path: "/wt/detached", branch: "detached", detached: true },
      ]),
    });
    const copy = (await item(wrapper, branch, "Copy branch name"))!;
    await copy.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(branch);
    expect(shownItem(wrapper, "Copied!")).toBe(true);
    expect(await item(wrapper, "detached", "Copy branch name")).toBeUndefined();
    wrapper.unmount();
  });
});

describe("GitWorktreeList Files", () => {
  test("offers Files for the current and linked workspaces, including a workspace without a Files tab", async () => {
    const wrapper = mountList({
      snapshot: makeSnapshot([
        { path: "/wt/active", isCurrent: true },
        { path: "C:/wt/fix" },
        { path: "/wt/ACTIVE" },
        { path: "/wt/orphan" },
        { path: "/wt/removed", prunable: true },
        { path: "/wt/bare", bare: true },
        { path: "/wt/docker" },
      ]),
      workspaces: [
        { id: "ws-1", cwd: "/wt/active", panels: [] },
        { id: "ws-2", cwd: "c:\\wt\\fix\\", panels: [{ id: "p", command: "__files__" }] },
        { id: "ws-3", cwd: "/wt/removed" },
        { id: "ws-4", cwd: "/wt/bare" },
        { id: "ws-5", cwd: "/wt/docker", kind: "docker" },
      ],
    });
    const titles: string[] = [];
    for (const more of wrapper.findAll(".worktree-row__more")) {
      await more.trigger("click");
      await flushPromises();
      const files = wrapper.findAll('[role="menuitem"]').find((entry) => entry.text() === "Files");
      if (files) titles.push(files.attributes("title")!);
    }
    expect(titles.sort()).toEqual(["Open the Files tab at /wt/active.", "Open the Files tab at C:/wt/fix."]);
  });
});
