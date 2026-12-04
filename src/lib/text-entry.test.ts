import { describe, expect, it } from "vitest";
import { isTextEntryTarget } from "./text-entry.js";

function element(html: string, selector: string): Element {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.querySelector(selector)!;
}

describe("isTextEntryTarget", () => {
  it.each([
    ["an input", "<input>", "input"],
    ["a textarea", "<textarea></textarea>", "textarea"],
    ["inside editable content", "<div contenteditable='true'><b>x</b></div>", "b"],
    ["plaintext-only editable content", "<div contenteditable='plaintext-only'></div>", "div"],
    ["inside a Monaco editor", "<div class='monaco-editor'><div class='view-line'></div></div>", ".view-line"],
  ])("counts %s as text entry", (_name, html, selector) => {
    expect(isTextEntryTarget(element(html, selector))).toBe(true);
  });

  it.each([
    ["a button", "<button>x</button>", "button"],
    ["a list row", "<div role='listitem' tabindex='0'>x</div>", "div"],
    ["content marked not editable", "<div contenteditable='false'>x</div>", "div"],
  ])("does not count %s as text entry", (_name, html, selector) => {
    expect(isTextEntryTarget(element(html, selector))).toBe(false);
  });

  it("does not count a non-element target", () => {
    expect(isTextEntryTarget(null)).toBe(false);
    expect(isTextEntryTarget(window)).toBe(false);
  });
});
