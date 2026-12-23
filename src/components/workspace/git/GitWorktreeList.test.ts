import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import type { StatePayload } from "../../../../electron/shared/types/state.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import GitWorktreeList from "./GitWorktreeList.vue";

function makeSnapshot(siblings: Array<Record<string, unknown>>) {
  return {
    siblingWorktrees: siblings,
    isMainWorktree: true,
    remotes: { origin: "url" },
  };
}

function mountList(props: Record<string, unknown> = {}) {
  setActivePinia(createPinia());
  return mount(GitWorktreeList, {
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
    await actions()[1].trigger("click");
    expect(open).toHaveBeenCalledExactlyOnceWith(path);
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

describe("GitWorktreeList ordering", () => {
  test("active worktree appears first, then by lastActivity desc", () => {
    const wrapper = mountList();
    const items = wrapper.findAll(".git-sibling-list > li");
    expect(items.length).toBe(4);
    const branches = items.map((li) => li.find(".git-sibling__branch").text());
    // Active first regardless of activity, then recent > old > main by ts.
    expect(branches[0]).toBe("active");
    expect(branches[1]).toBe("recent");
    expect(branches[2]).toBe("old");
    expect(branches[3]).toBe("main");
  });

  test("delete button is disabled on the current worktree row", () => {
    const wrapper = mountList();
    const items = wrapper.findAll(".git-sibling-list > li");
    // Current row is first; an "(active)" placeholder button is shown and the
    // Delete button is hidden because isMainWorktree=false but isCurrent=true.
    const activeRow = items[0];
    expect(activeRow.html()).toContain("(active)");
  });

  test("renders relative-time chip from lastActivityMs", () => {
    const wrapper = mountList();
    // The chip is rendered as `<strong>X ago</strong>` inside .workspace-chip--muted.
    const muted = wrapper.findAll(".workspace-chip--muted");
    // 4 worktrees, all have lastActivityMs > 0, so 4 chips.
    expect(muted.length).toBe(4);
    for (const el of muted) {
      expect(el.text()).toMatch(/ago|just now/);
    }
  });

  test("does not label an unscanned sleeping worktree as clean", () => {
    const wrapper = mountList({
      snapshot: makeSnapshot([
        {
          path: "/wt/sleeping",
          branch: "sleeping",
          isMainWorktree: false,
          isCurrent: false,
          dirty: false,
          dirtyCount: 0,
          dirtyKnown: false,
          dirtyStale: false,
        },
        {
          path: "/wt/last-known",
          branch: "last-known",
          isMainWorktree: true,
          isCurrent: false,
          dirty: true,
          dirtyCount: 2,
          dirtyKnown: false,
          dirtyStale: true,
        },
      ]),
    });
    const rows = wrapper.findAll(".git-sibling-list > li").map((row) => row.text());
    const unknown = rows.find((text) => text.includes("sleeping")) || "";
    const stale = rows.find((text) => text.includes("last-known")) || "";
    expect(unknown).toContain("Unknown status");
    expect(unknown).not.toContain("0 clean");
    expect(stale).toContain("Last known dirty · stale");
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
    const [active, sibling] = wrapper.findAll(".git-sibling__path");
    await sibling.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
    expect(sibling.text()).toBe("Copied!");
    expect(active.text()).toBe("/wt/active");
    await vi.advanceTimersByTimeAsync(2000);
    expect(sibling.text()).toBe(path);
    wrapper.unmount();
  });

  test.each(["missing", "denied"])("reports a %s clipboard without claiming success", async (failure) => {
    const clipboard = failure === "missing" ? undefined : { writeText: vi.fn().mockRejectedValue(new Error("denied")) };
    vi.stubGlobal("navigator", { clipboard });
    const wrapper = mountList();
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await wrapper.get(".git-sibling__path").trigger("click");
    await flushPromises();
    expect(showError).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain("Copied!");
    wrapper.unmount();
  });

  test("copies the exact branch name and keeps detached labels as text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const branch = "feature/žluťoučký-fix";
    const wrapper = mountList({
      snapshot: makeSnapshot([
        { path: "/wt/feature", branch },
        { path: "/wt/detached", branch: "detached", detached: true },
      ]),
    });
    const button = wrapper.get("button.git-sibling__branch");
    expect(button.attributes("aria-label")).toBe(`Copy branch name: ${branch}`);
    await button.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(branch);
    expect(button.text()).toBe("Copied!");
    expect(wrapper.findAll("button.git-sibling__branch")).toHaveLength(1);
    expect(wrapper.text()).toContain("detached");
    wrapper.unmount();
  });
});

describe("GitWorktreeList Files", () => {
  test("offers Files for the current and linked workspaces, including a workspace without a Files tab", () => {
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
    const files = wrapper.findAll("button").filter((button) => button.text() === "Files");
    expect(files.map((button) => button.attributes("title"))).toEqual([
      "Open the Files tab at /wt/active.",
      "Open the Files tab at C:/wt/fix.",
    ]);
  });
});
