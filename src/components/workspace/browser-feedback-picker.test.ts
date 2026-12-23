import { describe, expect, it, vi } from "vitest";
import { sanitizeFeedbackText, browserPickerScript, pickerScriptSource } from "./browser-feedback-picker.js";

describe("browser feedback picker helpers", () => {
  it("flattens controls and bounds instruction text", () => {
    expect(sanitizeFeedbackText("  Fix\nthis\u0000 now  ")).toBe("Fix this now");
    expect(sanitizeFeedbackText("x".repeat(600))).toHaveLength(500);
  });

  it("returns a guest script that installs a cancellable element picker", () => {
    const source = pickerScriptSource();
    expect(source).toContain("preventDefault");
    expect(source).toContain("Escape");
    expect(source).toContain("input,textarea,select");
  });

  it("cancels the page click and returns sanitized element context", async () => {
    document.body.innerHTML =
      '<main><button class="primary">Save</button><form><input type="password" value="private"></form></main>';
    const pending = browserPickerScript();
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

  it("rejects editable content, disambiguates siblings and strips secrets, comments and handlers", async () => {
    document.body.innerHTML =
      '<section><span contenteditable>private</span></section><button class="edit">A</button><button class="edit" onclick="alert(1)">token=private<!-- private --></button>';
    const pending = browserPickerScript();
    document.querySelector("span")!.click();
    expect(document.querySelector("[data-strideterm-feedback-overlay]")).not.toBeNull();
    const target = document.querySelectorAll("button")[1];
    target.click();
    const result = await pending;
    expect(document.querySelector(result!.selector)).toBe(target);
    expect(result!.html).not.toMatch(/onclick|private/);
    expect(document.querySelector("[data-strideterm-feedback-overlay]")).toBeNull();
  });
});
