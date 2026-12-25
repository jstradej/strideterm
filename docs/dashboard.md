# Dashboard

The dashboard shows what is going on in the current profile on one page. It opens in place of your terminals. The sidebar and the notification dock stay where they are.

## Open and leave

- Select **Dashboard** in the sidebar, or press **Ctrl+Shift+H** (**Cmd+Shift+H** on macOS).
- To go back, click any workspace or tab in the sidebar, or press the shortcut again. **Ctrl/Cmd+W** also returns.

When you come back, the page is at the same scroll position and the same lists are expanded.

## What is on the page

The four numbers at the top are always in the same order. Select one to jump to its section.

| Number    | Section            | What it lists                                                            |
| --------- | ------------------ | ------------------------------------------------------------------------ |
| Needs you | Needs you          | Agents waiting for your answer or permission                             |
| To review | Ready to review    | Finished runs you have not opened yet                                    |
| Running   | Running now        | Running tasks and terminal sessions, then paused or failed tasks         |
| Unmerged  | Unmerged worktrees | Checkouts with commits or changes that are not in the default branch yet |

Below are **Usage limits** and **Continue**, your four most recently used workspaces.

A request or a result opens in the notification dock, next to the dashboard. Other rows open their workspace.

## Unmerged worktrees

The list is checked when you open the dashboard and every minute while it stays open. An age shown in amber means the checkout has had no activity for 14 days or more. A checkout without its own workspace opens the workspace of its repository.

If a paired computer runs an older version of strIDEterm, this section says it is not available on that host.

## Customize

Select **Customize**, or open **Settings → Appearance → Dashboard**. You can hide sections and open the dashboard on startup. **Needs you** always stays. These choices are saved on the device you are using.
