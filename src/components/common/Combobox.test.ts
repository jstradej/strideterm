import { afterEach, describe, expect, test } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import Combobox from "./Combobox.vue";

const options = [
  { value: "acme/web-app", label: "acme/web-app", hint: "main" },
  { value: "acme/web", label: "acme/web", hint: "trunk" },
  { value: "other/acme-web", label: "other/acme-web" },
];

afterEach(() => {
  document.body.innerHTML = "";
});

function mountCombobox(props: Record<string, unknown> = {}) {
  return mount(Combobox, {
    props: { modelValue: "", options, ...props },
    attrs: { maxlength: "200", "data-testid": "repo", class: "host-class" },
    attachTo: document.body,
  });
}

function optionLabels(): string[] {
  return [...document.body.querySelectorAll("[role=option] .combobox__label")].map((el) => el.textContent!.trim());
}

describe("Combobox", () => {
  test("passes attributes to the input and the class to the root", () => {
    const wrapper = mountCombobox();
    expect(wrapper.classes()).toContain("host-class");
    expect(wrapper.get("input").attributes()).toMatchObject({ maxlength: "200", "data-testid": "repo" });
    expect(wrapper.get("input").classes()).not.toContain("host-class");
  });

  test("opening shows every option with its hint", async () => {
    const wrapper = mountCombobox();
    await wrapper.get("input").trigger("focus");
    expect(optionLabels()).toEqual(["acme/web-app", "acme/web", "other/acme-web"]);
    expect(document.body.querySelector("[role=option] .combobox__hint")!.textContent).toBe("main");
    expect(wrapper.get("input").attributes("aria-expanded")).toBe("true");
    expect(wrapper.emitted("open")).toHaveLength(1);
  });

  test("typing filters case-insensitively and ranks exact, then prefix matches first", async () => {
    const wrapper = mountCombobox();
    await wrapper.get("input").setValue("ACME/WEB");
    expect(optionLabels()).toEqual(["acme/web", "acme/web-app"]);
    await wrapper.get("input").setValue("acme");
    expect(optionLabels()).toEqual(["acme/web-app", "acme/web", "other/acme-web"]);
    await wrapper.get("input").setValue("ACME-");
    expect(optionLabels()).toEqual(["other/acme-web"]);
  });

  test("keeps free text that matches nothing and offers the custom row", async () => {
    const wrapper = mountCombobox({ customLabel: (text: string) => `Use "${text}"` });
    await wrapper.get("input").setValue("someone/else");
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["someone/else"]);
    expect([...document.body.querySelectorAll("[role=option]")].map((el) => el.textContent!.trim())).toEqual([
      'Use "someone/else"',
    ]);
  });

  test("arrow keys move the active option and Enter picks it", async () => {
    const wrapper = mountCombobox();
    const input = wrapper.get("input");
    await input.trigger("keydown", { key: "ArrowDown" });
    await input.trigger("keydown", { key: "ArrowDown" });
    expect(input.attributes("aria-activedescendant")).toMatch(/-opt-1$/);
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["acme/web"]);
    expect(wrapper.emitted("commit")!.at(-1)).toEqual(["acme/web", "pick"]);
    expect(document.body.querySelector("[role=listbox]")).toBeNull();
  });

  test("picking a row with the mouse emits the value and commit", async () => {
    const wrapper = mountCombobox();
    await wrapper.get("input").trigger("focus");
    document.body.querySelectorAll("[role=option]")[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["other/acme-web"]);
    expect(wrapper.emitted("commit")!.at(-1)).toEqual(["other/acme-web", "pick"]);
  });

  test("Escape closes the list without reaching the parent, then passes through", async () => {
    const wrapper = mountCombobox();
    let reached = 0;
    wrapper.element.addEventListener("keydown", () => reached++);
    await wrapper.get("input").trigger("focus");
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(document.body.querySelector("[role=listbox]")).toBeNull();
    expect(reached).toBe(0);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(reached).toBe(1);
  });

  describe("without auto-activation (free text first)", () => {
    test("typing highlights nothing and Enter keeps the typed text and reaches the form", async () => {
      const wrapper = mountCombobox({ autoActivate: false });
      const input = wrapper.get("input");
      await input.setValue("acme/we");
      expect(input.attributes("aria-activedescendant")).toBeUndefined();
      const enter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });
      input.element.dispatchEvent(enter);
      await wrapper.vm.$nextTick();
      expect(enter.defaultPrevented).toBe(false);
      expect(wrapper.emitted("update:modelValue")!.at(-1)).toEqual(["acme/we"]);
      expect(wrapper.emitted("commit")!.at(-1)).toEqual(["acme/we", "text"]);
      expect(document.body.querySelector("[role=listbox]")).toBeNull();
    });

    test("opening on a listed value highlights nothing, so Enter still submits the form", async () => {
      const wrapper = mountCombobox({ autoActivate: false, modelValue: "acme/web" });
      const input = wrapper.get("input");
      await input.trigger("focus");
      expect(document.body.querySelector("[aria-selected=true]")!.textContent).toContain("acme/web");
      expect(input.attributes("aria-activedescendant")).toBeUndefined();
      const enter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });
      input.element.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(false);
      expect(wrapper.emitted("commit")).toBeUndefined();
    });

    test("an empty emptyText hides the list when nothing matches", async () => {
      const wrapper = mountCombobox({ autoActivate: false, emptyText: "" });
      await wrapper.get("input").setValue("zzz");
      expect(document.body.querySelector("[role=listbox]")).toBeNull();
      expect(wrapper.get("input").attributes("aria-expanded")).toBe("false");
    });
  });

  test("shows loading and status rows that cannot be picked", async () => {
    const wrapper = mountCombobox({ options: [], loading: true, loadingText: "Loading repositories…" });
    await wrapper.get("input").trigger("focus");
    expect(document.body.querySelector(".combobox__status")!.textContent).toBe("Loading repositories…");
    await wrapper.setProps(<never>{ loading: false, statusText: "Could not load" });
    expect(document.body.querySelector(".combobox__status")!.textContent).toBe("Could not load");
    expect(document.body.querySelectorAll("[role=option]")).toHaveLength(0);
  });

  test("commits a changed value on blur, but not an invalid one", async () => {
    const wrapper = mountCombobox();
    await wrapper.get("input").setValue("acme/new");
    await wrapper.get("input").trigger("blur");
    expect(wrapper.emitted("commit")).toEqual([["acme/new", "text"]]);
    await wrapper.setProps(<never>{ invalid: true });
    await wrapper.get("input").setValue("bad value");
    await wrapper.get("input").trigger("blur");
    expect(wrapper.emitted("commit")).toEqual([["acme/new", "text"]]);
  });

  test("typed text is committed on blur even when a v-model parent echoes (and trims) it", async () => {
    const value = ref("acme/old");
    const commits: string[] = [];
    const Host = defineComponent(
      () => () =>
        h(Combobox, {
          modelValue: value.value,
          options,
          "onUpdate:modelValue": (next: string) => (value.value = next.trim()),
          onCommit: (next: string) => commits.push(next),
        }),
    );
    const wrapper = mount(Host, { attachTo: document.body });
    const input = wrapper.get("input");
    input.element.focus();
    await input.setValue("acme/typed ");
    expect(value.value).toBe("acme/typed");
    input.element.blur();
    await input.trigger("blur");
    expect(commits).toEqual(["acme/typed"]);
    value.value = "acme/external";
    await wrapper.vm.$nextTick();
    expect(input.element.value).toBe("acme/external");
    await input.trigger("blur");
    expect(commits).toEqual(["acme/typed"]);
  });

  test("caps the rendered rows", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ value: `o/r${i}`, label: `o/r${i}` }));
    const wrapper = mountCombobox({ options: many, maxRows: 10 });
    await wrapper.get("input").trigger("focus");
    expect(document.body.querySelectorAll("[role=option]")).toHaveLength(10);
  });
});
