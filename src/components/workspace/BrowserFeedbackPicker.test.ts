import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import BrowserFeedbackPicker from "./BrowserFeedbackPicker.vue";

describe("BrowserFeedbackPicker", () => {
  it("captures a selected crop and requires explicit confirmation", async () => {
    const selection = {
      selector: "main > button",
      html: "<button>Save</button>",
      rect: { x: 2, y: 3, width: 40, height: 24 },
    };
    const webview = Object.assign(document.createElement("div"), {
      executeJavaScript: vi.fn(async () => selection),
      capturePage: vi.fn(async () => ({ toDataURL: () => "data:image/png;base64,shot" })),
    });
    const wrapper = mount(BrowserFeedbackPicker, {
      props: { targets: [{ id: "ws:agent", label: "Worker", provider: "codex" }], webview: webview as never },
    });
    await vi.waitFor(() => expect(webview.capturePage).toHaveBeenCalledWith(selection.rect));
    expect(wrapper.emitted("confirmed")).toBeUndefined();
    await wrapper.get("textarea:not([readonly])").setValue("Please fix spacing\nplease inspect");
    await wrapper.get("button.button:not([aria-label])").trigger("click");
    const payload = wrapper.emitted("confirmed")?.[0]?.[0] as Record<string, string>;
    expect(payload).toEqual({
      targetId: "ws:agent",
      screenshot: "data:image/png;base64,shot",
      selector: selection.selector,
      html: selection.html,
      instruction: "Please fix spacing please inspect",
    });
    wrapper.unmount();
  });

  it("cancels picker on Escape from the guest document", async () => {
    const webview = Object.assign(document.createElement("div"), {
      executeJavaScript: vi.fn(async () => null),
      capturePage: vi.fn(),
    });
    const wrapper = mount(BrowserFeedbackPicker, {
      props: { targets: [{ id: "ws:agent", label: "Worker", provider: "codex" }], webview: webview as never },
    });
    await vi.waitFor(() => expect(wrapper.emitted("cancelled")).toBeTruthy());
    wrapper.unmount();
  });
});
