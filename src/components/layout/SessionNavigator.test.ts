import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import type { DefineComponent } from "vue";
import SessionNavigator from "./SessionNavigator.vue";

describe("SessionNavigator", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("focuses search when opened and closes on Escape", async () => {
    const Navigator = SessionNavigator as DefineComponent<{ open: boolean }>;
    const wrapper = mount(Navigator, { props: { open: false }, attachTo: document.body });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await wrapper.setProps({ open: true });
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(wrapper.get("input").element);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });
});
