import { afterEach, describe, expect, test } from "vitest";
import { mount } from "@vue/test-utils";
import ModelCombobox from "./ModelCombobox.vue";

const options = [
  { id: "sonnet", name: "Sonnet" },
  { id: "opus", name: "Opus" },
  { id: "haiku", name: "Haiku" },
];

afterEach(() => {
  document.body.innerHTML = "";
});

function mountCombobox(modelValue = "sonnet") {
  return mount(ModelCombobox, { props: { modelValue, options }, attachTo: document.body });
}

function optionLabels(): string[] {
  return [...document.body.querySelectorAll("[role=option]")].map((el) => el.textContent!.trim());
}

describe("ModelCombobox", () => {
  test("opening with a value shows every option and marks the current one", async () => {
    const wrapper = mountCombobox("sonnet");
    await wrapper.get("input").trigger("focus");
    expect(optionLabels()).toEqual([
      "Default (the CLI picks the model)",
      "Sonnet (sonnet)",
      "Opus (opus)",
      "Haiku (haiku)",
    ]);
    expect(document.body.querySelector("[aria-selected=true]")!.textContent).toContain("sonnet");
    expect(wrapper.get("input").attributes("aria-expanded")).toBe("true");
  });

  test("the arrow button opens the full list", async () => {
    const wrapper = mountCombobox("opus");
    await wrapper.get(".model-combobox__toggle").trigger("click");
    expect(optionLabels()).toHaveLength(4);
  });

  test("typing filters the list and reopening shows everything again", async () => {
    const wrapper = mountCombobox("sonnet");
    await wrapper.get("input").trigger("focus");
    await wrapper.get("input").setValue("op");
    expect(optionLabels()).toEqual(["Opus (opus)", 'Use "op"']);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    expect(optionLabels()).toHaveLength(4);
  });

  test("offers Use for unknown text and emits it when picked", async () => {
    const wrapper = mountCombobox("");
    await wrapper.get("input").trigger("focus");
    await wrapper.get("input").setValue("my-model");
    expect(optionLabels()).toEqual(['Use "my-model"']);
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["my-model"]);
    expect(wrapper.emitted("commit")!.at(-1)).toEqual(["my-model"]);
  });

  test("an invalid id shows the rule and offers no Use row", async () => {
    const wrapper = mountCombobox("");
    await wrapper.get("input").setValue("opus[1m]");
    expect(wrapper.get(".model-combobox__error").text()).toContain("Model ids start with");
    expect(optionLabels().some((l) => l.startsWith("Use"))).toBe(false);
  });

  test("picking an option emits update:modelValue and closes the list", async () => {
    const wrapper = mountCombobox("sonnet");
    await wrapper.get("input").trigger("focus");
    await document.body
      .querySelectorAll("[role=option]")[2]
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["opus"]);
    expect(document.body.querySelector("[role=listbox]")).toBeNull();
  });

  test("the empty option selects the empty value", async () => {
    const wrapper = mountCombobox("sonnet");
    await wrapper.get("input").trigger("focus");
    await document.body
      .querySelectorAll("[role=option]")[0]
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual([""]);
  });

  test("arrow keys move the active option and Enter picks it", async () => {
    const wrapper = mountCombobox("sonnet");
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.get("input").attributes("aria-activedescendant")).toBeTruthy();
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["opus"]);
  });
});
