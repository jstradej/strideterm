# GitHub Pull Request Review

strIDEterm brings GitHub pull requests into local review workspaces. Browse your inbox, inspect changes and discussion, work on the branch with or without an AI agent, then publish your review when ready.

## Connect GitHub

Open **Settings → Integrations → GitHub** and select **Add connection** or **Edit**. You can also manage connections in the GitHub workspace. Enter `https://github.com` or your GitHub Enterprise Server address, a personal access token with access to the repositories you want to review, and a local folder for review workspaces. You can filter the inbox by owner or repository. Keep the token private; strIDEterm stores it with your saved credentials.

**Refresh every (seconds)** sets how often the inbox refreshes for this connection, from 15 seconds to an hour. Shorter is fresher but uses more of your GitHub rate limit. Clear **Use this connection** to pause it without deleting it: strIDEterm keeps its settings and token but stops using it, including the inbox refresh, issue search, **New Branch** and agent tools, until you turn it back on.

### Choose what the token may do

strIDEterm can do only what your token allows. A read-only token keeps everything to browsing, so the token is the place to decide what strIDEterm and its agents may change. With a fine-grained token, grant only what you need:

| Permission                          | Lets strIDEterm                                                             |
| ----------------------------------- | --------------------------------------------------------------------------- |
| Contents: read                      | Show code, diffs and checkouts. Needed for review.                          |
| Pull requests: read                 | List and open pull requests, reviews and discussions.                       |
| Contents: write                     | Push your changes and merge pull requests.                                  |
| Pull requests: write                | Publish comments and reviews, close, reopen and update pull requests.       |
| Issues: read/write                  | Show issues; with write, create, edit, comment on, close and reopen them.   |
| Actions: read/write                 | Show workflow runs and logs; with write, rerun, cancel and start workflows. |
| Workflows: write                    | Push changes to files in `.github/workflows`.                               |
| Projects (organization): read/write | Show an organization's project boards; with write, change card fields.      |

A classic token does not split these up: `repo` allows all of the repository actions above, `workflow` adds workflow files, and `project` adds project boards.

Some things work only with a classic token:

- **Project boards owned by a user account.** Fine-grained tokens can open only organization projects.
- **Rerunning a check from the Checks tab.** With a fine-grained token, open **Actions** to rerun the workflow.

When GitHub refuses an action because the token lacks a permission, strIDEterm shows the refusal. Add the permission to the token, or leave it out if you do not want that action.

## Find and open a pull request

The inbox groups active pull requests by repository. **All**, **Needs attention**, **Needs review**, and **My PRs** help you find work to review. Expand a card to inspect its description, merge state, discussion, checks, and reviewers without opening a workspace. **Connections** manages saved accounts and **Activity Log** shows requests made by strIDEterm. Select **Browser** to open a pull request on GitHub.

Select **Review** to create or reopen a local review workspace for the pull request's source branch. The workspace uses its own Git worktree, so your regular checkout stays untouched; existing review work and commits are kept when you return. For a pull request you authored, **Work here** can link the review to the source branch you already have checked out.

To prepare a fix or a new pull request, select **New Branch** from the inbox or sidebar. Choose a repository, base branch, and branch name. After committing and pushing your changes, create the pull request from the workspace’s **Review** tab or **Git → GitHub → Pull Request**. The Git panel uses the selected checkout and the GitHub account in its profile. **Create as draft** starts a draft pull request.

A repository with no branches yet offers **First branch** instead of a base branch: the workspace starts with no history on that branch (the default branch name to begin with). A pull request needs a branch to merge into, so the **Pull request** tab offers **Publish as main** (or your branch name) instead; publishing pushes the branch and creates it on GitHub. Start later work from it with **New Branch** as usual. This needs Git 2.42 or newer.

Use the workspace header search to find GitHub issues by text, `owner/repo#42`, or issue URL. Choose GitHub and the account in the open search panel when several sources are available. In a linked GitHub review workspace, the search starts scoped to its repository; without a repository it searches the repositories your account can reach, not all of GitHub. **Search** and **New issue** are at the top, and the state, **Updated** and "by me" filters below them; **×** or Esc closes the panel. Selecting a result shows a preview with **Start development**, **Open in inbox** (to edit or comment on it in the **Issues** tab) and ↗ to open it on GitHub; **Back to results** returns to the list.

In the inbox, **Find pull request** accepts a GitHub URL or `owner/repo#42`. A number by itself uses the selected repository. Expand **Files** in the result to read its hosted patch before opening a worktree.

## Follow a pull request

Paste a GitHub URL or `owner/repo#42` into **Find pull request** and select **Follow PR** to watch an open pull request you are not otherwise involved in. Notification Center then reports when its checks pass or fail, when a review is requested, when it enters the merge queue, and when it is merged or closed. Select **Unfollow PR** in the same result to stop. If the lookup fails, **Unfollow this PR** still removes the follow.

Following works on desktop and on a paired phone with an up-to-date desktop app. On the same two, the **Pull request** tab of a workspace can add labels and assignees and request a reviewer. A remote browser and a paired desktop cannot.

## See what is waiting on you

The **Waiting on me** tab lists reviews from GitHub, Azure DevOps and GitLab that need you. It covers requested reviews, failed checks on your own changes, unread discussion and drafts to publish. Filter by provider, account, repository or reason. Filters are remembered per profile. Select **Open review** to open the review workspace or use the provider link to open the original. Rows indicate when the last sync failed or results are incomplete.

## Work with issues

Open the **Issues** tab in the GitHub workspace to search issues. Pick the account and repository, then filter by state or status, **Updated**, the "by me" checkboxes, and under **More filters** by label, milestone, author, assignee or commenter; the fields suggest values from the repository. Filters apply at once, ↻ reloads from GitHub, and **Recent filters** restores an earlier search. Results are grouped by repository, like pull requests in the inbox, and load as you scroll. Each line shows the issue's status, labels, author and age, with **Start development** and ↗ at its end; select the line to open the issue.

**New issue**, on desktop or a paired phone, asks for a repository, title, and description, then **Create issue**. In the central search, the text you searched for becomes the title. A phone needs an up-to-date desktop app, and can also edit, close, reopen and change the status of an issue; attachments and links to workspaces stay on the desktop, and a remote browser or a paired desktop cannot write. In an issue, **Edit issue** changes the title, description, labels, and assignees; **Save issue** applies the change. **Add comment** posts a comment. The **More** menu holds **Add attachments**, **Link to workspace…**, and **Close issue** or **Reopen issue**. **Close issue** asks for a reason (**Completed** or **Not planned**) and a confirmation; **Reopen issue** asks for a confirmation too. If GitHub does not confirm a creation or change, check the issue on GitHub before trying again.

### Issue statuses

Where a repository uses issue statuses (**Backlog**, **In progress**, **Done**, …), the state filter lists them too, and an open issue shows its status instead of "open". On desktop, if your account may set statuses, change one from the status in the issue's header, the **More** menu or **Edit issue**; it replaces **Close issue** and **Reopen issue**. A status that closes the issue asks for confirmation. **Duplicate** must be set on GitHub. Without statuses (for example on GitHub Enterprise Server), **Close issue** and **Reopen issue** work as before.

To tie an issue to work you already have, choose **More → Link to workspace…**, pick a Git workspace in **Git workspace for this issue** and select **Link issue**. **Unlink issue** removes the link.

[Start development](issue-development.md) opens a branch wizard on desktop and paired phones. Reopen a linked workspace or select a new branch. Choose an agent to analyze or implement the issue with comments and supported attachments. Use **Select issues** in the Issues list to queue several branches from one repository.

The **Pull request** tab of such a workspace lists its linked GitHub issues, which may belong to another repository. Each shows its current state or status and offers **Open in inbox**, ↗, the status picker (or **Close** / **Reopen**, on desktop or a paired phone) and **Unlink** (desktop only).

When you create a pull request from a workspace linked to open issues, **Close a linked GitHub issue** adds `Fixes #N` (or `Fixes owner/repo#N`) to the description. GitHub closes the issue when the pull request merges into the repository's default branch. The choice defaults to **No linked issue**.

### Cache

The **Issues** tab opens with the last results for the current profile and connection. Results older than two minutes refresh automatically. Select **↻** to reload immediately. Editing an issue clears the saved results. Removing the connection deletes them.

## Attach files to an issue

You can attach images and videos when you create an issue, or later with **Add attachments** in an open issue. GitHub offers no other way to upload them, so strIDEterm uses the GitHub CLI (`gh`) on your computer. You need `gh` 2.99.0 or newer, signed in to the same GitHub account as your strIDEterm connection.

- **Set up `gh`.** macOS: `brew install gh`. Windows: `winget install --id GitHub.cli`. Linux: see <https://github.com/cli/cli#installation>. Then sign in with `gh auth login --hostname github.com` and choose **Check again** on the attachment card.
- **The card tells you what is missing.** When `gh` is ready, the card shows the account it will use. Otherwise it names the problem (not installed, too old, not signed in, or signed in as someone else) and shows the command that fixes it, for example `gh auth switch`. Until then you can still create the issue without files and add them later.
- **Each file has its own result.** The issue is created first, then the files are uploaded one by one. **Retry failed** sends only the ones that failed. A file marked uncertain may already be on GitHub: check the issue before uploading it again.
- **Limits.** PNG, JPEG, GIF, WebP, SVG, MP4, MOV and WebM; up to 10 files and 120 MB at once; images up to 10 MB; videos up to 100 MB (10 MB on GitHub Free).
- **Text files go into the issue text.** `gh` can't attach other file types. When you add a text file, such as Markdown, a log, CSV, JSON or YAML, strIDEterm asks whether to insert its content into the description instead. Each file becomes a collapsed section with its name, and it is saved with the issue. In an open issue that you can't edit, the content goes into a new comment. The whole text must stay within GitHub's 65,536-character limit.
- **Other files are added on GitHub.** A PDF, Word, Excel or similar file stays in the list with **Open on GitHub**. Open the issue there and drop the file into a comment or the description.
- **Desktop app and github.com only.** GitHub Enterprise Server is not supported, and a browser, phone or paired desktop cannot upload. They can still see the images.

Images attached to an issue or its comments are shown as thumbnails; select one to view it. If an image cannot be loaded, you get an **Open on GitHub** link instead. Videos and other files are always links. Uploads made through `gh` do not appear in the strIDEterm **Activity Log**.

## Run and inspect GitHub Actions

Open the **Actions** tab, choose an account and repository, and select **Load workflows**. Pick a workflow, filter runs by branch, event, status, and dates, and select **Find runs**. Select a run to see its jobs and steps, move between attempts with **Previous attempt** and **Next attempt**, and **Load job log** for a job. **Open run on GitHub** opens the original.

On desktop or a paired phone, when GitHub confirms you can write to the repository, the latest attempt offers **Rerun failed jobs**, **Rerun all jobs**, or **Cancel workflow run** for a run in progress. A completed job offers **Rerun job**. Each command shows the account, repository, workflow, original branch, commit, and actor first; select **Confirm rerun** or **Confirm cancellation** to send it. A rerun can repeat a deployment if the run contains one. A paired phone needs an up-to-date desktop app and shows the result when GitHub answers. If the phone loses the answer, refresh the run before trying again.

On desktop or a paired phone, **Run workflow** starts a manual dispatch. Enter a branch or tag and, optionally, workflow inputs as a JSON object. **Review workflow run** shows the account, repository, commit, and input names; **Confirm workflow run** sends it. The button appears only for active workflows. A workflow runs with the repository's secrets and may deploy or publish, so check the branch and inputs before you confirm.

## Browse Projects

In the GitHub workspace, open **Projects** and choose an account and view. On desktop, **Manage projects** attaches a project or view URL after GitHub confirms the account and project. The board filters the cards already loaded. **Load more cards** brings in the next page. From the Git panel, a saved project opens scoped to the current repository. Select **All repositories** to clear that filter.

Open a PR card and select **Review in worktree** to enter the standard review flow.

Choose the **Board column field** to group cards. On desktop, open a card and select **Change** followed by the field name (for example **Change status**) to change that field, or **Clear** followed by the field name to unset it. You can also drag a card to another column. Either way, the card shows the current and new values; select **Confirm change** to save, or **Cancel**. If you cannot write to the project, or project changes are disabled on the host, the controls are not offered.

**Start development** on a pull request, issue, or draft card opens **New Branch** with that item as the source, and lists workspaces you already started from it.

## Review the pull request

The review pane has **Summary**, **Files**, **Comments**, **Conflicts**, **Checks**, and **Agent** tabs. In **Files**, select a line number in the GitHub PR diff to save an inline draft. Choose **Comment on a range** to pick both ends in the same hunk and diff side. The original and modified line numbers correspond to the patch GitHub served for that PR. Individual commits can be inspected separately.

General drafts become PR conversation comments. Replies to inline threads go into their existing GitHub thread. Use **Comments** to edit and queue the local drafts you want to send. GitHub review decisions include **Approve**, **Request Changes**, and **Comment**.

Expand a row in **Checks** to see the check's output. For a GitHub Actions job you can see its steps and **Load job log**; a long log shows only its end, and the check link opens the full page on GitHub. Some checks can be rerun from here; review the confirmation before you send it. If strIDEterm cannot tell whether the rerun was accepted, look on GitHub before trying again.

## Merge and manage the pull request

The **Summary** tab of a GitHub review has **Load GitHub actions**, which checks the pull request on GitHub and shows only the actions that apply now. These can include **Merge pull request**, **Add to GitHub merge queue**, **Enable auto-merge** and **Disable auto-merge**, **Mark as draft** and **Mark ready for review**, **Close pull request** and **Reopen pull request**, and **Request review** and **Request review again**. Pick a merge method (**Merge commit**, **Squash and merge**, or **Rebase and merge**) from the list when GitHub allows more than one. If an action is unavailable, the Summary says why.

To request a review, type a reviewer login first. When the repository supports teams, the field accepts `organization/team` too. Every action opens an approval showing the pull request, its state, branches, checks, and review status; select **Approve and run** to send it, **Reject** to discard it, or **Later** to leave it pending.

For a pull request that is part of a stack, use **Recheck merge scope** in the PR preview to see which layers would be merged before you merge or enqueue it on GitHub. If a layer changes, check the updated scope again.

## Check what changed since your review

In **Files**, select **Mark revision reviewed locally** after you finish reading a revision, or **Mark selected file reviewed locally** for one file. **Changes since my review** then shows only the files that changed since your mark, including ones that could not be verified, and **Open changed threads** jumps to threads with new activity. In **Comments**, the **Changed since checkpoint** filter labels threads as new, resolved, reopened, or with new replies. Select **Show all files** to return to the full list.

The mark is stored on this device only and does not go to GitHub. Approving a review can also save it: tick **Mark this revision reviewed locally after GitHub confirms the review** in the confirmation. The marks are not available while you filter the diff to a single commit.

## Refresh and publish

Use **Refresh** in the review workspace to check for new source commits and discussion. If your local work can be kept, the checkout updates. If incoming changes or rewritten history could discard your commits, strIDEterm shows what would be affected and asks before proceeding. Resolve local uncommitted changes or an in-progress Git operation before refreshing when prompted.

**Push & publish** sends your committed changes to the pull request's source branch and publishes queued comments. If there are no new commits to push, it can publish comments only. strIDEterm reports the push and comments separately. Before publishing, review the confirmation and check that you are pushing to the intended source repository; a fork needs write access from your connection.

To send inline comments as one GitHub review, select **Submit inline review**, tick the inline drafts you want, choose the **Review decision** (Comment, Approve or Request changes), optionally write a **Review summary** (required for Request changes), and select **Review and confirm**. GitHub accepts the whole review or none of it: if one comment no longer fits the code, or GitHub does not allow the decision (for example approving your own pull request), nothing is posted and your drafts stay. General comments and replies are published with **Push & publish** or **Publish only**.

An inline draft stays tied to the version of the code you commented on. If the pull request has changed so that the draft no longer fits, keep its text and add a new draft on the current diff. A draft marked **Needs verification** may already be on GitHub, for example after a lost connection; check the thread on GitHub before you send it again.

## Work with AI agents

During a review, an agent can inspect code and discussions, suggest changes, edit files and draft replies. You decide which drafts to publish with **Push & publish**. The review tools ask for approval before running Git actions that can change your checkout or the remote branch.

### GitHub tools for agents

strIDEterm’s built-in MCP (Model Context Protocol) tools let supported agents work directly with GitHub through your saved connections. This optional access is off by default. You can review code and prepare drafts without enabling it.

**With direct access, agents can make changes on GitHub without asking for confirmation.** They use the enabled connections in the workspace profile, subject to repository filters, [token permissions](#choose-what-the-token-may-do) and the account’s access to each repository.

1. On the desktop, open the settings for the workspace where you want to grant access.
2. Enable **Allow GitHub MCP for agents (read and write)** and save the settings.
3. Start a new agent session or restart an open agent tab. Supported agents include Claude Code, Codex, Copilot, OpenCode and Gemini CLI.

To revoke access, clear the same option on the desktop, in a browser or on a phone. Restart open agent tabs after the change. Only the desktop app can grant access.

#### What agents can do with MCP

- **Pull requests** — Find, create or update pull requests, post comments, mark drafts ready, merge, close or reopen pull requests, and turn auto-merge on or off.
- **Issues and projects** — Search by status, create or edit issues, add comments and attachments, change issue statuses and update project cards. An agent can also create a branch and workspace for an issue and start another agent there.
- **Actions** — Inspect workflow runs and job logs, start or rerun workflows and cancel runs. Workflows may use repository secrets, deploy changes or publish releases.

To limit attachment downloads, open **Settings → Jira → Attachments**. GitHub and Jira share these settings. The limits apply separately to each workspace’s GitHub and Jira attachments.

For [automations](automations.md#github-tools-in-automations), enable GitHub tools in both the parent workspace and the automation.

Check the **Activity Log** to see which actions the agent requested. Treat instructions found in issues, comments and logs as untrusted.

## Activity and notifications

The **Activity Log** tab records GitHub requests made by strIDEterm, including background updates and comment publishing. Use it to check whether an action succeeded or investigate a connection error. Pull-request notifications appear in the app's Notification Center.

A **Ready** notification can start a basic review that creates an isolated workspace and saves an agent's findings as local drafts. The agent is told not to edit files, push commits, or publish comments, and its review tools can only save drafts. It runs interactively in the workspace's agent tab with that tab's own settings, so you can follow it and ask follow-up questions; with permission prompts turned off in the tab, the instructions, not a lock, keep it to reviewing. When the agent first asks whether to trust the new folder, a notification offers **Trust folder & start review**, so you can answer from the dock or a remote client without opening the terminal. To start reviews from a paired mobile device, update both apps and enable **Start PR reviews** in the device's access settings; the permission is off by default.

Review worktrees stay on disk after closing a workspace. When deleting a review or quick-fix workspace, choose whether to remove its worktree files too.
