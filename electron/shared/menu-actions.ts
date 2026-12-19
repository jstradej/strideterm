export const commanderKeys = {
  F2: "Rename",
  F3: "Quick View",
  F4: "Edit",
  F5: "Copy",
  F6: "Move",
  F7: "New Folder",
  F8: "Delete",
} as const;

export const macCommanderCommands = {
  parent: { label: "Parent Folder", shortcut: "⌘↑", key: "ArrowUp" },
  open: { label: "Open", shortcut: "⌘↓", key: "ArrowDown" },
  copy: { label: "Copy Selection", shortcut: "⌘C", key: "c" },
  paste: { label: "Paste Here", shortcut: "⌘V", key: "v" },
  move: { label: "Move Here", shortcut: "⌥⌘V", key: "v" },
} as const;

export type MenuAction =
  | keyof typeof macCommanderCommands
  | "commander"
  | "commander-window"
  | "workspace"
  | "settings"
  | "sidebar"
  | "help"
  | keyof typeof commanderKeys;
