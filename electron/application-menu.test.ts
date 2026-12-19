import type { MenuItemConstructorOptions as Item } from "electron";
import { describe, expect, it, vi } from "vitest";
import { applicationMenu } from "./application-menu.js";

function flatten(items: Item[]): Item[] {
  return items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])]);
}

describe.each([true, false])("desktop application menu (macOS = %s)", (mac) => {
  it("routes both launchers, settings and scoped Commander actions", () => {
    const send = vi.fn();
    const entries = flatten(applicationMenu(mac, send));
    function invoke(item?: Item) {
      expect(item?.click).toBeTypeOf("function");
      (item!.click as () => void)();
    }
    invoke(entries.find((item) => item.accelerator === "CmdOrCtrl+Shift+J"));
    invoke(entries.find((item) => item.accelerator === "CmdOrCtrl+Alt+J"));
    invoke(entries.find((item) => item.label === "Settings…"));
    expect(send.mock.calls).toEqual([["commander"], ["commander-window"], ["settings"]]);
    const newWindow = entries.find((item) => item.label?.startsWith("New Window"));
    expect(newWindow?.accelerator).toBe(mac ? undefined : "CmdOrCtrl+Shift+N");
    invoke(newWindow);
    expect(send).toHaveBeenLastCalledWith("new-window");
    for (const [label, command] of [
      ["⌘↑", "parent"],
      ["⌘↓", "open"],
      ["⌘C", "copy"],
      ["⌘V", "paste"],
      ["⌥⌘V", "move"],
    ]) {
      const entry = entries.find((item) => item.label?.endsWith("(" + label + ")"));
      if (!mac) expect(entry).toBeUndefined();
      else {
        expect(entry?.accelerator).toBeUndefined();
        invoke(entry);
        expect(send).toHaveBeenLastCalledWith(command);
      }
    }
    for (const key of ["F2", "F3", "F4", "F5", "F6", "F7", "F8"]) {
      const entry = entries.find((item) => item.label?.endsWith("(" + key + ")"));
      expect(entry?.accelerator).toBeUndefined();
      invoke(entry);
      expect(send).toHaveBeenLastCalledWith(key);
    }
  });
});
