# Notifications

Open the bell to see **Alerts** for the current profile. The badge adds up **Needs you** and **Ready to review**, even with the panel pinned. Hover over the bell for separate counts. A bell on a terminal tab shows where to switch directly.

## Coming back after an hour

Suppose Claude Code needs a choice of test suite, Codex finished work on the docs, and a test command exited with code 1. Two other terminals became idle. The bell shows **3** for one question and two results. The **Needs you** section shows **1** for the question that needs your input.

1. In **Needs you**, read the question, workspace, terminal and age. Choose **Open terminal** and answer there. The reminder moves to **Activity** when the agent reports progress. Opening the tab, moving through a menu or starting a draft keeps the question pending.
2. In **Ready to review**, choose **Open result** or visit the terminal directly. Opening a result moves it to **Activity** automatically. A failed command keeps its exit code in history. A newer result or question in the same terminal gets its own turn.
3. Expand **Activity** for idle terminals, routine checks, review updates and connections. **Clear activity** removes history in this profile and keeps requests, snoozed reminders and unreviewed results.

![One question from Backend API, two results to review including exit code 1, and two collapsed activity items.](images/notification-inbox.png)

## What counts as handled

- **Finished output** counts as reviewed when you open it from Alerts, a popup, the terminal tab or a workspace shortcut that lands on that terminal. You can also click or type in an already visible terminal. Restoring the app, receiving a result in a visible pane and selecting a row with **Next** all leave it in the queue.
- **Questions and permissions** clear when the source reports an answer or moves on. You can answer directly from the task dashboard, a permission dialog or the agent terminal. A failed or cancelled navigation leaves the request in place.
- **The checkmark** is a shortcut for something you have already handled. Use **Mark reviewed** to skip opening output you already know, or **Mark handled** if a terminal integration cannot report the answer. It never sends a reply or grants permission.

## Which action to take

| Situation                                     | What to do                                                                                                                                                                                                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent needs input or permission            | Read the prompt and choose **Open terminal**. For a longer message, expand **Full prompt**. An older popup opens the thread if the question has changed.                                                                                                        |
| Several agents need an answer                 | Requests with deadlines come first, followed by open questions in order of age, other waits and actionable failures. **Next** selects the next request or result. It leaves the active terminal unchanged. Pin the desktop panel to keep it open while working. |
| A Companion needs a decision                  | Choose **Answer** and respond in **Your decision** on the task dashboard. [Task runner](agent-task-runner.md)                                                                                                                                                   |
| A task reaches its round limit                | Choose **Open task**. Continuing or resetting the failed run on the dashboard clears its reminder.                                                                                                                                                              |
| A tab asks for network access or folder trust | Decide in the request itself. Network requests show their deadline when supplied and cannot be snoozed. An unanswered request expires and the connection is refused. [Agent isolation](agent-isolation.md)                                                      |
| A check or automation fails                   | Open the check or automation to investigate. **Acknowledge** clears the reminder. A successful retry can retire the old failure before you return. [Automations](automations.md)                                                                                |
| You need more time                            | Choose **Snooze 10 min** or use the arrow beside it for 30 or 60 minutes. The request leaves the count until then. Expand **Snoozed** to see the reminder time or choose **Bring back**. A new question in that terminal gets its own alert.                    |
| You switch profiles or reload                 | Outstanding requests for the active profile return quietly. A selected tab in a background window can still receive a question.                                                                                                                                 |

![A question from the Backend API agent, with actions to open its terminal or find it in Alerts.](images/notification-question.png)

## Interruptions and shortcuts

A new request or a result ready to review can play a sound while strIDEterm is focused or use a system notification in the background. A focused terminal already showing the question and a foreground Alerts panel showing its row both suppress the extra popup and sound. The inbox works with system notifications disabled.

- In **Settings → Notifications → Desktop and browser notifications**, choose **Enable browser notifications** to allow this site to send them. If blocked, change the site's permissions.
- Turn on **Also notify me about background activity** for routine updates such as successful checks and pull request activity. Per-tab overrides, sub-agent notifications and forwarding to other devices have their own settings.
- With focus in Alerts, use **↑/↓** or **K/J** to select a row, **Home/End** to reach the ends of the list and **Enter** to open the selection. **S** snoozes an eligible request for 10 minutes. **Escape** closes an unpinned panel. On a phone the panel opens as an overlay.
