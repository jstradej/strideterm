import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { nextTick } from "vue";
import NewWorkspacePicker from "./NewWorkspacePicker.vue";

describe("NewWorkspacePicker workspace templates", () => {
  it("requires reviewing and confirms edited commands before choosing a directory", async () => {
    const wrapper = mount(NewWorkspacePicker, {
      props: {
        workspaceTemplates: [
          {
            version: 1,
            name: "Web app",
            icon: "🌐",
            color: "#123456",
            panels: [{ title: "Server", command: "npm run dev" }],
            splitLayout: null,
            splitViewIds: [],
            unsupported: [],
          },
        ],
      },
    });
    await nextTick();
    await wrapper.get(".saved-template__open").trigger("click");
    const command = wrapper.get("textarea");
    await command.setValue("npm run dev -- --host 127.0.0.1");
    await wrapper.get(".button--primary").trigger("click");
    expect(wrapper.emitted("pick-template")?.[0]?.[0]).toMatchObject({
      name: "Web app",
      panels: [{ title: "Server", command: "npm run dev -- --host 127.0.0.1" }],
    });
  });
});

it("keeps local templates and imports hidden on other hosts", async () => {
  const picker = mount(NewWorkspacePicker, { props: { templatesEnabled: false } });
  expect(picker.find('input[type="file"]').exists()).toBe(false);
  expect(picker.text()).not.toContain("Import JSON");
  expect(picker.text()).toContain("Workspace from a folder");
  picker.unmount();
});

it("requires a fresh startup choice for each review", async () => {
  const template = {
    version: 1 as const,
    name: "Test",
    icon: "",
    color: "#123456",
    panels: [{ title: "Build", command: "npm run build" }],
    splitLayout: null,
    splitViewIds: [],
    unsupported: [],
  };
  const picker = mount(NewWorkspacePicker, { props: { workspaceTemplates: [template] } });
  await nextTick();
  await picker.get(".saved-template__open").trigger("click");
  await picker.get('input[type="checkbox"]').setValue(true);
  await picker.get(".button--primary").trigger("click");
  expect(picker.emitted("pick-template")?.[0][0]).toMatchObject({ panels: [{ startup: "default" }] });
  await picker.get(".template-review .button--ghost").trigger("click");
  await picker.get(".saved-template__open").trigger("click");
  await picker.get(".button--primary").trigger("click");
  expect(picker.emitted("pick-template")?.[1][0]).toMatchObject({ panels: [{ startup: "manual" }] });
  picker.unmount();
});
