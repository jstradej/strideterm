# Last command output

Right-click the terminal tab and choose **Copy last command output**. The copied text follows the rendered terminal lines, including progress updates, without prompt text or ANSI formatting.

The shell must emit OSC 133 command start and end markers. With shell integration enabled, try a new Zsh or Bash 5.1+ session. The action is unavailable during the next command, for empty output, or if the command start scrolled out of the buffer before completion. The capture has a 200,000 character budget and stays in memory.

Choose **Review output for agent…** to edit the text and remove secrets. This action is available for eligible running local agent tabs in the same workspace and profile. **Paste into agent** requires bracketed paste. Check the prompt and press Enter yourself to send it.
