import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { nextTick } from "vue";
import NewWorkspacePicker from "./NewWorkspacePicker.vue";

describe("NewWorkspacePicker workspace templates", () => {
  it("requires reviewing and confirms edited commands before choosing a directory", async () => {
    const wrapper = mount(NewWorkspacePicker, { props: { workspaceTemplates: [{
      version: 1, name: "Web app", icon: "🌐", color: "#123456", panels: [{ title: "Server", command: "npm run dev" }],
      splitLayout: null, splitViewIds: [], unsupported: [],
    }] } });
    await nextTick();
    await wrapper.get(".saved-template__open").trigger("click");
    const command = wrapper.get("textarea");
    await command.setValue("npm run dev -- --host 127.0.0.1");
    await wrapper.get(".button--primary").trigger("click");
    expect(wrapper.emitted("pick-template")?.[0]?.[0]).toMatchObject({
      name: "Web app", panels: [{ title: "Server", command: "npm run dev -- --host 127.0.0.1" }],
    });
  });
});
