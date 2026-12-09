import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api: { githubQuickFixListRepos?: ReturnType<typeof vi.fn> } = {};
vi.mock("../../stores/app.js", () => ({ useAppStore: () => ({ getApi: () => api }) }));
const rlog = vi.fn();
vi.mock("../../lib/renderer-log.js", () => ({ rlog: (...args: unknown[]) => rlog(...args) }));

import GitHubRepositoryCombobox from "./GitHubRepositoryCombobox.vue";
import { resetGitHubRepositoryCacheForTests } from "./combobox-options.js";

const repositories = [
  { id: 1, name: "web", fullName: "acme/web", owner: "acme", remoteUrl: "", defaultBranch: "main" },
  { id: 2, name: "api", fullName: "acme/api", owner: "acme", remoteUrl: "", defaultBranch: "trunk" },
];

beforeEach(() => {
  resetGitHubRepositoryCacheForTests();
  rlog.mockReset();
  api.githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
});

afterEach(() => {
  document.body.innerHTML = "";
});

function mountField(props: Record<string, unknown> = {}) {
  return mount(GitHubRepositoryCombobox, {
    props: { connectionId: "gh-1", ariaLabel: "Repository", ...props },
    attrs: { required: "", maxlength: "200" },
    attachTo: document.body,
  });
}

function rows(): string[] {
  return [...document.body.querySelectorAll("[role=option]")].map((el) => el.textContent!.trim());
}

describe("GitHubRepositoryCombobox", () => {
  test("loads nothing until opened, then lists owner/name with the default branch", async () => {
    let resolve!: (_value: unknown) => void;
    api.githubQuickFixListRepos!.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const wrapper = mountField();
    await flushPromises();
    expect(api.githubQuickFixListRepos).not.toHaveBeenCalled();
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    expect(document.body.querySelector(".combobox__status")!.textContent).toBe("Loading repositories…");
    resolve({ repositories });
    await flushPromises();
    expect(api.githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-1" }, { quiet: true });
    expect(rows()).toEqual(["acme/apitrunk", "acme/webmain"]);
    expect(wrapper.get("input").attributes()).toMatchObject({ required: "", maxlength: "200", role: "combobox" });
  });

  test("loads once per connection and shares the list between fields", async () => {
    const first = mountField();
    await first.get("input").trigger("focus");
    await first.get("input").trigger("blur");
    await first.get("input").trigger("focus");
    const second = mountField();
    await second.get("input").trigger("focus");
    await flushPromises();
    expect(api.githubQuickFixListRepos).toHaveBeenCalledTimes(1);

    await second.setProps(<never>{ connectionId: "gh-2" });
    await second.get("input").trigger("blur");
    await second.get("input").trigger("focus");
    await flushPromises();
    expect(api.githubQuickFixListRepos).toHaveBeenCalledTimes(2);
    expect(api.githubQuickFixListRepos).toHaveBeenLastCalledWith({ connectionId: "gh-2" }, { quiet: true });
  });

  test("a failed load shows a muted row, is logged without a toast, and retries on the next open", async () => {
    api.githubQuickFixListRepos!.mockRejectedValueOnce(new Error("token expired"));
    const wrapper = mountField();
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    expect(document.body.querySelector(".combobox__status")!.textContent).toBe(
      "Could not load repositories — type owner/repo",
    );
    expect(rlog).toHaveBeenCalledWith("warn", expect.stringContaining("Could not load repositories"), {
      connectionId: "gh-1",
      message: "token expired",
    });
    await wrapper.get("input").setValue("acme/hidden");
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["acme/hidden"]);

    await wrapper.get("input").trigger("blur");
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    expect(api.githubQuickFixListRepos).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector(".combobox__status")).toBeNull();
  });

  test("free text that matches no repository is kept and committed", async () => {
    const wrapper = mountField();
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    await wrapper.get("input").setValue("someone/private");
    expect(document.body.querySelector("[role=listbox]")).toBeNull();
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["someone/private"]);
    expect(wrapper.emitted("commit")!.at(-1)).toEqual(["someone/private"]);
  });

  test("picking a repository emits its full name", async () => {
    const wrapper = mountField();
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    await wrapper.get("input").setValue("WEB");
    expect(rows()).toEqual(["acme/webmain"]);
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["acme/web"]);
    expect(wrapper.emitted("commit")!.at(-1)).toEqual(["acme/web"]);
  });

  test("a transport without the list keeps a plain field and logs nothing", async () => {
    delete api.githubQuickFixListRepos;
    const wrapper = mountField();
    await wrapper.get("input").trigger("focus");
    await flushPromises();
    expect(document.body.querySelector("[role=listbox]")).toBeNull();
    expect(rlog).not.toHaveBeenCalled();
  });

  test("a response for a previous connection is dropped", async () => {
    let resolve!: (_value: unknown) => void;
    api.githubQuickFixListRepos!.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const wrapper = mountField();
    await wrapper.get("input").trigger("focus");
    await wrapper.setProps(<never>{ connectionId: "gh-2" });
    resolve({ repositories: [{ fullName: "old/repo", defaultBranch: "main" }] });
    await flushPromises();
    expect(rows()).not.toContain("old/repomain");
  });
});
