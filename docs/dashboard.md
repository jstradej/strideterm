# Dashboard

The dashboard shows what is going on in the current profile on one page. It opens in place of your terminals. The sidebar and the notification dock stay where they are.

## Open and leave

- Select **Dashboard** in the sidebar, or press **Ctrl+Shift+H** (**Cmd+Shift+H** on macOS).
- To go back, click any workspace or tab in the sidebar, or press the shortcut again. **Ctrl/Cmd+W** also returns.
- On a phone, tap the back arrow next to **Dashboard** to return to the workspace named below the heading. Your tab and unsent text stay in place. In the Android app, you can also use system Back with a compatible desktop.

When you come back, the page is at the same scroll position and the same details and lists are open.

## What is on the page

The page reads from top to bottom, with what matters most first:

1. **Four numbers.** They are always in the same order.
2. **Usage limits** of your agent accounts, side by side.
3. **Continue**, your four most recently used workspaces. **Agent done** with an age means an agent finished a turn there after you last did anything in the workspace.
4. **Unmerged worktrees.**

Select a number to see its details right below it. Select it again to close them. **Unmerged** jumps to the list at the bottom of the page.

| Number    | What it lists                                                            |
| --------- | ------------------------------------------------------------------------ |
| Needs you | Agents waiting for your answer or permission                             |
| To review | Finished runs you have not opened yet                                    |
| Running   | Running tasks and terminal sessions, then paused or failed tasks         |
| Unmerged  | Checkouts with commits or changes that are not in the default branch yet |

Until you open or close any details yourself, **Needs you** is already open whenever something is waiting for you as you come to the dashboard. A request that arrives while you are there only changes the number, so the page does not move under your hands.

A request or a result opens in the notification dock, next to the dashboard. Other rows open their workspace.

Point at any row, or move to it with **Tab**, to see more about it: the folder, the branch and the open tabs of a workspace, the latest commits of an unmerged worktree, the full text of a request or the assignment of a task.

## Unmerged worktrees

The list is checked when you open the dashboard and every minute while it stays open. An age shown in amber means the checkout has had no activity for 14 days or more. A checkout without its own workspace opens the workspace of its repository.

If a paired computer runs an older version of strIDEterm, this section says it is not available on that host.

## Customize

Select **Customize**, or open **Settings → Appearance → Dashboard**. You can hide sections and open the dashboard on startup. **Needs you** always stays. These choices are saved on the device you are using.
