# Gitea

Use a Gitea workspace to review pull requests, manage issues, follow workflow runs and browse project boards.

## Connect Gitea

1. On the desktop, switch to the profile that will use the connection. Open **Settings → Integrations → Gitea** and select **Add connection**.
2. Enter a **Label** and the **Instance URL** of your Gitea site. Use HTTPS for a remote site. Include the port or path prefix if your site uses one, for example `https://forge.example.com/git`.
3. Select **Manage Gitea access tokens**. In Gitea, create a personal access token with the [permissions you need](#choose-token-scopes). Copy the token and paste it into **PAT** in strIDEterm.
4. To limit access to specific repositories, enter a comma-separated list in **Repository filters**. For example, `acme/website, team/*` includes the website repository and all repositories owned by team.
5. Select **Test connection** and check the account shown. Select **Save connection**.

Create or open a **Gitea** workspace in the same profile to view the inbox. If you start with an empty Gitea workspace, you can also select **Add Gitea connection** there.

### Choose token scopes

In Gitea, open **Settings → Applications**. Choose the permissions for the work you plan to do. For private repositories, allow private repository access as well. The connected account must have access to those repositories.

| Task                                                              | Token permission   |
| ----------------------------------------------------------------- | ------------------ |
| Identify the connected account                                    | `read:user`        |
| Browse repositories, branches, pull requests and Actions          | `read:repository`  |
| Read issues, comments and attachments                             | `read:issue`       |
| Publish branches, review or merge pull requests and run workflows | `write:repository` |
| Create or edit issues, comment, change labels and attach files    | `write:issue`      |

### Change or pause a connection

Open **Settings → Integrations → Gitea** in the connection's profile and select **Edit**. Leave **PAT** empty to keep the current token. To replace it, paste the new token and select **Test connection**. Select **Save connection** after making changes.

- **Refresh every (seconds)** sets how often strIDEterm checks for inbox updates.
- **Review checkout root** sets the folder where strIDEterm creates local copies for reviews.
- Clear **Use this connection** to pause updates and prevent workspaces and agents from using this connection. Select it again to resume access.

The **Instance URL** of a saved connection is read-only. To use a different address, add a new connection.

To remove a connection from the profile, select **Delete** next to its name. To revoke a token, open **Settings → Applications** in Gitea.

## Find and review pull requests

Use **Find PR** to search open and closed pull requests. If you know the pull request, paste its Gitea URL or enter `owner/repository#number` in **Open a pull request**. Use **Views** to save inbox filters for this workspace and profile.

1. Select **Review** to open a local copy of the changes. If you authored the pull request and already have its source branch open in a workspace, select **Work here** to use that workspace.
2. In **Files**, inspect changes and draft inline comments. Open **Comments** to see the discussion and your drafts.
3. In **Summary**, select **Submit review** or **Request changes**. You can also request another review or subscribe to updates.
4. For approval, merging, closing or changing draft status, select **Load merge & review options**. Review the proposed action before confirming it.

To track progress in **Files**, select **Mark selected file reviewed locally** or **Mark revision reviewed locally**. When new commits arrive, use **Changes since my review** to focus on updated files. Review marks stay on this device. If strIDEterm cannot compare the current revision with the one you reviewed, it shows all files.

### Create a pull request

Select **New Branch**, choose the repository and base branch, then enter a branch name. After committing your changes, open the **Create Pull Request** form in the branch workspace. Choose the target branch and enter a title and description. Select **Create Pull Request** to submit it. For work in progress, select **Create as draft** and then **Create Draft Pull Request**. If the branch or its latest commits are local, confirm **Push and create**.

For an empty repository, enter the **First branch** name instead. After the first commit, select **Publish as main** or the corresponding action for your branch name. Publishing the first branch requires Git 2.42 or newer.

## Work with issues

In the workspace header search, choose **Gitea** as the issue source. Search across the connection's repositories or choose a single repository.

In the Gitea inbox, open **Issues** to filter by state, label, milestone or author. Choose a repository to filter by assignee or create an issue.

- To create an issue, select **New issue**, enter a title and description, then select **Create issue**.
- You can also create one from the central search, on desktop or a phone: select **New issue**, choose a repository and enter a title and description. The text you searched for becomes the title.
- To update an issue, select **Open issue → Edit**. Make your changes and select **Save issue**. You can also add a comment, close the issue or reopen it.
- To create a branch or start an agent on an issue, select [Start development](issue-development.md) on desktop or a paired phone. When you create a pull request in the same repository, you can choose to close the issue when the pull request merges.
- To use an existing checkout, select **Link to workspace…**, choose a Git workspace in the same profile and select **Link issue**. To remove the link, choose that workspace again and select **Unlink issue**.

### Attach files

Use **Attachments** when creating an issue or **Attach files** on an existing issue. Select up to 10 files of up to 5 MB each. Your Gitea site may have lower limits.

If an upload fails after the issue is created, retry the failed file from the list. If you are unsure whether a file arrived, select **Check upload** before retrying.

Select a PNG, JPEG, GIF or WebP thumbnail on an issue or comment to enlarge it. Open other files in Gitea.

## Inspect and run Actions

Enable Actions for the repository in Gitea. A runner must be available to execute jobs.

1. Open **Actions** and choose a repository.
2. Filter by workflow, branch, event or status and select **Find runs**. Date filters use the UTC start date of the loaded runs.
3. Select **Jobs** to inspect a run's jobs and steps, then **Log** to read the output. If the run has multiple attempts and your server supports history, use **Previous attempt** and **Next attempt** to switch between them.

To start a workflow manually, choose a **Workflow**, enter a **Branch or tag** and supply any required inputs. Select **Review dispatch**, check the details and select **Confirm dispatch**.

To repeat a run, select **Review rerun**. To stop an active run, select **Review cancellation** if available. Check the selected run before confirming.

On a paired phone or in a browser you can also edit, close and reopen issues, and start, repeat or stop runs. A repeated run can repeat its deployments.

## Browse Projects

Open **Projects**, choose a repository and select a project. To move an issue, choose its destination from the column menu next to the issue.

Use **Open projects on Gitea** to configure the board or view it when your server cannot display it in strIDEterm. If Projects is disabled, enable it in the repository settings on Gitea.

## Agent tools

On the desktop, open the workspace settings and enable **Allow Gitea MCP for agents (read and write)**. Save the settings and start a new agent session or restart the existing one.

**Agents can make changes without asking for confirmation.** They can edit issues, merge pull requests and run workflows using the enabled connections in the workspace profile. Access depends on the account permissions, token scopes and repository filters. Review these settings before enabling access. Open **Activity Log** to see Gitea activity for the profile.

## Automations

Choose **Event** as the trigger and **Gitea** as the source. Select either pull request events or issue events. For issue events, enter at least one repository in **Repositories**, for example `acme/website`.

If the agent needs to read or change items in Gitea, first enable [agent tools](#agent-tools) in the parent workspace. Then enable **Gitea tools (read and write)** in the automation. See [Gitea issue triggers](automations.md#gitea-issue-triggers) and [automated PR reviews](automations.md#automated-pr-reviews).
