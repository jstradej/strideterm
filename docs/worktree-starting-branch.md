# Starting a worktree from a branch

In **New worktree**, choose a repository and search **Starting branch** for a local or remote-tracking branch. The preview shows its latest commit and subject. The default **Current** uses HEAD at creation time.

The list uses local Git data. Fetch first to update remote-tracking branches. Use **Refresh branches** to reload the list, then select the branch again. If an explicitly selected branch moves or disappears before creation, StrIDEterm asks you to refresh. Creating a worktree leaves the original checkout on its own branch.

## Handing a task to an agent

**New worktree** (the leaf button) can also start an agent for you:

1. Write **What should be done?** and pick the **Agent** and, optionally, the **Model**.
2. Check the **Branch name**. It is made from your text until you edit it; clear it to get the suggestion back.
3. Press **Create and start** (or Ctrl/Cmd+Enter in the text). One interactive agent opens in the new worktree and starts on your text. Leave the text empty to just open the agent.

**More options** holds the starting branch and the reasoning effort. The agent, model and effort are remembered for next time, your text is not. With an agent, the branch name must be new, both locally and on the remotes. The workspace's other agent tabs are opened but not started, and the agent asks you to trust the folder as usual.

The agent runs in the workspace's own tab for it when that tab starts a new conversation. A tab that resumes or continues one, runs a single command, or has options StrIDEterm does not know is left alone, and the agent's tab template is used instead.

Your text is saved to a file in `.strideterm/task/` in the new worktree, which Git ignores, and the agent is told to read it. That message begins with the first words of your text, so the agent can name its tab after the task. Worktree cleanup removes the file with the worktree unless you changed it.

If the worktree is created but the agent cannot start, you get a notification with the reason. Open the new workspace and start the agent's tab: your text is kept until the app closes and is sent then. Choose **No agent** to only create the worktree. The agent choice needs an installed Claude Code, Codex, GitHub Copilot or OpenCode tab template, and a remote host new enough to support it.
