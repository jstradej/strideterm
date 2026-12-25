# Start development from an issue

You can start work directly from a Jira, GitHub, GitLab or Gitea issue. strIDEterm creates a branch and a workspace linked to the original issue. You can reopen an existing workspace if you already started work on that issue.

## Start one issue

1. Open the issue in strIDEterm and choose **Start development**.
2. Check the repository, base branch and suggested name for the new branch. For Jira, choose a repository in the same profile. For GitHub, confirm the destination if you choose a different repository. GitLab and Gitea use the issue's own repository.
3. Pick an agent and choose what it should do. **Analyze** (**Analyze first** in Jira) asks it to propose a plan and wait for your approval before editing code. **Implement** asks it to make the change, run checks and report the results.
4. Add any instructions and select **Start development**. To prepare the workspace for later, choose **No agent** or **Create without an agent** instead.

The dialog remembers your agent, model and effort choices on this device for the project or repository. If the agent you want is missing, check its tab template on the desktop.

When you start an agent, it gets a copy of the issue, available comments and supported attachments. Check the original issue for recent updates or missing files.

For an independent review, choose **Implement** and add a **Judge**. The Worker and Judge use the same branch and may make local commits. Review the changes in the linked workspace before you publish them. See [How the Worker and Judge work together](agent-task-runner.md).

## Work from a phone

Connect to your desktop in the paired mobile app. Open the issue in the remote workspace and follow the same steps. Once the desktop accepts the request, you can leave the screen. Keep the desktop app running.

If you have notifications enabled, tap the startup notification to open the agent's tab. The notification tells you that the agent has started. Check the tab for questions and results. If the workspace fails to open, check **Notification Center** for details.

## Start several issues

1. In the GitHub **Issues** list or the Jira issue list, choose **Select issues**. Pick up to 20 issues from one GitHub repository or Jira project.
2. Choose **Configure batch**, select an agent and check the branch name for each issue. Each issue gets its own workspace and branch.
3. Set **Parallel issues** to the number you want running at once, from 1 to 4, then start the batch.

You can run one queue per profile. An issue waiting for your input still counts toward the limit. The next issue starts when an agent finishes its first response or the Worker and Judge finish their review. If the queue is still waiting after an agent finishes, close that agent's tab.

**Stop queue** skips the issues still in the queue. Agents that have already started keep working. You can disconnect your phone. If you restart the desktop app, check which workspaces were created before starting the remaining issues again.

## Ask an agent to start work

On the desktop, open the settings for the workspace where you talk to the agent. Enable **Allow internal MCP for agents** and the option for GitHub, GitLab or Gitea, depending on where the repository lives. These repository permissions include write access. For a Jira issue, also enable **Allow Jira MCP for agents**. Save and restart the agent tab.

Try a request like this one.

> Prepare a plan to implement ENG-42 in the web repository. Show me the repository and branch before you start. Wait for my approval.

You can ask the same agent for a progress update. If it proposes follow-up instructions, review the draft in **Sidebar Notes** in the new workspace and send it to the agent when ready.

If the code for a Jira issue lives in Azure DevOps, use the **Start development** dialog.
