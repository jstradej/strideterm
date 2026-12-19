import type { IVtExtensions } from "@xterm/xterm";

// Keep the same input and reply protocols in workspace and Docker terminals.
// In particular, a replay must not subscribe a viewer to theme changes.
export const terminalVtExtensions: IVtExtensions = {
  colorSchemeQuery: false,
  kittyKeyboard: false,
  win32InputMode: false,
};
