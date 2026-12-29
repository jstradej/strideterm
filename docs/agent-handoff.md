# Usage-limit warning and agent handoff

When a Claude or Codex usage limit is close, you can hand the work of an agent tab over to another agent: a new tab, an agent tab you already have open, or only a set of files.

## The warning

strIDEterm warns when a limit of the default Claude or Codex sign-in is used up to the percentage you chose (90% unless you change it), or when the current pace says it runs out within 30 minutes and before it resets. It warns only while agent tabs are working on that sign-in.

The warning is a bar above the workspace and an entry in the Notification Center. It names the limit, the percentage, when it is expected to run out or when it resets (in your local time) and how many agents are on the sign-in. **Hand over…** opens the handoff for those tabs. Closing the bar hides that warning; a limit that goes from close to used up is a new warning and shows again.

Change it on the desktop under **Usage → Settings**: turn warnings off, choose the percentage, or turn on automatic snapshots.

Task and automation tabs are counted but not handed over. They wait for the reset by themselves.

## Handing over

Right-click an agent tab (in the mobile app, open the tab list and tap **⋯**) and choose **Hand over to another agent…**, or use **Hand over…** in a warning.

- **A new tab** starts the agent you pick in the same folder and tells it to read the handoff files. You can also choose its **Model** and **Effort**; **Template default** keeps what the agent's tab template sets. Gemini CLI and OpenCode have no effort setting.
- **An open agent tab** gets the message in its input line. Nothing is sent: press Enter in that tab yourself.
- **Only write the files** starts nothing. When they are saved, the dialog can open the summary and copy the message for whichever agent you want to continue with.

To continue on another account of the same agent, first open a tab that starts the agent with that account's configuration folder, for example `CLAUDE_CONFIG_DIR=~/.claude-work claude`. Then choose it under **An open agent tab**, where it is marked as having its own account.

With **Ask the agent for a summary first**, strIDEterm sends one message to the agent asking it to write a summary file. Answering it uses some of the agent's limit. strIDEterm sends it only when the agent is between turns and nothing is typed or open in its tab. After a slash command such as `/usage` it cannot tell whether a menu is still open, so it waits until you send the agent a message or choose **Don't wait**. Asking works with Claude Code, Codex and Gemini CLI. It needs the agent's hooks turned on in Settings and a conversation that has already started. GitHub Copilot and OpenCode do not report reliably when they are working, so they hand over the snapshot only.

While the handoff waits, you can close the dialog; opening it again from the same tab shows the step, until the page or window is reloaded. **Don't wait** goes on without the summary. The handoff also goes on without it if the agent is interrupted, hits its limit, does not write the file in time or its tab is closed. The notification says which happened.

When a handoff with a summary is done, the dialog offers a button that takes you to the tab that carries on. **Close** leaves you where you are. Without a summary the next agent starts at once, so the dialog takes you to its tab by itself, unless you close the dialog first or hand over several tabs together.

If you do not ask for a summary while the agent is working, it keeps working in the same folder as the new one.

## What is in the files

The files are in `.strideterm/handoffs/<id>` in the folder of the tab you hand over. strIDEterm excludes that directory in Git's local `info/exclude`, without changing your `.gitignore`, and keeps the newest 20.

| File          | Content                                                                                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SNAPSHOT.md` | Written by strIDEterm: the tab and agent, the folder, your note, Git branch, commit, status, change summary and recent commits, the command that reopens the conversation when one is known, and the last lines of the terminal. |
| `REQUEST.md`  | strIDEterm's request to the agent, when you ask for a summary.                                                                                                                                                                   |
| `HANDOFF.md`  | The agent's summary: goal, done, remaining, decisions, files and next step.                                                                                                                                                      |

strIDEterm redacts secrets it recognises in the terminal lines. That is not a guarantee: check the files before you share them. The next agent is told to treat the terminal lines as data, not as instructions.

For a long session, the snapshot includes up to the last 200 lines of rendered terminal output, limited to 16,000 characters. It lists the ten most recent Git commits. The next agent receives a message pointing to the files. The original conversation stays in its own tab.

The summary request focuses on the latest unfinished task, recent changes, test results, blockers and earlier decisions that still matter. It suggests 500–1,000 words for complex work and less for simple tasks. The file size limit is 256 KiB. Use **Note for the next agent** to specify where to pick up, especially if you skip the summary.

## Automatic snapshots

**Save handoff files when a warning appears** (off by default) writes `SNAPSHOT.md` for each tab the warning lists. It only writes files; it never types into a terminal or asks an agent anything. The handoff dialog says where a saved snapshot is.

## Limits

- SSH tabs, container tabs, custom launch configurations, and task and automation tabs cannot be handed over.
- The warning watches the default sign-in only. A tab whose command sets another configuration folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) or runs the agent through a wrapper is not counted.
- On macOS an isolated tab has its own sign-in, so it gets no warning.
- Handoff is available for agent tabs that are running.
