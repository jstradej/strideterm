import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import SettingsJiraAgentAttachments from "./SettingsJiraAgentAttachments.vue";
import { apiKey } from "../../../types/keys.js";
import { provideSettingsAutosave } from "../../../composables/useSettingsAutosave.js";
import { jiraAgentAttachmentLimitsSchema } from "../../../../electron/backend/ipc-schemas.js";

type AutosaveGroup = ReturnType<typeof provideSettingsAutosave>;
function mountSection(api: Record<string, unknown>, value = { maxFiles: 20, maxMegabytes: 30 }) {
  let autosave!: AutosaveGroup;
  const Host = defineComponent({
    props: { value: { type: Object, default: () => value } },
    setup(hostProps) {
      autosave = provideSettingsAutosave();
      return () => h(SettingsJiraAgentAttachments, { value: hostProps.value });
    },
  });
  const wrapper = mount(Host, { props: { value }, global: { provide: { [apiKey]: api } } });
  return { wrapper, autosave: () => autosave };
}

describe("SettingsJiraAgentAttachments", () => {
  beforeEach(() => setActivePinia(createPinia()));

  test("shows saved limits and autosaves validated normalized values", async () => {
    const setJiraAgentAttachmentLimits = vi.fn(async (_payload: unknown) => ({}));
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraAgentAttachmentLimits });
    const files = wrapper.get('[data-testid="jira-agent-attachments-files"]');
    expect((files.element as HTMLInputElement).value).toBe("20");
    await files.setValue("9999");
    await files.trigger("change");
    expect((files.element as HTMLInputElement).value).toBe("500");
    expect(await autosave().flush()).toBe(true);
    await flushPromises();
    expect(setJiraAgentAttachmentLimits).toHaveBeenLastCalledWith({ maxFiles: 500 });
    for (const [payload] of setJiraAgentAttachmentLimits.mock.calls)
      expect(jiraAgentAttachmentLimitsSchema.safeParse(payload).success).toBe(true);
    expect(autosave().status.value).toBe("saved");
    wrapper.unmount();
  });

  test("keeps failed input and retries it without waiting for a broadcast", async () => {
    const setJiraAgentAttachmentLimits = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce({});
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraAgentAttachmentLimits });
    const megabytes = wrapper.get('[data-testid="jira-agent-attachments-megabytes"]');
    await megabytes.setValue("80");
    await megabytes.trigger("change");
    expect(await autosave().flush()).toBe(false);
    await flushPromises();
    expect(autosave().status.value).toBe("error");
    expect((megabytes.element as HTMLInputElement).value).toBe("80");
    expect(await autosave().flush()).toBe(true);
    await flushPromises();
    expect(setJiraAgentAttachmentLimits).toHaveBeenCalledTimes(2);
    expect(setJiraAgentAttachmentLimits).toHaveBeenLastCalledWith({ maxMegabytes: 80 });
    expect(autosave().status.value).toBe("saved");
    wrapper.unmount();
  });

  test("does not clobber a dirty draft when props receive an update", async () => {
    const setJiraAgentAttachmentLimits = vi.fn(async (_payload: unknown) => ({}));
    const { wrapper, autosave } = mountSection({ isRemote: false, setJiraAgentAttachmentLimits });
    const files = wrapper.get('[data-testid="jira-agent-attachments-files"]');
    await files.setValue("40");
    await wrapper.setProps({ value: { maxFiles: 10, maxMegabytes: 25 } });
    expect((files.element as HTMLInputElement).value).toBe("40");
    await autosave().flush();
    await flushPromises();
    expect(setJiraAgentAttachmentLimits).toHaveBeenCalledWith({ maxFiles: 40 });
    wrapper.unmount();
  });

  test("a remote client sees controls disabled and cannot save", async () => {
    const setJiraAgentAttachmentLimits = vi.fn();
    const { wrapper, autosave } = mountSection({ isRemote: true });
    const files = wrapper.get('[data-testid="jira-agent-attachments-files"]');
    expect(files.attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("Desktop only");
    expect(await autosave().flush()).toBe(true);
    expect(setJiraAgentAttachmentLimits).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
