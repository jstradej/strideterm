# GitLab Merge Request Review

strIDEterm brings GitLab merge requests (MRs) into local review workspaces. Browse your inbox, inspect changes, discussion and pipelines, work on the source branch with or without an AI agent, then publish your review when ready. It works with GitLab.com and self-managed GitLab 17.0 or newer.

## Connect GitLab

Open the GitLab workspace and select **Add GitLab connection** for your first account. For another account, select **Add connection**. To update an existing account, open **Connections → Edit**. Enter the GitLab URL, a personal access token, and a local folder for review workspaces.

- **URL**: `https://gitlab.com`, or the address of your self-managed instance (an address with a path, such as `https://host/gitlab`, works too). If git over SSH uses a different host than the web address, fill in **SSH host**.
- **Always use `https://`.** A plain `http://` address sends your token unencrypted; the dialog warns about it. Use it only for a test instance on your own computer.
- **Token**: create a personal access token in GitLab under your user settings. `read_api` is enough to browse. Add `api` to comment, resolve threads, approve, merge and retry or cancel pipeline jobs. Add `read_repository` and `write_repository` so strIDEterm can clone, fetch and push.
- **Use a personal token, not a project or group token.** Those belong to a bot user, so your comments and approvals would appear under the bot's name. The dialog warns when it recognises one.
- **Project filters** (optional): comma-separated project or group paths. Leave empty to see every project you are a member of.

When you save, strIDEterm checks the token and shows who you are signed in as, the server version and plan, the token's scopes and when it expires. It warns when the token is missing the `api` scope, expires within 7 days, or the server is older than GitLab 17.0. With a fine-grained token, what works depends on the permissions you gave it.

The token is kept in your operating system's credential store and is never shown again. Connections belong to the profile they were created in. Saving, changing or checking a connection is not possible from a paired phone; do that in the desktop app or a browser.

## Find and open a merge request

The inbox groups merge requests by project, including projects in subgroups. **All**, **Needs attention**, **Needs review** and **My MRs** help you find work. Expand a card to see its description, merge state, checks, reviewers and recent discussion without opening a workspace. Draft MRs, MRs with conflicts and MRs with a failed pipeline are marked on the card. **Connections** manages saved accounts, **Activity Log** shows what strIDEterm asked GitLab for, and **Browser** opens the MR on GitLab.

Select **Review** to create or reopen a local review workspace for the MR's source branch. It uses its own Git worktree, so your regular checkout stays untouched. MRs from forks work too.

To open a merge request that is not in the lists, paste its link or `group/project!123` into the box at the top of the inbox and select **Open**. If more than one connection could fit, strIDEterm asks which one to use.

To start a fix or a new merge request, select **New Branch** in the inbox or sidebar, choose a project, base branch and branch name, commit and push your changes, then create the MR from the workspace's **Review** tab. If you have many projects, type in the project picker's search box to find one by name or path. The Quick Fix wizard and Jira's **Start development** work the same way. In **New Branch**, a project with no branches yet starts its first commit on a branch you name, and the workspace's **Pull request** tab publishes it instead of creating an MR (Git 2.42 or newer).

## Review the merge request

The review pane has **Summary**, **Files**, **Comments**, **Conflicts**, **Pipelines** and **Agent** tabs.

- **Summary** shows the description, whether the MR can be merged and, if not, why (for example an unresolved discussion or a failing pipeline). **Approve** approves the version you are looking at and **Revoke approval** withdraws it. If GitLab refuses, for example because someone pushed in the meantime, you see GitLab's reason.
- **Files** shows the diff against the target branch, or one commit at a time. Very large or collapsed files are marked.
- **Comments** lists discussions, with resolved and unresolved threads apart. GitLab's automatic notes (pushes, label changes and similar) are collected under **System activity** at the end, collapsed. Reply to a thread, add a general comment, or **Resolve** / **Unresolve** a thread.
- **Conflicts** shows what conflicts with the target branch.
- **Pipelines** is described [below](#pipelines-and-logs).

### Inline comments

Select a line in the diff to draft an inline comment. Added, removed and unchanged lines can all be commented on. If you select several lines, the comment is posted on the last of them and quotes the whole selection.

A draft stays tied to the version of the code you commented on. If someone pushes to the MR before you publish, the draft is not moved to another line; it is marked as needing a new position. Delete it and comment again on the current code. While GitLab is still preparing a diff, inline comments are disabled until it is ready.

**Resolve** and **Unresolve** take effect on GitLab immediately; they are not drafts.

## Publish

Drafts stay on your computer until you publish them. There are three ways, and each shows the result of every comment and of the approval separately:

- **Publish only** sends your drafts as comments and replies, without pushing code.
- **Push & publish** pushes your commits to the MR's source branch, then publishes your drafts. Without new commits it only publishes. If something fails halfway, running it again does not repeat what already succeeded.
- **Send as review…** publishes your drafts as one review and then, optionally, records a decision: **Comments only**, **Approve** or, on GitLab Premium and Ultimate, **Request changes**. A comment can be published even when the decision fails; the result list tells you which.

**Tip:** if you also have unpublished draft comments of your own on the GitLab web page, **Send as review** may refuse to run, so that it does not publish those as well. Publish or delete them on GitLab, then send again. **Publish only** and **Push & publish** are not affected.

If the connection drops while a comment is being sent, strIDEterm does not send it again blindly. The comment is marked "verify on GitLab" with a link, so you can check whether it arrived. If a review was interrupted halfway, the panel offers **Finish review** or **Discard draft notes**. Nothing is deleted without you.

Before you **Push & publish**, check that the confirmation shows the right repository. For an MR from a fork, the push goes to the fork and you need write access there. If the history was rewritten (for example after a rebase), strIDEterm shows what would be overwritten and asks first.

To rebase the MR on the server, use GitLab's **Rebase** button on the web page. The rebase in strIDEterm is a local Git rebase.

### What depends on your GitLab edition

- **Request changes** and approval rules are available on Premium and Ultimate. On GitLab Free, or when strIDEterm cannot tell the plan, the **Request changes** button is hidden.
- Where GitLab provides approval rules, the Summary shows how many approvals are needed ("1 of 2 required") and, per rule, who has approved and who still can. Otherwise it shows the plain list of approvals.

## Pipelines and logs

The **Pipelines** tab lists the jobs of the latest pipeline and other commit statuses (checks). Select a job to read its log; it opens scrolled to the end and says when the log was shortened or has expired on GitLab. **Retry** and **Cancel** act on a single job and need the `api` scope and permission on the project.

To let an agent fix failed jobs, choose **Fix failing checks…**, tick the jobs, and review the preview of their names, links and the end of each log. **Copy for agent** puts it on the clipboard so you can paste it into the agent's prompt; **Paste into agent** types it straight into the running agent's prompt. Nothing is submitted for you, and if a paste could submit the prompt by accident, strIDEterm refuses it and asks you to use Copy instead. You can also select lines of one log and choose **Copy selection for an agent**.

## Use it from a phone

The remote web page on a phone shows the same merge request screens, laid out for a narrow screen: inbox tabs and actions are in the **Actions** and tab menus at the top. Approve, Request changes, comments, resolving threads, inline drafts, publishing, **Fix failing checks…**, pipelines and job logs, **New Branch**, opening by link and the Activity Log all work.

- To add an inline comment, open the diff's context menu; on a touch screen that is a long press (not every browser supports it).
- To comment on a removed line, choose **Side-by-side** in the diff toolbar; the single-column view only lets you comment on the new code.
- A paired phone works only with its own profile and cannot add or change connections.

The native strIDEterm phone app shows GitLab notifications and starts reviews only in a version that supports GitLab.

## Work with AI agents

Agent tabs can read the MR discussion and code, suggest changes, edit files and draft replies. They cannot publish comments for you; review their changes and drafts before you publish.

An agent can also propose an action on the MR: approve, merge, turn auto-merge on or off, close or reopen, or mark it as draft or ready. You see the proposal and it runs only after you confirm. A merge is refused while GitLab says the MR is not ready to merge. How an MR is merged (merge commit, semi-linear or fast-forward) is set in the GitLab project settings.

## Activity and notifications

The **Activity Log** records what strIDEterm asks GitLab for, including background updates and publishing. Use it to check whether an action succeeded or to investigate a connection problem. Tokens and comment text are not recorded.

Notifications cover a new MR, an MR becoming ready, a new comment (not your own and not GitLab's automatic notes), a changed review decision, merge or close, new commits on an MR you review, a failed pipeline on your MR, and a new merge conflict on your MR. The same events can start [automations](automations.md).

A **Ready** or **New** notification can start a basic agent review in a separate workspace, as for GitHub and Azure DevOps. The agent only saves local drafts for you; it does not publish.

## Cleanup

Review worktrees stay on disk after you close a workspace, so you can come back to your work. When you delete a review or quick-fix workspace, choose whether to remove its files too.

To clean up many finished reviews at once, open the GitLab workspace's sidebar menu and select **Delete closed MR workspaces**. After you confirm, strIDEterm removes the workspaces of merged or closed MRs and their folders where that is safe. It skips folders it did not create and any checkout with uncommitted changes, unpushed commits, or another workspace using it. Results appear in the Notification Center.
