import { beforeEach, describe, expect, test, vi } from "vitest";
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

describe("WorktreeDialog with an agent", () => {
  const templates = [
    { title: "Claude Code", command: "claude" },
    { title: "Codex", command: "codex" },
  ];
  const branches = {
    current: "main",
    local: [{ name: "oprav-nacitani", lastCommit: "1111111", fullCommit: "1".repeat(40), lastSubject: "s" }],
    remotes: [{ name: "origin/oprav-nacitani-2", lastCommit: "2222222", fullCommit: "2".repeat(40), lastSubject: "s" }],
  };
  beforeEach(() => localStorage.clear());

  const agentDialog = (props: Record<string, unknown> = {}) =>
    mountDialog({ templates, choicesKey: "test", preselectedRootPath: "/repo", ...props });
  const nameOf = (wrapper: ReturnType<typeof mountDialog>) =>
    (wrapper.get('input[name="name"]').element as HTMLInputElement).value;
  const pickAgent = async (wrapper: ReturnType<typeof mountDialog>, value: string) => {
    wrapper
      .findAllComponents({ name: "CustomSelect" })
      .find((select) => select.props("ariaLabel") === "Agent")!
      .vm.$emit("update:modelValue", value);
    await flushPromises();
  };
  const submitLabel = (wrapper: ReturnType<typeof mountDialog>) => wrapper.get('button[type="submit"]').text();

  test("derives the branch name from the task until the user edits it", async () => {
    const wrapper = agentDialog();
    const task = wrapper.get('textarea[name="prompt"]');

    await task.setValue("Oprav načítání");
    expect(nameOf(wrapper)).toBe("oprav-nacitani");
    await wrapper.get('input[name="name"]').setValue("mine");
    await task.setValue("Something else");
    expect(nameOf(wrapper)).toBe("mine");
    // Clearing turns derivation on again.
    await wrapper.get('input[name="name"]').setValue("");
    await wrapper.get('input[name="name"]').trigger("blur");
    expect(nameOf(wrapper)).toBe("something-else");
    await task.setValue("Third task");
    expect(nameOf(wrapper)).toBe("third-task");
  });

  test("leaves the name empty and required when the task gives nothing usable", async () => {
    const wrapper = agentDialog();
    await wrapper.get('textarea[name="prompt"]').setValue("???");
    expect(nameOf(wrapper)).toBe("");
    expect((wrapper.get('button[type="submit"]').element as HTMLButtonElement).disabled).toBe(true);
  });

  test("numbers a derived name that a local or remote branch already has", async () => {
    const wrapper = agentDialog({ onBranches: vi.fn().mockResolvedValue(branches) });
    await flushPromises();
    await wrapper.get('textarea[name="prompt"]').setValue("Oprav načítání");
    expect(nameOf(wrapper)).toBe("oprav-nacitani-3");
  });

  test.each([{ ctrlKey: true }, { metaKey: true }])("submits the agent from the task with %o+Enter", async (keys) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const wrapper = agentDialog({ onSubmit });
    const task = wrapper.get('textarea[name="prompt"]');
    await task.setValue("  Fix login  ");
    await task.trigger("keydown", { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    await task.trigger("keydown", { key: "Enter", ...keys });
    await flushPromises();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      name: "fix-login",
      rootPath: "/repo",
      agent: { agent: "claude", prompt: "Fix login" },
    });
    expect(submitLabel(wrapper)).toBe("Create and start");
  });

  test("No agent hides the agent fields and sends exactly what the dialog always sent", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const wrapper = agentDialog({ onSubmit });
    await wrapper.get('textarea[name="prompt"]').setValue("Fix login");
    await pickAgent(wrapper, "");

    expect(wrapper.find('textarea[name="prompt"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Model");
    expect(wrapper.text()).not.toContain("Effort");
    // The name derived from the hidden task does not travel.
    expect(nameOf(wrapper)).toBe("");
    expect(submitLabel(wrapper)).toBe("Create");
    await wrapper.get('input[name="name"]').setValue("plain");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(onSubmit.mock.calls[0]![0]).toStrictEqual({ name: "plain", rootPath: "/repo" });
  });

  test("remembers the agent, model and effort but not the task", async () => {
    const wrapper = agentDialog({ onSubmit: vi.fn().mockResolvedValue(undefined) });
    await pickAgent(wrapper, "codex");
    wrapper.findComponent({ name: "ModelCombobox" }).vm.$emit("update:modelValue", "my-model");
    wrapper
      .findAllComponents({ name: "CustomSelect" })
      .find((select) => select.props("ariaLabel") === "Effort")!
      .vm.$emit("update:modelValue", "high");
    await wrapper.get('textarea[name="prompt"]').setValue("Fix login");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const again = agentDialog({ onSubmit });
    expect((again.get('textarea[name="prompt"]').element as HTMLTextAreaElement).value).toBe("");
    await again.get('input[name="name"]').setValue("next");
    await again.get("form").trigger("submit");
    await flushPromises();
    expect(onSubmit).toHaveBeenCalledWith({
      name: "next",
      rootPath: "/repo",
      agent: { agent: "codex", model: "my-model", effort: "high" },
    });
  });

  test("a failed submit stays open with the task kept", async () => {
    const wrapper = agentDialog({
      onSubmit: vi.fn().mockRejectedValue(new Error("a branch named 'x' already exists")),
    });
    await wrapper.get('textarea[name="prompt"]').setValue("Fix login");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(wrapper.get(".dialog__error").text()).toContain("already exists");
    expect((wrapper.get('textarea[name="prompt"]').element as HTMLTextAreaElement).value).toBe("Fix login");
    expect(nameOf(wrapper)).toBe("fix-login");
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  test("without templates (an older host) there is no agent part", () => {
    const wrapper = mountDialog({ templates: [], preselectedRootPath: "/repo" });
    expect(wrapper.find('textarea[name="prompt"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Agent");
    expect(wrapper.find("details").exists()).toBe(false);
    expect(wrapper.text()).toContain("Starting branch");
  });
});
