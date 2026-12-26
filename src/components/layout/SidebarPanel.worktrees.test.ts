import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h } from "vue";
import SidebarPanel from "./SidebarPanel.vue";
import { useAppStore } from "../../stores/app.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useUnmergedWorktrees } from "../../composables/useUnmergedWorktrees.js";
import {
  registerSidebarPanelHooks,
  type AnyApi,
  makePayload,
  BASE_WORKSPACES,
} from "../../../test/helpers/SidebarPanel-harness.js";

vi.mock("../../lib/renderer-log.js", () => ({ rlog: vi.fn() }));
registerSidebarPanelHooks();

const [parent] = BASE_WORKSPACES;
const worktree = (branch: string, extra: AnyApi = {}) => ({
  ...parent,
  id: branch,
  name: `Alpha / ${branch}`,
  cwd: `/a/.strideterm/tree/${branch}`,
  notes: "Worktree of Alpha",
  ...extra,
});
const status = (workspaceId: string, state: string, extra: AnyApi = {}) => ({
  workspaceId,
  branch: workspaceId,
  baseBranch: "master",
  state,
  commits: state === "unmerged" ? 2 : 0,
  dirtyCount: 0,
  linked: true,
  ...extra,
});
const row = (ownerWorkspaceId: string, commits: number) => ({ ownerWorkspaceId, commits });
const answer = (extra: AnyApi) => ({ rows: [], checkedAt: 1, pending: false, failed: 0, ...extra });

const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.useRealTimers();
});

/** `git` is per workspace; a new profile per call keeps the module-level reading of one test out of the next. */
let profiles = 0;
async function open(workspaces: AnyApi[], result: AnyApi, git: Record<string, AnyApi> = {}) {
  setActivePinia(createPinia());
  (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  const profileId = `p${++profiles}`;
  const store = useAppStore() as AnyApi;
  const read = vi.fn().mockResolvedValue(result);
  vi.spyOn(store, "getApi").mockReturnValue({ gitUnmergedWorktrees: read });
  const payload = makePayload({
    workspaces: workspaces.map((ws) => ({ ...ws, profileId })),
    activeProfileId: profileId,
    profiles: [{ id: profileId, name: "P" }],
    windowSlots: [{ id: "win-test", profileId, activeWorkspaceId: "ws-A" }],
  }) as AnyApi;
  payload.git = {
    workspaces: Object.fromEntries(
      Object.entries(git).map(([id, snapshot]) => [
        id,
        { primaryRoot: "/r", roots: { "/r": { rootPath: "/r", available: true, ...snapshot } } },
      ]),
    ),
  };
  store.payload = payload;
  const sidebar = mount(SidebarPanel);
  mounted.push(sidebar);
  await flushPromises();
  const card = (id: string) => sidebar.get(`.workspace-card[data-workspace-id="${id}"]`);
  return { sidebar, store, read, card };
}

describe("SidebarPanel — worktree merge status", () => {
  it("says where each worktree's branch stands, and nothing when unknown", async () => {
    const ids = ["open", "one", "empty", "merged", "integrated", "unknown", "absent", "switched"];
    const { card } = await open(
      [parent, ...ids.map((id) => worktree(id))],
      answer({
        statuses: [
          status("open", "unmerged", { dirtyCount: 3 }),
          status("one", "unmerged", { commits: 1 }),
          status("empty", "empty", { dirtyCount: 1 }),
          status("merged", "merged"),
          status("integrated", "integrated"),
          status("unknown", "unknown"),
          status("switched", "merged"),
        ],
      }),
      { open: { branch: "open", dirty: true, dirtyCount: 3 }, switched: { branch: "other" } },
    );
    const text = (id: string) => card(id).find(".workspace-card__branch-status").text().replace(/\s+/g, " ");

    const uncommitted = (id: string) => card(id).find(".workspace-card__uncommitted");
    expect(text("open")).toBe("↑ 2 not in master");
    expect(uncommitted("open").text()).toBe("3 dirty");
    expect(uncommitted("one").exists()).toBe(false);
    expect(text("one")).toBe("↑ 1 not in master");
    expect(text("empty")).toBe("○ No commits yet");
    expect(uncommitted("empty").text()).toBe("1 dirty");
    expect(text("merged")).toBe("✓ In master");
    expect(text("integrated")).toBe("✓ In master");
    for (const id of ["unknown", "absent", "switched"])
      expect(card(id).find(".workspace-card__branch-status").exists()).toBe(false);
    expect(card("open").get(".workspace-card__branch-status").attributes("title")).toBe(
      "2 commits on open are not in master yet. 3 uncommitted files in this worktree.",
    );
    // The status and its tooltip say the rest, so the card keeps to one line like the others.
    expect(card("open").get(".workspace-card__summary").text()).toBe("");
    expect(card("open").find(".workspace-card__subline--status").exists()).toBe(false);
    expect(card("unknown").find(".workspace-card__worktree").exists()).toBe(true);
    expect(card("absent").find(".workspace-card__worktree").exists()).toBe(false);
    expect(card("ws-A").find(".workspace-card__branch-status").exists()).toBe(false);
  });

  it("shows nothing on a host that sends no statuses", async () => {
    const { sidebar } = await open([parent, worktree("open")], answer({}));
    expect(sidebar.find(".workspace-card__branch-status").exists()).toBe(false);
    expect(sidebar.find(".workspace-card__not-merged").exists()).toBe(false);
    // Not even an answer of the wrong shape may blank the tree.
    const odd = await open([parent, worktree("open")], { statuses: [status("open", "empty")] });
    expect(odd.card("open").text()).toContain("No commits yet");
  });

  it("lets the status win over the branchMerged heuristic, which stays where there is none", async () => {
    const merged = { branch: "", branchMerged: true };
    const { card } = await open(
      [
        parent,
        worktree("empty"),
        worktree("open"),
        worktree("old"),
        worktree("done"),
        worktree("dirty"),
        worktree("unsure"),
      ],
      answer({
        statuses: [
          status("empty", "empty"),
          status("open", "unmerged"),
          status("done", "merged"),
          status("dirty", "merged", { dirtyCount: 1 }),
          status("unsure", "unknown"),
        ],
      }),
      {
        empty: { ...merged, branch: "empty" },
        open: { ...merged, branch: "open" },
        old: { ...merged, branch: "old" },
        done: { branch: "done", branchMerged: false },
        dirty: { branch: "dirty", dirty: true, dirtyCount: 1 },
        unsure: { ...merged, branch: "unsure" },
      },
    );
    const completed = (id: string) => card(id).classes().includes("workspace-card--pr-completed");

    for (const id of ["empty", "open", "dirty", "unsure"]) expect(completed(id), id).toBe(false);
    expect([completed("old"), completed("done")]).toEqual([true, true]);
    expect(card("empty").attributes("title")).not.toContain("Branch merged");
  });

  it("counts the unmerged branches on the repository's card and opens Git > Worktrees", async () => {
    const { card, store } = await open(
      [parent, BASE_WORKSPACES[1], worktree("open")],
      answer({ rows: [row("ws-A", 2), row("ws-A", 1), row("ws-A", 0), row("ws-B", 0)] }),
    );
    expect(card("ws-B").find(".workspace-card__not-merged").exists()).toBe(false);
    const button = card("ws-A").get("button.workspace-card__not-merged");
    expect(button.text()).toBe("↑2");
    expect(button.attributes("aria-label")).toBe("2 not merged");
    // One line, so the card stays as tall as the others.
    expect(card("ws-A").find(".workspace-card__subline--status").exists()).toBe(false);

    const activate = vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue(undefined);
    const view = vi.spyOn(store, "activateView").mockResolvedValue(undefined);
    const tab = vi.spyOn(useGitUiStore() as AnyApi, "gitSwitchTab");
    const showError = vi.spyOn(useNotificationStore() as AnyApi, "showError").mockImplementation(() => {});
    store.payload.appState.windowSlots[0].activeWorkspaceId = "ws-B";
    await button.trigger("click");
    await flushPromises();
    expect(tab).toHaveBeenCalledWith("ws-A", "worktrees");
    expect(view).toHaveBeenCalledWith("git:ws-A");
    expect(showError).not.toHaveBeenCalled();

    const failure = new Error("boom");
    view.mockRejectedValue(failure);
    await button.trigger("click");
    await flushPromises();
    expect(showError).toHaveBeenCalledWith("Could not open the worktrees", failure, { workspaceId: "ws-A" });
    activate.mockRestore();
  });

  it("does not ask without a worktree workspace", async () => {
    const { read } = await open([parent], answer({}));
    expect(read).not.toHaveBeenCalled();
  });

  it("asks again shortly after a worktree's git summary changes, and once more after the host's reuse", async () => {
    vi.useFakeTimers();
    const { read, store } = await open([parent, worktree("open")], answer({}), {
      open: { branch: "open", dirty: true, dirtyCount: 1 },
    });
    expect(read).toHaveBeenCalledTimes(1);
    store.payload = {
      ...store.payload,
      git: {
        workspaces: {
          open: { primaryRoot: "/r", roots: { "/r": { rootPath: "/r", available: true, branch: "open" } } },
        },
      },
    };
    await vi.advanceTimersByTimeAsync(1_900);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("shares one poller with another user and keeps it while either remains", async () => {
    vi.useFakeTimers();
    const { read, sidebar } = await open([parent, worktree("open")], answer({}));
    const other = mount(
      defineComponent({
        setup() {
          useUnmergedWorktrees();
          return () => h("div");
        },
      }),
    );
    await flushPromises();
    read.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);

    sidebar.unmount();
    mounted.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);

    other.unmount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
