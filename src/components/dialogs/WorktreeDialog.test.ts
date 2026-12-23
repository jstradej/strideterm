import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import WorktreeDialog from "./WorktreeDialog.vue";

function mountDialog(props: Record<string, unknown> = {}) {
  return mount(WorktreeDialog, { props: { onCancel: vi.fn(), ...props } });
}

describe("WorktreeDialog", () => {
  test("submits the trimmed branch name (slashes included) exactly once", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const wrapper = mountDialog({ onSubmit, preselectedRootPath: "/repo" });

    await wrapper.find('input[name="name"]').setValue("  feature/my-branch  ");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    // Once: without inheritAttrs: false the root div would also get onSubmit
    // as a native listener and fire it a second time with the DOM event.
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ name: "feature/my-branch", rootPath: "/repo" });
    expect(wrapper.find(".dialog__error").exists()).toBe(false);
  });

  test("hides the repository picker for a single-repo workspace", () => {
    const wrapper = mountDialog({ repoChoices: [] });
    expect(wrapper.text()).not.toContain("Repository");
  });

  test("shows the backend destination preview for the current branch", async () => {
    const onPreview = vi.fn().mockResolvedValue("/repo/.strideterm/tree/feature-my-branch");
    const wrapper = mountDialog({ onPreview, preselectedRootPath: "/repo" });

    await wrapper.find('input[name="name"]').setValue("feature/my-branch");
    await flushPromises();

    expect(onPreview).toHaveBeenCalledWith({ name: "feature/my-branch", rootPath: "/repo" });
    expect(wrapper.find(".worktree-destination code").text()).toBe("/repo/.strideterm/tree/feature-my-branch");
  });

  test("lists local and remote starting branches and submits the selected commit", async () => {
    const onBranches = vi.fn().mockResolvedValue({
      current: "master",
      local: [{ name: "master", lastCommit: "2222222", fullCommit: "2".repeat(40), lastSubject: "local subject" }],
      remotes: [
        { name: "origin/master", lastCommit: "2222222", fullCommit: "2".repeat(40), lastSubject: "remote subject" },
      ],
    });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const wrapper = mountDialog({ onBranches, onSubmit, preselectedRootPath: "/repo" });
    await flushPromises();
    expect(wrapper.find(".worktree-commit").text()).toContain("local subject");
    await wrapper.findAll(".custom-select__button")[0]!.trigger("click");
    expect(document.body.textContent).toContain("origin/master");
    const remoteOption = [...document.querySelectorAll<HTMLElement>(".custom-select__option")].find(
      (item) => item.textContent === "origin/master",
    );
    expect(remoteOption).toBeTruthy();
    remoteOption!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wrapper.find('input[name="name"]').setValue("feature");
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".worktree-commit").text()).toContain("remote subject");
    expect(onSubmit).toHaveBeenCalledWith({
      name: "feature",
      rootPath: "/repo",
      baseCommit: "2".repeat(40),
      baseRef: "refs/remotes/origin/master",
    });
  });

  test("drops stale branches when changing repositories and lets the user retry a failed list", async () => {
    let finish!: (value: unknown) => void;
    const onBranches = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: false, error: "List unavailable" })
      .mockResolvedValueOnce({
        current: "main",
        local: [{ name: "main", lastCommit: "abcdef0", fullCommit: "a".repeat(40), lastSubject: "New root" }],
      });
    const wrapper = mountDialog({
      onBranches,
      repoChoices: [
        { value: "/one", label: "One" },
        { value: "/two", label: "Two" },
      ],
    });
    wrapper.findAllComponents({ name: "CustomSelect" })[0]!.vm.$emit("update:modelValue", "/two");
    await flushPromises();
    finish({ current: "old", local: [{ name: "old", lastSubject: "Stale" }] });
    await flushPromises();
    expect(wrapper.text()).toContain("List unavailable");
    expect(wrapper.text()).not.toContain("Stale");
    await wrapper.get('[aria-label="Refresh branches"]').trigger("click");
    await flushPromises();
    expect(onBranches).toHaveBeenLastCalledWith({ rootPath: "/two" });
    expect(wrapper.text()).toContain("New root");
  });

  test("keeps the latest preview when an earlier request resolves late", async () => {
    let resolveOld!: (value: string) => void;
    const onPreview = vi.fn(({ name }: { name: string }) => {
      if (!name) return Promise.resolve("/repo/.strideterm/tree");
      if (name === "feature/old") return new Promise<string>((resolve) => (resolveOld = resolve));
      return Promise.resolve("/repo/.strideterm/tree/feature-new");
    });
    const wrapper = mountDialog({ onPreview, preselectedRootPath: "/repo" });

    await flushPromises();
    expect(wrapper.find(".worktree-destination code").text()).toBe("/repo/.strideterm/tree");
    await wrapper.find('input[name="name"]').setValue("feature/old");
    await wrapper.find('input[name="name"]').setValue("feature/new");
    await flushPromises();
    resolveOld("/repo/.strideterm/tree/feature-old");
    await flushPromises();

    expect(wrapper.find(".worktree-destination code").text()).toBe("/repo/.strideterm/tree/feature-new");
  });

  // Regression: clearing the path while the next preview was in flight made the dialog jump on every keystroke.
  test("keeps the previous destination visible while the next preview is pending", async () => {
    const onPreview = vi.fn(({ name }: { name: string }) =>
      name === "ab" ? new Promise<string>(() => {}) : Promise.resolve(`/repo/.strideterm/tree/${name}`),
    );
    const wrapper = mountDialog({ onPreview, preselectedRootPath: "/repo" });

    await wrapper.find('input[name="name"]').setValue("a");
    await flushPromises();
    await wrapper.find('input[name="name"]').setValue("ab");
    await flushPromises();

    expect(wrapper.find(".worktree-destination code").text()).toBe("/repo/.strideterm/tree/a");
  });

  // Regression: a failed create used to close the dialog with no feedback
  // and no log line — the user saw "nothing happens".
  test("a rejection stays open and shows the error without Electron's IPC prefix", async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Error invoking remote method 'git:create-worktree': Error: Failed to create git worktree: fatal: invalid reference",
        ),
      );
    const wrapper = mountDialog({ onSubmit });

    await wrapper.find('input[name="name"]').setValue("feature-x");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(wrapper.find(".dialog__error").text()).toContain("Failed to create git worktree: fatal: invalid reference");
    expect(wrapper.text()).not.toContain("Error invoking remote method");
    expect(wrapper.emitted("cancel")).toBeUndefined();
    // Input kept, button re-enabled so the user can correct the name and retry.
    expect((wrapper.find('input[name="name"]').element as HTMLInputElement).value).toBe("feature-x");
    expect((wrapper.find('button[type="submit"]').element as HTMLButtonElement).disabled).toBe(false);
  });

  test("clears a previous error when the retry succeeds", async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(undefined);
    const wrapper = mountDialog({ onSubmit });

    await wrapper.find('input[name="name"]').setValue("feature-x");
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".dialog__error").exists()).toBe(true);

    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".dialog__error").exists()).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
});
