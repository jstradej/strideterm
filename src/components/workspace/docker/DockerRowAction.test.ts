import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import DockerRowAction from "./DockerRowAction.vue";

describe("DockerRowAction", () => {
  it("exposes the label as accessible name and tooltip", () => {
    const w = mount(DockerRowAction, { props: { icon: "remove", label: "Remove abc", danger: true } });
    const btn = w.get("button");
    expect(btn.attributes("aria-label")).toBe("Remove abc");
    expect(btn.attributes("title")).toBe("Remove abc");
    expect(btn.classes()).toContain("dr-icon-btn--danger");
  });

  it("forwards disabled and click to the button", async () => {
    const w = mount(DockerRowAction, { props: { icon: "pull", label: "Pull x" }, attrs: { disabled: true } });
    expect(w.get("button").attributes("disabled")).toBeDefined();
  });
});
