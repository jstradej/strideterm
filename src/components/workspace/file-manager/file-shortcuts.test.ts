import { expect, it } from "vitest";
import { commanderActionKey, fileShortcut } from "./file-shortcuts.js";

it("describes both desktop launchers using the local keyboard", () => {
  for (const os of ["windows", "linux"] as const) {
    expect(fileShortcut("Shift+J", os)).toBe("Ctrl+Shift+J");
    expect(fileShortcut("Alt+J", os)).toBe("Ctrl+Alt+J");
  }
  expect(fileShortcut("Shift+J", "macos")).toBe("Cmd+Shift+J");
  expect(fileShortcut("Alt+J", "macos")).toBe("Cmd+Option+J");
});

it("routes function keys and local keyboard alternatives to the same actions", () => {
  const action = (init: KeyboardEventInit, mac = false) => commanderActionKey(new KeyboardEvent("keydown", init), mac);
  expect(action({ code: "F3" })).toBe("F3");
  expect(action({ key: "y", metaKey: true }, true)).toBe("F3");
  expect(action({ key: "Y", ctrlKey: true, shiftKey: true })).toBe("F3");
  expect(action({ key: "F4" })).toBe("F4");
  expect(action({ code: "KeyE", metaKey: true, shiftKey: true }, true)).toBe("F4");
  expect(action({ key: "F7" })).toBe("F7");
  expect(action({ key: "MediaTrackPrevious" }, true)).toBe("F7");
  expect(action({ key: "K", ctrlKey: true, shiftKey: true })).toBe("F7");
  expect(action({ key: "F4", shiftKey: true })).toBeUndefined();
  expect(action({ key: "F3", ctrlKey: true })).toBeUndefined();
  expect(action({ key: "E", metaKey: true, shiftKey: true })).toBeUndefined();
});
