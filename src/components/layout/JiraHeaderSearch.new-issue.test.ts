import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { useAppStore } from "../../stores/app.js";
import { resetGitHubRepositoryCacheForTests } from "../common/combobox-options.js";
import {
  registerJiraHeaderSearchSuiteHooks,
  setup,
  type,
  type AnyApi,
} from "../../../test/helpers/JiraHeaderSearch-harness.js";

const button = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
const form = () => document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form");
const fields = () => Array.from(form()!.querySelectorAll("input"));

async function open(options: { phone?: boolean; capability?: boolean; remote?: boolean; query?: string }) {
  const createGitHubIssue = vi.fn();
  const logRenderer = vi.fn();
  (window as AnyApi).strideterm.logRenderer = logRenderer;
  vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(options.phone === true);
  const { store, wrapper } = setup({
    listJiraConnections: vi.fn().mockResolvedValue([]),
    searchGitHubIssues: vi.fn().mockResolvedValue({ state: "empty", issues: [] }),
    createGitHubIssue,
    isRemote: options.remote ?? options.phone === true,
  });
  store.payload = {
    ...store.payload,
    meta: { capabilities: options.capability ? { mobileGitHubIssueCreate: true } : {} },
    github: {
      connections: [{ id: "gh", enabled: true, profileId: "default", repositoryFilters: ["acme/web"] }],
    },
  } as AnyApi;
  await flushPromises();
  await wrapper.find("input").trigger("focus");
  if (options.query) await type(wrapper, options.query);
  return { createGitHubIssue, logRenderer, wrapper };
}

async function startCreation() {
  button("New issue")!.click();
  await flushPromises();
}

describe("JiraHeaderSearch — new GitHub issue", () => {
  registerJiraHeaderSearchSuiteHooks();
  beforeEach(() => resetGitHubRepositoryCacheForTests());

  it.each([
    ["a phone whose desktop supports it", { phone: true, capability: true }, true],
    ["a phone of an older desktop", { phone: true }, false],
    ["a browser or a paired desktop", { remote: true, capability: true }, false],
    ["the desktop", {}, true],
  ])("offers New issue on %s: %s", async (_name, options, offered) => {
    await open(options);
    expect(Boolean(button("New issue"))).toBe(offered);
  });

  it("prefills the title with the searched text and the only configured repository", async () => {
    await open({ phone: true, capability: true, query: "Login fails on Safari" });
    await startCreation();
    expect(fields().map((field) => field.value)).toEqual(["acme/web", "Login fails on Safari"]);
    expect(document.querySelector('[data-testid="gh-attachments"]')).toBeNull();
  });

  it("does not use an issue reference as the title", async () => {
    await open({ query: "acme/web#12" });
    await startCreation();
    expect(fields()[1]!.value).toBe("");
  });

  it("offers New issue where a search found nothing", async () => {
    await open({ phone: true, capability: true, query: "Login fails on Safari" });
    button("Create a new issue")!.click();
    await flushPromises();
    expect(fields()[1]!.value).toBe("Login fails on Safari");
  });

  it("says the issue may exist when the phone's request got no answer, keeps the text and blocks a retry", async () => {
    const { createGitHubIssue, logRenderer } = await open({ phone: true, capability: true, query: "Login fails" });
    createGitHubIssue.mockRejectedValue(
      Object.assign(new Error("Cannot reach the desktop right now."), {
        isRemoteTransport: true,
        kind: "network",
        statusCode: 0,
      }),
    );
    await startCreation();
    form()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "The issue may have been created. Check acme/web on GitHub before creating another.",
    );
    expect(fields()[1]!.value).toBe("Login fails");
    expect(button("Create issue")!.disabled).toBe(true);
    expect(logRenderer).toHaveBeenCalledWith("warn", "[github-issue] issue creation failed", expect.anything());
  });

  it("tells the user that a pasted file cannot be attached from the phone", async () => {
    await open({ phone: true, capability: true });
    await startCreation();
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [new File(["x"], "shot.png")] } });
    form()!.dispatchEvent(paste);
    await flushPromises();
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Files cannot be attached from this device.",
    );
  });
});
