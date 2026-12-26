import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useAppStore } from "../../stores/app.js";
import SshKeyGenerateDialog from "./SshKeyGenerateDialog.vue";

describe("SshKeyGenerateDialog", () => {
  beforeEach(() => setActivePinia(createPinia()));

  test("footer Cancel keeps an unfinished key draft when discard is declined", async () => {
    const app = useAppStore();
    const confirmInApp = vi.spyOn(app, "confirmInApp").mockResolvedValue(false);
    const wrapper = mount(SshKeyGenerateDialog);
    expect(wrapper.find(".dialog__header button").exists()).toBe(false);
    const commentInput = wrapper.get('input[placeholder="e.g. user@laptop"]');
    await commentInput.setValue("unfinished key");

    await wrapper.get(".dialog__footer button.button--ghost").trigger("click");

    expect(confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ cancelLabel: "Keep editing", confirmLabel: "Discard changes" }),
    );
    expect(wrapper.emitted("cancel")).toBeFalsy();
    expect((commentInput.element as HTMLInputElement).value).toBe("unfinished key");
    wrapper.unmount();
  });

  test("lists the key types from the safest and explains the chosen one", async () => {
    const wrapper = mount(SshKeyGenerateDialog, { attachTo: document.body });
    const hint = () => wrapper.get('[data-testid="key-type-hint"]').text();
    expect(hint()).toContain("a weak generator cannot leak the key");
    await wrapper.get(".custom-select__button").trigger("click");
    const options = [...document.querySelectorAll(".custom-select__option")];
    expect(options.map((option) => option.textContent?.trim().split(" ")[0])).toEqual(["Ed25519", "ECDSA", "RSA"]);
    options[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(hint()).toContain("Almost every server accepts it");
    wrapper.unmount();
  });

  test.each([
    [undefined, "Back to keys"],
    ["Back to host", "Back to host"],
  ])(
    "embedded editor with backLabel %s returns via %s and keeps Generate in the footer",
    async (backLabel, expectedLabel) => {
      const wrapper = mount(SshKeyGenerateDialog, { props: { embedded: true, backLabel } });
      const header = wrapper.get(".dialog__header");
      const back = header.get("button:first-child");
      expect(back.attributes("aria-label")).toBe(expectedLabel);
      expect(back.attributes("title")).toBe(expectedLabel);
      expect(header.get("h2").text()).toBe("Generate Key");
      expect(header.findAll("button")).toHaveLength(1);
      expect(wrapper.findAll(".dialog__footer button").map((button) => button.text())).toEqual(["Generate"]);
      await back.trigger("click");
      expect(wrapper.emitted("cancel")).toHaveLength(1);
      wrapper.unmount();
    },
  );
});
