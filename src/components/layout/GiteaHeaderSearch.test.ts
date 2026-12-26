import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, test, vi } from "vitest";
import GiteaHeaderSearch from "./GiteaHeaderSearch.vue";
import CustomSelect from "../common/CustomSelect.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const button = (wrapper: ReturnType<typeof mount>, label: string) =>
  wrapper.findAll("button").find((candidate) => candidate.text() === label);
const titleField = (wrapper: ReturnType<typeof mount>) =>
  wrapper.find('form input[type="text"]').element as HTMLInputElement;

async function open(query: string, create: () => Promise<unknown>, repositories = ["team/service"]) {
  const store = useAppStore();
  store.payload = {
    appState: {
      workspaces: [],
      settings: { integrations: { gitea: { connections: [{ id: "gt", profileId: "default", enabled: true }] } } },
    },
  } as Any;
  const request = vi.spyOn(store, "giteaRequest").mockImplementation((async (input: Any) => {
    if (input.operation === "repositories") return { repositories: repositories.map((fullName) => ({ fullName })) };
    if (input.operation === "create-issue") return create();
    if (input.operation === "issue")
      return { issue: { number: 9, title: "Login fails", state: "open", body: "Steps" } };
    return { items: [], partial: false };
  }) as Any);
  const wrapper = mount(GiteaHeaderSearch, { props: { query, profileId: "default" } });
  await flushPromises();
  return { wrapper, request };
}

beforeEach(() => {
  setActivePinia(createPinia());
  (window as Any).strideterm = { startupFlags: { windowId: "win-test" }, logRenderer: vi.fn() };
});

test("creates an issue with the searched text as its title and opens it", async () => {
  const toast = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
  const { wrapper, request } = await open("Login fails", async () => ({
    number: 9,
    title: "Login fails",
    state: "open",
    html_url: "https://gitea.example/team/service/issues/9",
  }));
  await button(wrapper, "New issue")!.trigger("click");
  expect(titleField(wrapper).value).toBe("Login fails");
  await wrapper.find("textarea").setValue("Steps");
  await wrapper.find("form").trigger("submit");
  await flushPromises();
  expect(request).toHaveBeenCalledWith({
    operation: "create-issue",
    connectionId: "gt",
    repository: "team/service",
    title: "Login fails",
    body: "Steps",
  });
  expect(toast).toHaveBeenCalledWith({ title: "Issue created", body: "team/service#9" });
  expect(wrapper.find("form").exists()).toBe(false);
  expect(wrapper.find("h3").text()).toBe("Login fails");
  wrapper.unmount();
});

test("leaves the title empty for a reference and asks for a repository when there are several", async () => {
  const { wrapper } = await open("team/service#3", vi.fn(), ["team/service", "team/web"]);
  await button(wrapper, "New issue")!.trigger("click");
  expect(titleField(wrapper).value).toBe("");
  const props = wrapper.findAllComponents(CustomSelect).map((item) => item.props() as Record<string, unknown>);
  expect(props.find((item) => item.ariaLabel === "Repository")!.modelValue).toBe("");
  wrapper.unmount();
});

test.each([
  ["Gitea request failed (422): title is required", false],
  ["Gitea may have accepted the issue creation. Check the repository before creating another issue.", true],
])("shows and reports a failed creation and keeps the text: %s", async (message, uncertain) => {
  const showError = vi.spyOn(useNotificationStore(), "showError");
  const { wrapper } = await open("Login fails", async () => {
    throw new Error(message);
  });
  await button(wrapper, "New issue")!.trigger("click");
  await wrapper.find("textarea").setValue("Steps");
  await wrapper.find("form").trigger("submit");
  await flushPromises();
  expect(wrapper.find('form [role="alert"]').text()).toContain(message);
  // The form shows it, so no toast covers the form; the failure still reaches strideterm.log.
  expect(showError).not.toHaveBeenCalled();
  expect(JSON.stringify((window as Any).strideterm.logRenderer.mock.calls)).toContain("issue creation failed");
  expect(titleField(wrapper).value).toBe("Login fails");
  expect((wrapper.find("textarea").element as HTMLTextAreaElement).value).toBe("Steps");
  expect(wrapper.find('form [type="submit"]').attributes("disabled") !== undefined).toBe(uncertain);
  wrapper.unmount();
});

test("reports a creation that fails after the search was closed", async () => {
  const showError = vi.spyOn(useNotificationStore(), "showError");
  let fail: (cause: Error) => void = () => {};
  const { wrapper } = await open("Login fails", () => new Promise((_, reject) => (fail = reject)));
  await button(wrapper, "New issue")!.trigger("click");
  await wrapper.find("form").trigger("submit");
  wrapper.unmount();
  fail(new Error("Gitea request failed (422)"));
  await flushPromises();
  expect(showError).toHaveBeenCalledExactlyOnceWith(
    "Could not create the Gitea issue",
    expect.stringContaining("Gitea request failed (422)"),
  );
});
