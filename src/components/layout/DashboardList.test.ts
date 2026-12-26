import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import DashboardList from "./DashboardList.vue";

const card = vi.fn(() => ({ title: "Full title", facts: [{ label: "Folder", value: "/repo" }] }));
const rows = [{ id: "one", title: "Row", card, open: () => {} }];

function mountList() {
  return mount(DashboardList, {
    attachTo: document.body,
    props: { section: "unmerged", heading: "Unmerged", empty: "", groups: [{ key: "all", rows }] },
    global: { stubs: { teleport: true } },
  });
}
async function rest() {
  vi.advanceTimersByTime(400);
  await nextTick();
}
const escape = (target: Element) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe("dashboard row hover card", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    card.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  /** jsdom does not track how focus arrived, so the test says it. */
  function focusVisible(value: boolean) {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? value : matches.call(this, selector);
    });
  }

  test("a touch opens nothing and the card is not even built", async () => {
    const wrapper = mountList();
    await wrapper.get(".item").trigger("pointerenter", { pointerType: "touch" });
    await rest();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    expect(card).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("focus from a click opens nothing", async () => {
    focusVisible(false);
    const wrapper = mountList();
    await wrapper.get(".item").trigger("focus");
    await rest();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    wrapper.unmount();
  });

  test("keyboard focus opens it; Escape closes it and is used up only then", async () => {
    focusVisible(true);
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    const wrapper = mountList();
    const button = wrapper.get(".item");
    await button.trigger("focus");
    await rest();
    const tooltip = wrapper.get('[role="tooltip"]');
    expect(tooltip.text()).toContain("/repo");
    expect(button.attributes("aria-describedby")).toBe(tooltip.attributes("id"));

    expect(escape(button.element).defaultPrevented).toBe(true);
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    expect(button.attributes("aria-describedby")).toBeUndefined();
    expect(outer).not.toHaveBeenCalled();

    expect(escape(button.element).defaultPrevented).toBe(false);
    expect(outer).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", outer);
    wrapper.unmount();
  });

  test("an Escape typed elsewhere closes the card and travels on", async () => {
    const wrapper = mountList();
    await wrapper.get(".item").trigger("pointerenter", { pointerType: "mouse" });
    await rest();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);
    expect(escape(document.body).defaultPrevented).toBe(false);
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    wrapper.unmount();
  });

  test("the card closes when its row disappears", async () => {
    const wrapper = mountList();
    await wrapper.get(".item").trigger("pointerenter", { pointerType: "mouse" });
    await rest();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);
    await wrapper.setProps({ groups: [{ key: "all", rows: [] }] } as never);
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    // And it does not come back with the row.
    await wrapper.setProps({ groups: [{ key: "all", rows }] } as never);
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
