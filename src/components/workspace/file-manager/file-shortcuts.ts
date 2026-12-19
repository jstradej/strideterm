import { detectDesktopOs, type DesktopOs } from "../../../lib/desktop-os.js";

// A remote workspace may run on a different OS from the keyboard in front of the user.
export function fileShortcut(keys: string, os: DesktopOs = detectDesktopOs()): string {
  return os === "macos" ? "Cmd+" + keys.replace("Alt+", "Option+") : "Ctrl+" + keys;
}

export const revealLabel = {
  windows: "Show in File Explorer",
  macos: "Show in Finder",
  linux: "Show in file manager",
}[detectDesktopOs()];

export const macKeyboard = detectDesktopOs() === "macos";
export const quickViewKeys = macKeyboard ? "F3 or Fn+F3, Cmd+Y" : "F3 or Ctrl+Shift+Y";
export const editKeys = macKeyboard ? "F4 or Fn+F4, Cmd+Shift+E" : "F4 or Ctrl+Shift+E";
export const newFolderKeys = macKeyboard ? "F7 or Fn+F7, Cmd+Shift+N or Cmd+Shift+K" : "F7 or Ctrl+Shift+K";

export function commanderActionKey(event: KeyboardEvent, mac = macKeyboard): "F3" | "F4" | "F7" | undefined {
  if (event.altKey || event.isComposing) return;
  if (isNewFolderKey(event, mac)) return "F7";
  if (event.ctrlKey || event.metaKey) {
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (event.shiftKey === !mac && (event.code === "KeyY" || key === "y")) return "F3";
    if (event.shiftKey && (event.code === "KeyE" || key === "e")) return "F4";
    return;
  }
  if (event.shiftKey) return;
  if (event.key === "F3" || event.code === "F3" || event.keyCode === 114) return "F3";
  if (event.key === "F4" || event.code === "F4" || event.keyCode === 115) return "F4";
}

export function isNewFolderKey(event: KeyboardEvent, mac = macKeyboard): boolean {
  if (event.altKey || event.isComposing) return false;
  if (mac && event.metaKey && event.shiftKey && (event.code === "KeyN" || event.key.toLowerCase() === "n")) return true;
  if (event.ctrlKey || event.metaKey)
    return event.shiftKey && (event.code === "KeyK" || event.key.toLowerCase() === "k");
  if (event.shiftKey) return false;
  return (
    event.key === "F7" ||
    event.code === "F7" ||
    event.keyCode === 118 ||
    (mac && (event.key === "MediaTrackPrevious" || event.code === "MediaTrackPrevious"))
  );
}
