import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import GitWorktreeCleanup from "./GitWorktreeCleanup.vue";

const plan = {
  token: "token",
  targetBranch: "main",
  targetHead: "head",
  rows: [
    { branch: "merged", head: "x", path: "/wt/merged", blocked: "", bytes: 2048, lastActivityMs: 1000 },
    { branch: "active", head: "y", path: "/wt/active", blocked: "Active checkout", bytes: null, lastActivityMs: null },
  ],
};
afterEach(() => vi.restoreAllMocks());

describe("GitWorktreeCleanup", () => {
  test("preselects eligible worktrees, explains blockers and confirms exact scope", async () => {
    setActivePinia(createPinia());
    const app = useAppStore();
    const cleanup = vi.fn().mockResolvedValue({
      results: [{ branch: "merged", removed: true, branchDeleted: false, error: "branch is checked out" }],
    });
    vi.spyOn(app, "getApi").mockReturnValue({
      gitWorktreeCleanupPlan: vi.fn().mockResolvedValue(plan),
      gitWorktreeCleanup: cleanup,
    } as never);
    const report = vi.spyOn(useNotificationStore(), "showError");
    const wrapper = mount(GitWorktreeCleanup, {
      props: { workspaceId: "ws", rootPath: "/repo", targetBranch: "main" },
    });
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Active checkout");
    expect((wrapper.find('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true);
    await wrapper.findAll('input[type="checkbox"]')[1].setValue(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Review 1"))!
      .trigger("click");
    expect(wrapper.text()).toContain("Remove 1 worktree(s) from main");
    await wrapper.get("button.button--primary").trigger("click");
    await flushPromises();
    expect(cleanup).toHaveBeenCalledWith({
      workspaceId: "ws",
      token: "token",
      branches: ["merged"],
      deleteBranches: true,
    });
    expect(wrapper.text()).toContain("merged: removed");
    expect(wrapper.text()).toContain("branch is checked out");
    expect(wrapper.emitted("finished")).toHaveLength(1);
    expect(wrapper.text()).not.toContain("Refresh cleanup plan");
    expect(report).toHaveBeenCalledWith("Some worktree cleanup steps failed", expect.any(Error), { workspaceId: "ws" });
    wrapper.unmount();
  });

  test("clears a single-use plan after execute errors and emits refresh", async () => {
    setActivePinia(createPinia());
    const app = useAppStore();
    vi.spyOn(app, "getApi").mockReturnValue({
      gitWorktreeCleanupPlan: vi.fn().mockResolvedValue(plan),
      gitWorktreeCleanup: vi.fn().mockRejectedValue(new Error("expired token")),
    } as never);
    const wrapper = mount(GitWorktreeCleanup, {
      props: { workspaceId: "ws", rootPath: "/repo", targetBranch: "main" },
    });
    await wrapper.get("button").trigger("click");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Review 1"))!
      .trigger("click");
    await wrapper.get("button.button--primary").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("expired token");
    expect(wrapper.text()).not.toContain("Confirm cleanup");
    expect(wrapper.emitted("finished")).toHaveLength(1);
    wrapper.unmount();
  });

  test("drops a stale plan when the target changes and reports API failures", async () => {
    setActivePinia(createPinia());
    const app = useAppStore();
    const failure = new Error("offline");
    vi.spyOn(app, "getApi").mockReturnValue({
      gitWorktreeCleanupPlan: vi.fn().mockRejectedValue(failure),
      gitWorktreeCleanup: vi.fn(),
    } as never);
    const wrapper = mount(GitWorktreeCleanup, {
      props: { workspaceId: "ws", rootPath: "/repo", targetBranch: "main" },
    });
    const report = vi.spyOn(useNotificationStore(), "showError");
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("offline");
    expect(report).toHaveBeenCalledOnce();
    await wrapper.setProps({ targetBranch: "release" } as never);
    expect(wrapper.text()).not.toContain("offline");
    wrapper.unmount();
  });
});
