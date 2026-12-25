# Resume an agent conversation

On the desktop, enable the agent's hooks and launch Claude Code, Codex or Gemini CLI directly in a local terminal tab. Press **Ctrl twice** (or use the search button in the header), choose **Sessions** and search for **resume** or part of the session ID. Choose **Switch to open** for a running conversation, or confirm **Resume** to open a new manual-start tab in its original folder.

The list starts when a supported hook reports a conversation UUID. It keeps up to 100 recent records locally, including workspace, profile, folder, provider, time and UUID. It does not read transcripts or store prompts, flags or environment variables. Only the current profile's existing workspaces and directories are shown. Tasks, SSH and custom launch configurations are excluded.

The CLI owns the conversation itself. Resume uses the CLI on PATH with its current account and defaults. If the CLI deleted the conversation, its error appears in the new tab.

To move the work of a running agent to another one, see [Usage-limit warning and agent handoff](agent-handoff.md).
