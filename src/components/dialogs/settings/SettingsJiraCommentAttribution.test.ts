import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import SettingsJiraCommentAttribution from "./SettingsJiraCommentAttribution.vue";
import { apiKey } from "../../../types/keys.js";
import { provideSettingsAutosave } from "../../../composables/useSettingsAutosave.js";
import { jiraCommentAttributionSchema } from "../../../../electron/backend/ipc-schemas.js";

const value = { enabled: true, text: "On behalf of {user} via {account}", position: "before" as const };
const connections = [
  { accountPurpose: "personal", ownIdentity: { displayName: "Jaromír" } },
  { accountPurpose: "technical", verifiedIdentity: { displayName: "Deploy Bot" } },
];

type AutosaveGroup = ReturnType<typeof provideSettingsAutosave>;
function mountSection(api: Record<string, unknown>, props: Record<string, unknown> = {}) {
  let autosave!: AutosaveGroup;
  const Host = defineComponent({
    props: { value: { type: Object, default: () => value }, connections: { type: Array, default: () => connections } },
    setup(hostProps) {
      autosave = provideSettingsAutosave();
      return () => h(SettingsJiraCommentAttribution, { value: hostProps.value, connections: hostProps.connections });
    },
  });
  const wrapper = mount(Host, {
    props: { value, connections, ...props },
    global: { provide: { [apiKey]: api } },
  });
  return { wrapper, autosave: () => autosave };
}

describe("SettingsJiraCommentAttribution", () => {
  beforeEach(() => setActivePinia(createPinia()));

  test("renders the controls and a live example from the shared helper", async () => {
    const { wrapper } = mountSection({ isRemote: false, setJiraCommentAttribution: vi.fn() });
    expect(wrapper.text()).toContain("{user}");
    expect(wrapper.get('[data-testid="jira-attribution-example"]').text()).toBe(
      "On behalf of Jaromír via Deploy Bot\n\nDeployment completed.",
    );
    expect(wrapper.get(".comment-attribution__preview figcaption").text()).toBe("Preview of a comment");
    await wrapper.get('[data-testid="jira-attribution-after"]').setValue(true);
    expect(wrapper.get('[data-testid="jira-attribution-example"]').text()).toMatch(
      /Deployment completed\.\s+On behalf of Jaromír via Deploy Bot$/,
    );
    wrapper.unmount();
  });

  test("autosaves the latest combined draft through the dedicated API", async () => {
    const setJiraCommentAttribution = vi.fn(async (_payload: unknown) => ({}));
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraCommentAttribution });
    await wrapper.get('[data-testid="jira-attribution-after"]').setValue(true);
    await wrapper.get('[data-testid="jira-attribution-text"]').setValue("Sent by {account}");
    await wrapper.get('[data-testid="jira-attribution-enabled"]').setValue(false);
    expect(autosave().status.value).toBe("pending");
    expect(await autosave().flush()).toBe(true);
    await flushPromises();
    expect(setJiraCommentAttribution).toHaveBeenCalledTimes(1);
    expect(setJiraCommentAttribution).toHaveBeenLastCalledWith({
      enabled: false,
      text: "Sent by {account}",
      position: "after",
    });
    for (const [payload] of setJiraCommentAttribution.mock.calls)
      expect(jiraCommentAttributionSchema.safeParse(payload).success).toBe(true);
    expect(autosave().status.value).toBe("saved");
    wrapper.unmount();
  });

  test("does not replace a dirty draft with an incoming settings broadcast", async () => {
    const setJiraCommentAttribution = vi.fn(async (_payload: unknown) => ({}));
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraCommentAttribution });
    await wrapper.get('[data-testid="jira-attribution-text"]').setValue("Local draft");
    await wrapper.setProps({ value: { enabled: false, text: "Remote update", position: "after" } });
    expect((wrapper.get('[data-testid="jira-attribution-text"]').element as HTMLTextAreaElement).value).toBe(
      "Local draft",
    );
    await autosave().flush();
    await flushPromises();
    expect(setJiraCommentAttribution).toHaveBeenCalledWith({ text: "Local draft" });
    wrapper.unmount();
  });

  test("keeps failed values and the parent can retry them", async () => {
    const setJiraCommentAttribution = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce({});
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraCommentAttribution });
    await wrapper.get('[data-testid="jira-attribution-text"]').setValue("Keep this draft");
    expect(await autosave().flush()).toBe(false);
    await flushPromises();
    expect(autosave().status.value).toBe("error");
    expect(autosave().error.value).toContain("disk full");
    expect((wrapper.get('[data-testid="jira-attribution-text"]').element as HTMLTextAreaElement).value).toBe(
      "Keep this draft",
    );
    expect(await autosave().flush()).toBe(true);
    await flushPromises();
    expect(setJiraCommentAttribution).toHaveBeenCalledTimes(2);
    expect(autosave().status.value).toBe("saved");
    wrapper.unmount();
  });

  test("is disabled with a desktop-only hint on a remote client", async () => {
    const setJiraCommentAttribution = vi.fn();
    const { wrapper, autosave } = mountSection({ isRemote: true });
    for (const id of ["enabled", "text", "before", "after"])
      expect(wrapper.get(`[data-testid="jira-attribution-${id}"]`).attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("Desktop only");
    expect(await autosave().flush()).toBe(true);
    expect(setJiraCommentAttribution).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

test("the Jira inbox can retry a failed autosave without the Settings header", async () => {
  setActivePinia(createPinia());
  const setJiraCommentAttribution = vi.fn().mockRejectedValueOnce(new Error("Disk full")).mockResolvedValueOnce({});
  const wrapper = mount(SettingsJiraCommentAttribution, {
    props: { value },
    global: { provide: { [apiKey]: { setJiraCommentAttribution } } },
  });
  await wrapper.get("textarea").setValue("By {user}");
  await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain("Disk full"));
  await wrapper.get("button").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="status"]').text()).toBe("Saved");
  expect(setJiraCommentAttribution).toHaveBeenCalledTimes(2);
  wrapper.unmount();
});
