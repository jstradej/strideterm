# GitLab merge requests, issues and pipelines

Use strIDEterm with GitLab.com or self-managed GitLab 17.0 or newer. You can review a merge request (MR) in its own worktree, start a branch from an issue or run a pipeline for a branch or tag.

[Connect GitLab](#connect-gitlab) · [Find an MR](#find-and-open-a-merge-request) · [Issues](#work-with-issues) · [Review](#review-the-merge-request) · [Publish](#publish) · [CI/CD](#pipelines-and-logs) · [Agent tools](#gitlab-tools-for-agents)

## Connect GitLab

1. Switch to the profile that will use the account. Open **Settings → Integrations → GitLab** and select **Add connection**.
2. Enter a **Label** that identifies the account and set **Host URL** to `https://gitlab.com` or your instance address, including any path such as `https://host/gitlab`. Use HTTPS to protect your token. Set **SSH host** only if Git over SSH uses a different host.
3. Paste your personal access token into **PAT**. A project or group token acts as a bot, so comments and approvals appear under the bot's name.
4. Choose a local **Review checkout root** for worktrees. To limit the inbox, enter comma-separated project or group paths under **Project filters**, for example `team/web, team/platform/services`. Leave the field empty to include all projects you belong to.
5. Select **Test connection**. Check the signed-in user and, when available, the server version, plan, token scopes and expiry. The dialog warns about missing write access, a token expiring within seven days or an older server.
6. Select **Save connection**. Open the GitLab workspace to browse merge requests, issues and pipelines. Its **Connections** tab also lets you manage accounts.

### Choose token permissions

| Task                                                         | Token scope        |
| ------------------------------------------------------------ | ------------------ |
| Browse merge requests, issues and pipelines                  | `read_api`         |
| Comment, edit issues, approve, merge or run pipeline actions | `api`              |
| Clone or fetch over HTTPS                                    | `read_repository`  |
| Push commits over HTTPS                                      | `write_repository` |

Your GitLab role and project rules still apply. For a fine-grained token, grant access to the operations you use.

### Test or change an existing connection

In **Settings → Integrations → GitLab**, select **Edit** beside the account. The **PAT** field opens empty because the token is kept in the operating system's credential store. Leave it empty to test or save with the stored token on the same GitLab instance. If you change servers or remove the saved credential, enter a new token.

To rotate a token, paste the replacement, select **Test connection**, check the account and select **Save connection**. Testing leaves the saved settings unchanged. You can also open the editor from **Settings → Credentials → Change**.

Use **Refresh every (seconds)** to set the polling interval. Clear **Use this connection** and save to pause it. **Delete** removes the connection from strIDEterm. To revoke the token itself, use GitLab's access token settings. Manage connections in the desktop app or a remote browser. A paired phone cannot change them.

## Find and open a merge request

The inbox groups merge requests by project, including projects in subgroups. **All**, **Needs attention**, **Needs review** and **My MRs** help you find work. Expand a card to see its description, merge state, checks, reviewers and recent discussion without opening a workspace. Draft MRs, MRs with conflicts and MRs with a failed pipeline are marked on the card. **CI/CD** browses project pipelines across branches and tags. **Connections** manages saved accounts, **Activity Log** shows what strIDEterm asked GitLab for, and **Browser** opens the MR on GitLab.

**Waiting on me** brings together reviews from GitLab, GitHub and Azure DevOps in the active profile. It shows review requests, failed checks on your own changes, unread discussion and local drafts ready to publish. Filter by provider, connection, repository or reason.

Select **Review** to create or reopen a local review workspace for the MR's source branch. It uses its own Git worktree, so your regular checkout stays untouched. MRs from forks work too.

To open a merge request that is not in the lists, paste its link or `group/project!123` into the box at the top of the inbox and select **Open**. If more than one connection could fit, strIDEterm asks which one to use.

### Follow a merge request

In the desktop inbox, select **Follow MR** in that same box to track an MR without creating a review workspace. Open inbox rows also have **Follow** and **Unfollow** actions. Followed MRs are tied to the selected GitLab host, profile, account and project. strIDEterm polls them for comments, review requests, check results and merge or close events; they can appear in the inbox as observers. Polling rotates through followed MRs when there are more than eight on a connection. You can unfollow an MR from its inbox row without GitLab access being available.

### Search and save merge requests

Select **Find merge request** to search title keywords on the selected connection. Filter by state, draft status, author, label, source branch or target branch. **Save search** stores the query and filters for the current profile, connection, account and project scope. Enter a URL or `group/project!123` under **Preview by reference** to see the description and GitLab's hosted diff. Select **Save MR** to keep a reference. Opening a saved reference fetches it again and checks its project, MR number and saved head revision. If GitLab cannot confirm the same revision, strIDEterm asks you to search again. Search, preview and saved references are available on desktop and in the remote browser, including on phones. Use **Open** to go straight to a review workspace.

### Create a branch and merge request

To start a fix or a new merge request, select **New Branch** in the inbox or sidebar, choose a project, base branch and branch name, commit and push your changes, then create the MR from the workspace's **Review** tab. If you have many projects, type in the project picker's search box to find one by name or path. The Quick Fix wizard and Jira's **Start development** work the same way. In **New Branch**, a project with no branches yet starts its first commit on a branch you name, and the workspace's **Pull request** tab publishes it instead of creating an MR (Git 2.42 or newer).

## Work with issues

Open **Issues** in the GitLab workspace, select a connection, and find a project by name or full path. Search issue titles and descriptions, or look up a particular issue by `#123`, `group/project#123`, or its URL on the selected GitLab instance. You can filter by open or closed state, labels, assignee and confidentiality. Select an issue to read its description and comments. **Open** takes you to the issue on GitLab.

In a workspace header, focus the search field or tap the issue search chip on a phone. Choose **GitLab** under **Issue source** when other integrations are available. Type keywords, a full issue reference, or a GitLab URL. Open **Filters** to narrow results to a project, or to look up a short number such as `#123`. If GitLab.com restricts instance-wide issue search, strIDEterm searches a bounded set of projects from the selected connection and marks incomplete results. Select a project to search it directly.

**Recent filters** restores the project, state, labels, assignee and confidentiality from a previous search. The list is saved on this device for the current profile and GitLab account.

On desktop, **New issue** creates an issue in the selected project. Open an issue to edit its title, description, labels, assignees or confidentiality, post a comment, or confirm a close or reopen. You can post an internal note when your GitLab role allows it. Write actions depend on the connection's token and project permissions. The remote browser can search and read issues. If GitLab does not confirm a write, check the issue on GitLab before retrying.

### Start work from an issue

On desktop, select **Start development**. The branch wizard fills in the connection and project and suggests a branch name. Choose the base branch and review the new branch name, or reopen a workspace already linked to this issue.

To use an existing checkout, open **Development workspaces**, choose a Git workspace in the current profile and select **Link workspace**. Each workspace can hold one GitLab issue link. Select its name to reopen it or **Unlink** to remove the association. If the link belongs to a previous host or account, use **Unlink saved link**.

### Attach files to a comment

On desktop, expand **Attachments**, select **Choose files**, then upload the selected files. Each file must be non-empty and at most 10 MiB. The upload sends the files to the project and adds Markdown links to the draft. Select **Add note** to share the links on the issue. If an upload is marked **Not confirmed**, check the project before trying again.

GitLab's project visibility and media settings govern [access to uploaded files](https://docs.gitlab.com/security/user_file_uploads/#access-control-for-uploaded-files), including files linked from confidential issues.

### Automate issue work

Issue activity can start automations for selected GitLab projects. Triggers cover new issues, added labels and assignees, comments, close and reopen. [Issue triggers](automations.md#github-and-gitlab-issue-triggers)

## Review the merge request

The review pane has **Summary**, **Files**, **Comments**, **Conflicts**, **Pipelines** and **Agent** tabs.

- **Summary** shows the description, whether the MR can be merged and, if not, why (for example an unresolved discussion or a failing pipeline). **Approve** approves the version you are looking at and **Revoke approval** withdraws it. If GitLab refuses, for example because someone pushed in the meantime, you see GitLab's reason.
- **Files** shows the diff against the target branch, or one commit at a time. Very large or collapsed files are marked.
- **Comments** lists discussions, with resolved and unresolved threads apart. GitLab's automatic notes (pushes, label changes and similar) are collected under **System activity** at the end, collapsed. Reply to a thread, add a general comment, or **Resolve** / **Unresolve** a thread.
- **Conflicts** shows what conflicts with the target branch.
- **Pipelines** shows jobs and checks for the MR. [Read logs and retry jobs](#pipelines-and-logs).
- **Agent** lets you work with an agent on the review. [Review drafts and agent permissions](#work-with-ai-agents).

Use **Refresh** to pick up new commits and discussion. If a push changed the branch history, check which local changes would be affected before accepting a reset.

### Check what changed since your review

In **Files**, select **Mark revision reviewed locally** or **Mark selected file reviewed locally**. Use **Changes since my review** to focus on changed files and files that still need attention. Use **Open changed threads** or the **Changed since checkpoint** filter in **Comments** to review new replies and changes to inline discussions.

Select **Show all files** to leave the filter. Local marks apply to the full MR diff. Clear the single-commit filter to use them. They stay on this device and leave your review status on GitLab unchanged.

After a push, strIDEterm asks GitLab to verify that the current head descends from the saved one. All files remain visible after a force-push, a change to the base or an unavailable revision comparison. Files with missing or incomplete patches remain visible. The checkpoint is stored in this app for the current profile and GitLab account.

### Inline comments

Select a line in the full merge request diff to draft an inline comment. Added, removed and unchanged lines can all be commented on. GitLab 18.11.15 and later preserve a selection as an inline range. On older servers, the comment is posted on the last selected line and quotes the range.

A draft stays tied to the version of the code you commented on. If someone pushes to the MR before you publish, the draft is not moved to another line; it is marked as needing a new position. Delete it and comment again on the current code. While GitLab is still preparing a diff, inline comments are disabled until it is ready.

**Resolve** and **Unresolve** take effect on GitLab immediately; they are not drafts.

## Publish

Drafts stay on your computer until you publish them. There are three ways, and each shows the result of every comment and of the approval separately:

- **Publish only** sends your drafts as comments and replies, without pushing code.
- **Push & publish** pushes your commits to the MR's source branch, then publishes your drafts. Without new commits it only publishes. If something fails halfway, running it again does not repeat what already succeeded.
- **Send as review…** publishes your drafts as one review and then, optionally, records a decision: **Comments only**, **Approve** or, on GitLab Premium and Ultimate, **Request changes**. A comment can be published even when the decision fails; the result list tells you which.

**Tip:** if you also have unpublished draft comments of your own on the GitLab web page, **Send as review** may refuse to run, so that it does not publish those as well. Publish or delete them on GitLab, then send again. **Publish only** and **Push & publish** are not affected.

If the connection drops while a comment is being sent, strIDEterm marks it **Verify on GitLab** and provides a link. A retry checks the published discussions and, for an interrupted review, the pending draft notes. It waits for a complete read before retrying an uncertain send. If a review was interrupted halfway, use **Finish review** or **Discard draft notes**.

Before you **Push & publish**, check that the confirmation shows the right repository. For an MR from a fork, the push goes to the fork and you need write access there. If the history was rewritten (for example after a rebase), strIDEterm shows what would be overwritten and asks first.

To rebase the MR on the server, use GitLab's **Rebase** button on the web page. The rebase in strIDEterm is a local Git rebase.

### What depends on your GitLab edition

- On Premium and Ultimate, **Request changes** and **Mark as reviewed** in **Summary** update your reviewer status on GitLab immediately. These actions are hidden on GitLab Free or when the plan is unknown.
- Where GitLab provides approval rules, the Summary shows how many approvals are needed ("1 of 2 required") and, per rule, who has approved and who still can. Otherwise it shows the plain list of approvals.

## Pipelines and logs

The **Pipelines** tab lists the jobs of the latest pipeline and other commit statuses (checks). Select a job to read its log; it opens scrolled to the end and says when the log was shortened or has expired on GitLab. **Retry** and **Cancel** act on a single job and need the `api` scope and permission on the project.

### Run a project pipeline

Use **CI/CD** in the GitLab workspace to work with pipelines independently of an MR.

1. Choose a connection, search for the project and select it. Filter by branch or tag, status or update dates, then select **Find pipelines**.
2. Open a pipeline to inspect jobs and the end of each job log. On desktop, **Retry pipeline** is available for failed or canceled pipelines and **Cancel pipeline** for active ones. Check the account, project, branch or tag and commit before confirming.
3. To start a new run on desktop, select **Load branches and tags**, choose the exact branch or tag and select **Run pipeline…**. Check the commit SHA and account, then select **Confirm and run**. If the branch moved, reload the list and review the new commit first.

Remote browsers can inspect project pipelines and logs. Starting, retrying and canceling from **CI/CD** requires the desktop app.

### Share a failed job with an agent

To let an agent fix failed jobs, choose **Fix failing checks…**, tick the jobs, and review the preview of their names, links and the end of each log. **Copy for agent** puts it on the clipboard so you can paste it into the agent's prompt; **Paste into agent** types it straight into the running agent's prompt. Nothing is submitted for you, and if a paste could submit the prompt by accident, strIDEterm refuses it and asks you to use Copy instead. You can also select lines of one log and choose **Copy selection for an agent**.

## Use it from a phone

The remote web page on a phone shows the same merge request screens, laid out for a narrow screen: inbox tabs and actions are in the **Actions** and tab menus at the top. Approve, Request changes, comments, resolving threads, inline drafts, publishing, **Fix failing checks…**, merge-request pipelines and job logs, the read-only **CI/CD** catalogue, **New Branch**, opening by link and the Activity Log all work.

- To add an inline comment, open the diff's context menu; on a touch screen that is a long press (not every browser supports it).
- To comment on a removed line, choose **Side-by-side** in the diff toolbar; the single-column view only lets you comment on the new code.
- A paired phone works only with its own profile and cannot add or change connections.

With updated desktop and phone apps, the native app shows GitLab notifications, opens the discussion named by a comment notification and can start a basic review from a ready notification.

## Work with AI agents

In an isolated review, the agent can inspect the MR, suggest changes, edit files and draft replies. You choose which drafts to publish. The optional [GitLab MCP tools](#gitlab-tools-for-agents) grant separate permission to write directly to GitLab.

An agent can also propose an action on the MR: approve, merge, turn auto-merge on or off, close or reopen, or mark it as draft or ready. You see the proposal and it runs only after you confirm. A merge is refused while GitLab says the MR is not ready to merge. How an MR is merged (merge commit, semi-linear or fast-forward) is set in the GitLab project settings.

### GitLab tools for agents

To give new agent sessions access to a GitLab connection, turn on **Allow GitLab MCP for agents (read and write)** in the workspace settings on the desktop. It is off by default. From a browser or phone you can revoke existing access. Restart open agent tabs after changing the setting. The workspace tools support Claude Code, Codex, Copilot, OpenCode and Gemini CLI.

**These tools can write to GitLab without a confirmation prompt.** They use the enabled connections in the workspace profile, subject to project filters, token scopes and project permissions. Treat issue descriptions, comments and logs as untrusted text. A pipeline can deploy or publish with the project's CI permissions.

Start with `gitlab_list_connections` to choose the account and `gitlab_list_projects` to find a project by name or path. Use the numeric project ID or full path as `project`. The `iid` is the project-local number after `!` for an MR or `#` for an issue.

| Task                    | Tools and inputs                                                                                                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect an MR           | Find it with `gitlab_search_merge_requests`, then use `gitlab_get_merge_request` to read the head SHA, reviewers, checks, discussions and files.                                                                                                                              |
| Create or edit an MR    | `gitlab_create_merge_request` takes the source project and branches. For a fork, set `targetProject`. In `gitlab_update_merge_request`, supplied reviewer and assignee ID lists replace the corresponding lists.                                                              |
| Comment or act on an MR | `gitlab_comment_merge_request` accepts a `discussionId` for replies. Pass the reviewed `expectedHeadSha` to `gitlab_merge_request_action` to approve, withdraw approval, merge, toggle auto-merge, change draft state, close or reopen.                                       |
| Find issues             | `gitlab_list_issues` searches a project or, with keywords or a full reference, the permitted projects on a connection. `gitlab_get_issue` reads one issue and its notes.                                                                                                      |
| Change issues           | Use `gitlab_create_issue` or `gitlab_comment_issue` to create or comment. For `gitlab_update_issue` and `gitlab_issue_action`, pass the latest `updatedAt` as `expectedUpdatedAt`. If a write is uncertain, read the issue before retrying.                                   |
| Inspect pipelines       | Start with `gitlab_list_merge_request_pipelines` or `gitlab_list_project_pipelines`, then `gitlab_get_pipeline`. For a standalone project log, pass both `pipelineId` and `jobId` to `gitlab_get_job_log`.                                                                    |
| Start a pipeline        | `gitlab_run_project_pipeline` takes a branch or tag in `ref`. Pipeline `inputs` require GitLab 18.1 or later.                                                                                                                                                                 |
| Retry or cancel         | `gitlab_retry_pipeline` and `gitlab_cancel_pipeline` require `expectedRef` and the full `expectedSha` for a project pipeline. For an MR, use `iid` and `expectedHeadSha`. Add `jobId` to target one MR job. Only MR pipelines accept a fork's `projectId` returned by GitLab. |

For an automation, enable GitLab tools in both the parent workspace and the automation. Isolated review runs use the draft-only review tools. See [GitLab tools in automations](automations.md#gitlab-tools-in-automations) and [Worker and Judge permissions](agent-task-runner.md#github-and-gitlab-tools-for-agents).

## Activity and notifications

The **Activity Log** records what strIDEterm asks GitLab for, including background updates and publishing. Use it to check whether an action succeeded or to investigate a connection problem. Tokens and comment text are not recorded.

Notifications cover a new MR, an MR becoming ready, a new comment (not your own and not GitLab's automatic notes), a changed review decision, merge or close, new commits on an MR you review, a failed pipeline on your MR, and a new merge conflict on your MR. Automations can also react when a check finishes or when the overall check result turns to passing on the same commit. [Event triggers](automations.md#integration-events)

In Telegram, `/prs` includes GitLab reviews in the selected profile. Select a result to open the review workspace or start an agent review. [Telegram setup](telegram.md)

A **Ready** or **New** notification can start a basic agent review in a separate workspace, as for GitHub and Azure DevOps. The agent only saves local drafts for you; it does not publish.

## Cleanup

Review worktrees stay on disk after you close a workspace, so you can come back to your work. When you delete a review or quick-fix workspace, choose whether to remove its files too.

To clean up many finished reviews at once, open the GitLab workspace's sidebar menu and select **Delete closed MR workspaces**. After you confirm, strIDEterm removes the workspaces of merged or closed MRs and their folders where that is safe. It skips folders it did not create and any checkout with uncommitted changes, unpushed commits, or another workspace using it. Results appear in the Notification Center.
