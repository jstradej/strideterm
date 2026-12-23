import { describe, expect, it, vi } from "vitest";
import { sanitizeFeedbackText, browserPickerScript, pickerScriptSource, type BrowserFeedbackSelection } from "./browser-feedback-picker.js";

describe("browser feedback picker helpers", () => {
  it("flattens controls and bounds instruction text", () => {
    expect(sanitizeFeedbackText("  Fix\nthis\u0000 now  ")).toBe("Fix this now");
    expect(sanitizeFeedbackText("x".repeat(600))).toHaveLength(500);
  });

  it("returns a guest script that installs a cancellable element picker", () => {
    const source = `(${browserPickerScript.toString()})()`;
    expect(source).toContain("preventDefault");
    expect(source).toContain("Escape");
    expect(source).toContain("input,textarea,select");
  });

  it("cancels the page click and returns sanitized element context", async () => {
    document.body.innerHTML = '<main><button class="primary">Save</button><form><input type="password" value="private"></form></main>';
    const pending = (0, eval)(pickerScriptSource()) as Promise<BrowserFeedbackSelection | null>;
    const button = document.querySelector("button")!;
    const pageAction = vi.fn();
    button.addEventListener("click", pageAction);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    button.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(pageAction).not.toHaveBeenCalled();
    const picked = await pending;
    expect(picked?.selector).toContain("button.primary");
    expect(picked?.html).toContain("Save");
    expect(picked?.html).not.toContain("password");
    expect(picked?.html).not.toContain("private");
  });

  it("keeps the typed selection contract small", () => {
    const selected: BrowserFeedbackSelection = {
      selector: "main > button.primary",
      html: '<button class="primary">Save</button>',
      rect: { x: 1, y: 2, width: 30, height: 20 },
    };
    expect(selected.rect.width).toBe(30);
  });
});
