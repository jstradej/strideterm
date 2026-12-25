/**
 * Shared set-up for the `JiraHeaderSearch*.test.ts` files: fixtures, the mount helper and the suite hooks.
 */
import { beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import JiraHeaderSearch from "../../src/components/layout/JiraHeaderSearch.vue";
import { useAppStore } from "../../src/stores/app.js";
import { resetJiraNudgeThrottleForTests } from "../../src/lib/jira-activity.js";
import { resetJiraMyIssuesForTests } from "../../src/composables/useJiraMyIssues.js";
import { isMobileViewport } from "../../src/composables/useIsNarrow.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyApi = any;

export const connection = (id: string, label: string, prefixes: string[] = []) => ({
  id,
  profileId: "default",
  enabled: true,
  label,
  webUrl: `https://${id}.example`,
  issueKeyPrefixes: prefixes,
});
export const jiraInbox = {
  id: "jira-inbox",
  name: "Jira",
  cwd: "",
  panels: [],
  icon: "J",
  color: "#fff",
  profileId: "default",
  kind: "jira",
};

export const mountedWrappers: Array<ReturnType<typeof mount>> = [];

/** Mounts quick search, or with `{ githubPane: true }` the Issues tab, where an issue can be edited. */
export function setup(api: AnyApi, workspaces: AnyApi[] = [jiraInbox], props: { githubPane?: boolean } = {}) {
  const store = useAppStore();
  store.payload = {
    appState: {
      workspaces,
      activeWorkspaceId: "",
      activeProfileId: "default",
      profiles: [{ id: "default", name: "Default" }],
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
    },
  } as AnyApi;
  vi.spyOn(store, "getApi").mockReturnValue(api);
  const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
  const activateView = vi.spyOn(store, "activateView").mockResolvedValue();
  const wrapper = mount(JiraHeaderSearch, { attachTo: document.body, props });
  mountedWrappers.push(wrapper);
  return { store, wrapper, activateWorkspace, activateView };
}

export async function type(wrapper: ReturnType<typeof mount>, value: string, key = "Enter") {
  const input = wrapper.find("input");
  await input.setValue(value);
  await input.trigger("keydown", { key });
  await flushPromises();
}

/** Call first inside the suite of every test file of this suite. */
export function registerJiraHeaderSearchSuiteHooks(): void {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
    resetJiraNudgeThrottleForTests();
    resetJiraMyIssuesForTests();
  });
  afterEach(() => {
    mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    isMobileViewport.value = false;
    document.body.innerHTML = "";
    // The Issues tab saves its filters per connection; they must not leak into the next test.
    localStorage.clear();
  });
}
