# File editor tabs

The Files editor keeps open files as tabs for each workspace root. Select a tab to
switch files without losing its current editor draft.

- Use the pin button on a tab to keep it at the front. Pinned tabs stay open when
  using **Close all**, **Close unmodified**, or **Close others**.
- **Close others** keeps the active tab and pinned tabs. If another tab has
  unsaved changes, the action asks before discarding them. Cancelling leaves all
  tabs and drafts untouched.
- **Reopen closed** restores the most recently closed clean tab and returns the
  editor to its previous cursor position. Discarded unsaved drafts are never
  retained for reopening.

Reopen history keeps up to 20 files per workspace root for the current session.

## Share and open a line reference

In the Files editor, select text and right-click **Copy relative path with line numbers**. The command copies a reference such as `src/app.ts#L42-L58`. With no selection it copies the cursor line, for example `src/app.ts#L42`. Paths containing spaces are quoted.

On desktop, set **Settings → Terminal → File links** to open in Files and keep a Files tab in the workspace. Open a file reference in the terminal to select those lines. Compiler references such as `src/app.ts:42:5` place the cursor at the specified line and column. The app keeps your configured external opener if you use one.
