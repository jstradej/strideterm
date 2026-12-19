import type { MenuItemConstructorOptions as Item } from "electron";
import { macCommanderCommands, commanderKeys, type MenuAction } from "./shared/menu-actions.js";

export function applicationMenu(mac: boolean, send: (action: MenuAction | "new-window") => void): Item[] {
  function action(label: string, command: MenuAction | "new-window", accelerator?: string): Item {
    return { label, accelerator, click: () => send(command) };
  }
  const alternatives: Partial<Record<keyof typeof commanderKeys, string>> = mac
    ? { F3: "Fn+F3 / ⌘Y", F4: "Fn+F4 / ⇧⌘E", F7: "⇧⌘N / ⇧⌘K", F8: "Delete" }
    : { F3: "Ctrl+Shift+Y", F4: "Ctrl+Shift+E", F7: "Ctrl+Shift+K", F8: "Delete" };
  const menu: Item[] = [];
  if (mac) {
    menu.push({
      role: "appMenu",
      submenu: [
        { role: "about" },
        { type: "separator" },
        action("Settings…", "settings", "Command+,"),
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    });
  }
  menu.push(
    {
      label: "File",
      submenu: [
        action("New Workspace…", "workspace"),
        // Cmd+Shift+N belongs to the active file panel on macOS.
        mac ? action("New Window…  (⇧⌘N)", "new-window") : action("New Window…", "new-window", "CmdOrCtrl+Shift+N"),
        { type: "separator" },
        action("Open Commander", "commander", "CmdOrCtrl+Shift+J"),
        action("Open Commander in New Window", "commander-window", "CmdOrCtrl+Alt+J"),
        // Global accelerators here would steal keys from terminals, editors and other panes.
        {
          label: "Commander",
          submenu: [
            ...(Object.keys(commanderKeys) as (keyof typeof commanderKeys)[]).map((key) =>
              action(`${commanderKeys[key]}${alternatives[key] ? " · " + alternatives[key] : ""}  (${key})`, key),
            ),
            ...(mac
              ? [
                  { type: "separator" as const },
                  ...(Object.keys(macCommanderCommands) as (keyof typeof macCommanderCommands)[]).map((command) => {
                    const { label, shortcut } = macCommanderCommands[command];
                    return action(label + "  (" + shortcut + ")", command);
                  }),
                ]
              : []),
          ],
        },
        { type: "separator" },
        ...(!mac ? [action("Settings…", "settings")] : []),
        { role: "close", label: "Close Window", accelerator: "CmdOrCtrl+Shift+W" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        action("Toggle Sidebar", "sidebar"),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "togglefullscreen" },
      ],
    },
  );
  if (mac) menu.push({ role: "windowMenu" });
  menu.push({ role: "help", submenu: [action("Keyboard Shortcuts and Help", "help")] });
  return menu;
}
