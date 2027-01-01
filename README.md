# strIDEterm

**strIDEterm** organizes your shells, AI coding agents, code reviews, Docker, and Git into workspaces you can access from anywhere — no more chaos across terminals, just focused work.

![Workspace](docs/images/screenshot-workspace.png)

## Features

- **Workspaces** - organize projects into separate workspaces, each with its own terminal tabs, working directory, and settings. In **Working directory**, `~` refers to the home folder on the computer running strIDEterm, even when you create the workspace from a phone. Use `~/works/project` on macOS, Linux or Windows. Windows also accepts `~\works\project`.
- **Dashboard** - open **Dashboard** in the sidebar for the current profile’s requests, results, running tasks, active agent terminals and workspaces, plus provider usage when available. Choose **Customize** to show or hide sections and optionally open the dashboard on startup on this device. Selecting an alert opens its details for review.
- **Tab Templates** - quickly add Shell, Claude Code, Codex, Gemini CLI, GitHub Copilot, OpenCode, Dev Server, Files, and other preset tabs
- **File Manager** - browse and edit files in a tree, or use [Commander](#files-commander) to work with two folders side by side
- **Embedded Browser** - open web pages directly in a tab with URL bar and navigation controls
- **Profiles** - group workspaces (e.g. Work, Personal, Client projects) with a colored profile bar; each profile can be pinned to its own window for parallel use. Profiles are an organizational construct, not a security boundary — credentials, the state file, and runtime managers are shared across profiles in one install
- **Workspace Grid (Split Panes)** - pin up to four workspaces side by side in five layouts (columns, rows, top-split, left-split, 2×2 grid). Drag workspaces from the sidebar into a cell, swap cells, or toggle the grid with `Ctrl+Shift+G`. The grid is saved per profile
- **Tab Split Layouts** - within a single workspace, arrange terminal tabs in columns, rows, or a grid — see multiple tabs at once without switching
- **Multiple Windows** - open additional windows with `Ctrl+Shift+N`, each pinned to one profile (a profile can be open in at most one window at a time). Window bounds and display assignment persist across restarts
- **Git Integration** - branch info, dirty count, commit log, worktree creation, and Lazygit support
- **Multi-repo Workspaces** - group sibling repositories (e.g. microservices) under one workspace via `gitRoots`; Git pane shows a repo switcher above the tabs, and a dedicated Bulk sub-tab runs Fetch all / Pull all (ff-only) across every repo with per-row status. Single-repo behavior is unchanged when `gitRoots` is empty or has a single entry.
- **Azure DevOps PR Review** - browse pull requests, review changes with AI agents, and publish updates — see the [Azure DevOps review guide](docs/azure-devops-review.md)
- **GitHub PR Review** - browse pull requests, review changes with AI agents, and publish updates — see the [GitHub review guide](docs/github-pr-review.md)
- **GitLab** - search, follow and review merge requests on GitLab.com or self-managed GitLab, track changes since your last review, work with issues, inspect project pipelines, and give agents or automations GitLab tools. [GitLab guide](docs/gitlab-mr-review.md)
- **Gitea PR Review** - browse pull requests, issues, repository projects and Actions on a Gitea instance, and review changes with AI agents. See the [Gitea review guide](docs/gitea-pr-review.md).
- **[Start development](docs/issue-development.md)** from a Jira, GitHub, GitLab or Gitea issue on desktop or a paired phone. Prepare a branch, ask an agent to analyze or implement the change, or queue multiple Jira or GitHub issues.
- **Jira** - search issues and boards in Jira Cloud or Data Center, comment and change status, and start development on an issue in a new branch workspace with an AI agent — see the [Jira guide](docs/jira.md)
- **Dashboard** - see on one page what needs you, what is running and which worktrees are not merged yet — see the [dashboard guide](docs/dashboard.md)
- **Working in isolation** - run a workspace's AI agents in a sandbox that cannot read your home folder or reach the network except through strIDEterm — see the [isolation guide](docs/agent-isolation.md)
- **Agent Task Runner** - supervise coding tasks with Worker and Judge agents from supported AI coding tools — see the [Agent Task Runner guide](docs/agent-task-runner.md)
- **Automations** - run agents or tasks on a schedule or integration event — see the [automations guide](docs/automations.md)
- **Task agents from a planning terminal (internal MCP)** - supported AI agents can prepare and monitor a task, then wait for your approval before starting
- **Docker Manager** - list containers, run actions, open shells, and stream logs
- **SSH Support** - connect to remote machines, browse and preview running tmux sessions, and resume them in a workspace tab — see the [SSH guide](docs/ssh.md)
- **Remote Access** - access your workspace from any device via LAN or Cloudflare tunnel with QR code; browser sessions expire after 24 hours idle or 7 days total by default and can be revoked in Remote Access
- **Attach profiles of another computer** - show the profiles of a second strIDEterm on your network in windows of this one, while its terminals, agents and files stay on that computer — see the [attach profiles guide](docs/attach-profiles.md)
- **Telegram Bot** - receive alerts and control selected app features from a Telegram chat — see the [Telegram guide](docs/telegram.md)
- **Plugins** - extend functionality with plugins (Docker Ops and System Monitor built-in)
- **Notifications** - the bell counts pending requests, failures and results awaiting review. Open **Alerts** to answer questions in **Needs you**, work through finished runs in **Ready to review**, or expand **Activity** for routine updates. A bell on a terminal tab shows which session to visit. Opening a result moves it to Activity automatically. [Notification workflows](docs/notification-inbox.md)
  - Audio ding when focused, system notification when in background
  - OSC 133 shell integration (auto-injected for bash/zsh/PowerShell) for instant detection
  - Silence-based heuristics for AI agents with configurable timing
  - Optional notification hooks for [Claude Code](https://docs.anthropic.com/en/docs/claude-code/hooks), [Gemini CLI](https://geminicli.com/docs/hooks/), [Codex CLI](https://developers.openai.com/codex/hooks), and GitHub Copilot CLI, plus a native [OpenCode plugin](https://opencode.ai/docs/plugins/) — configure each provider in **Settings → Agent hooks** to receive input requests and turn results. Codex requires v0.121.0+ on Windows; Copilot requires v1.0.32+.
  - **Questions are told apart from idle waiting**: a permission prompt, an `AskUserQuestion`, an MCP elicitation dialog or a background session needing input raises a distinct `question` alert — its own icon, its own three-tone sound, a toast that does not disappear on its own, text saying _what_ is being approved ("Bash: chmod +x deploy.sh"), and a separate Telegram filter. An `idle_prompt` by itself stays in **Activity** without adding to the count.
  - **Optional auto-approve with an audit trail** (Claude Code, off by default): strIDEterm can answer tool permission prompts for you so the agent does not stop at them. A request Claude's sandbox blocks for network access is the exception: it reaches strIDEterm with no way to answer it, so its prompt still appears. Every decision is recorded in SQLite, shown in the searchable Approvals tab of the notification panel, added silently to the Notification Center and optionally forwarded to Telegram — and if the record cannot be written, the approval does not happen. `AskUserQuestion`, `ExitPlanMode`, task workspaces and any session that cannot prove it belongs to a terminal this instance spawned are never auto-approved, and the setting cannot be switched on from a remote client
  - Tune notification sources and timing in **Settings → Notifications** or use environment variables.
- **Keyboard Shortcuts** - navigate workspaces, tabs, windows, and the grid entirely from the keyboard — see the [shortcut reference](#keyboard-shortcuts) below
- **Light/Dark Theme** - full theme support including terminal colors and title bar
- **Drag & Drop** - reorder workspaces and tabs by dragging
- **Mobile-Responsive Remote UI** - the web client served by the remote-access server adapts to phone-width viewports: the workspace sidebar, Git pane chrome, Azure DevOps / GitHub / GitLab / Gitea PR inbox and review panes, and per-tab actions all collapse into popovers and full-width controls so you can drive a workspace from a phone over LAN or a Cloudflare tunnel
- **Select Text by Touch** - a long press in the terminal (or the ⿴ control on any touch device, or **Select text** in the mobile input bar's ⋯ menu) opens a snapshot of the visible screen as plain text. Select words and ranges with the phone's own handles and copy with **Copy selection**, **Copy all**, or the system Copy menu — the snapshot holds still while the PTY keeps writing and a TUI keeps repainting. **Include earlier output** re-takes it with up to 500 lines of scrollback
- **Free and hosted features** — local terminals, workspaces, agents, LAN access, and Cloudflare Quick Tunnel are free and work without an account. Hosted Mobile companion services require a subscription. See [strIDEterm Mobile](https://strideterm.com/mobile/) and the [account and billing guide](docs/account-and-billing.md) for setup and plan management.

## Screenshots

| Welcome Screen                                 | Add Workspace                                    | Create Workspace                                       |
| ---------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------ |
| ![Welcome](docs/images/screenshot-welcome.png) | ![Add](docs/images/screenshot-add-workspace.png) | ![Create](docs/images/screenshot-create-workspace.gif) |

| Notifications                                        | Remote Access                                       | Lazydocker                                           |
| ---------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------- |
| ![Notifications](docs/images/notification-inbox.png) | ![Remote](docs/images/screenshot-remote-access.png) | ![Lazydocker](docs/images/screenshot-lazydocker.png) |

## Installation

**[Download the latest release](https://github.com/jstradej/strideterm/releases/latest)** — pre-built installers are available for all major platforms:

| Platform | Format                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------- |
| Windows  | NSIS installer (`.exe`), portable, or [Microsoft Store](https://apps.microsoft.com/detail/9PBP826FCHF7) |
| macOS    | [Homebrew](#macos--homebrew-recommended) (recommended), or DMG (`.dmg`) — `-mac-arm64` / `-mac-x64`     |
| Linux    | AppImage (`.AppImage`) + Debian package (`.deb`)                                                        |

### macOS — Homebrew (recommended)

```bash
brew install --cask jstradej/tap/strideterm
```

Homebrew picks the Apple Silicon or Intel build for you and installs the signed and notarized app. The app then updates itself from **Settings → About**.

Windows users can also install strIDEterm from the [Microsoft Store](https://apps.microsoft.com/detail/9PBP826FCHF7). The Store updates that copy itself, so the app does not check GitHub for updates there. A GitHub build installed beside it is a second copy using the same `~/.strideterm` data directory.

Nightly builds from the latest `master` are also published on the [Releases page](https://github.com/jstradej/strideterm/releases).

> **macOS DMG — pick the right architecture:** Apple Silicon Macs (M1, M2, M3, M4) need the `-mac-arm64.dmg`; Intel Macs need the `-mac-x64.dmg`. The arm64 binary runs natively on Apple Silicon; the x64 binary runs through Rosetta 2 translation, which adds noticeable latency to the WebGL terminal renderer (laggy scroll, sluggish redraws). If you're not sure which Mac you have: **Apple menu → About This Mac → "Chip"** says "Apple M…" for arm64 or "Intel" for x64. To verify a running install: open Activity Monitor, find `strIDEterm`, and check the **Kind** column — `Apple` means native, `Intel` means Rosetta.

> **macOS — "strIDEterm is damaged and can't be opened" or "Apple could not verify…":** stable releases from 3.4.10 on are signed and notarized and open without this warning. Nightlies and older releases are ad-hoc signed and can trigger it. For a GitHub build you trust, drag strIDEterm to Applications, allow it in **System Settings → Privacy & Security → Open Anyway**, or clear the quarantine flag and launch it again:
>
> ```bash
> xattr -dr com.apple.quarantine /Applications/strIDEterm.app
> ```

### Updating

On supported desktop installations, open **Settings → About** to download a stable update. When it is ready, choose **Restart and install**. For supported package formats and what happens during the restart, see the [update guide](docs/updating.md).

### Quick install

The snippets below resolve the latest release tag from the GitHub API and download the matching artifact. They produce the same installers as clicking the buttons above.

<details>
<summary><b>Linux — AppImage</b> (universal)</summary>

```bash
VER=$(curl -fsSL https://api.github.com/repos/jstradej/strideterm/releases/latest | grep -m1 '"tag_name":' | cut -d'"' -f4 | sed 's/^v//')
curl -fL -o strIDEterm.AppImage \
  "https://github.com/jstradej/strideterm/releases/latest/download/strIDEterm-${VER}.AppImage"
chmod +x strIDEterm.AppImage
./strIDEterm.AppImage
```

AppImage requires FUSE. On Ubuntu 24.04+ install `libfuse2t64`, on older Debian/Ubuntu install `libfuse2`. To skip FUSE entirely, launch with `./strIDEterm.AppImage --appimage-extract-and-run`.

</details>

<details>
<summary><b>Linux — Debian / Ubuntu</b> (`.deb`)</summary>

```bash
VER=$(curl -fsSL https://api.github.com/repos/jstradej/strideterm/releases/latest | grep -m1 '"tag_name":' | cut -d'"' -f4 | sed 's/^v//')
curl -fL -o /tmp/strideterm.deb \
  "https://github.com/jstradej/strideterm/releases/latest/download/strideterm_${VER}_amd64.deb"
sudo apt install /tmp/strideterm.deb
strideterm
```

</details>

<details>
<summary><b>macOS — Apple Silicon (arm64)</b> — M1, M2, M3, M4</summary>

```bash
VER=$(curl -fsSL https://api.github.com/repos/jstradej/strideterm/releases/latest | grep -m1 '"tag_name":' | cut -d'"' -f4 | sed 's/^v//')
curl -fL -o strIDEterm.dmg \
  "https://github.com/jstradej/strideterm/releases/latest/download/strIDEterm-${VER}-mac-arm64.dmg"
open strIDEterm.dmg
```

</details>

<details>
<summary><b>macOS — Intel (x64)</b> — Intel Macs only; do NOT use on Apple Silicon (Rosetta makes rendering slow and is being phased out by Apple)</summary>

```bash
VER=$(curl -fsSL https://api.github.com/repos/jstradej/strideterm/releases/latest | grep -m1 '"tag_name":' | cut -d'"' -f4 | sed 's/^v//')
curl -fL -o strIDEterm.dmg \
  "https://github.com/jstradej/strideterm/releases/latest/download/strIDEterm-${VER}-mac-x64.dmg"
open strIDEterm.dmg
```

</details>

<details>
<summary><b>Windows — installer</b> (PowerShell)</summary>

```powershell
$ver = (Invoke-RestMethod https://api.github.com/repos/jstradej/strideterm/releases/latest).tag_name.TrimStart('v')
Invoke-WebRequest -Uri "https://github.com/jstradej/strideterm/releases/latest/download/strIDEterm-Setup-$ver.exe" -OutFile strIDEterm-Setup.exe
Start-Process .\strIDEterm-Setup.exe
```

</details>

<details>
<summary><b>Windows — portable</b> (PowerShell)</summary>

```powershell
$ver = (Invoke-RestMethod https://api.github.com/repos/jstradej/strideterm/releases/latest).tag_name.TrimStart('v')
Invoke-WebRequest -Uri "https://github.com/jstradej/strideterm/releases/latest/download/strIDEterm-$ver-win-x64.exe" -OutFile strIDEterm.exe
.\strIDEterm.exe
```

</details>

Building from source is for contributors; see the [Development Guide](docs/development.md).

## Configuration

All state is stored in `~/.strideterm/`:

- `strideterm-state.json` - workspaces, profiles, settings, tab templates
- `logs/` - structured application logs (winston, configurable level)
- `plugins/` - user plugins directory

### Settings

Open **Settings** with the gear in the sidebar. Select **Terminal**, **Isolation**, **Jira** or **SSH** to reveal its pages. In a narrow window, the section picker lists each page by its full name, such as **SSH hosts**.

Under **Appearance → Sidebar**, choose which sections and shortcuts to show. Hiding **In split** keeps the split open. Hiding **Running agents** leaves the agents running. The workspace tree and search stay available. These choices apply on this device, except **Recently worked**, which uses the clock button’s setting for the current profile. On a paired phone, that setting also stays on the phone.

| Sidebar group     | Where to go                                                                                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preferences       | **Appearance**, **Terminal** (Font size, File links, Image paste), **Git**, **Tab templates**, **Notifications**                                                                                                                               |
| Agents            | [Isolation](docs/agent-isolation.md) (Settings, [Registries](docs/agent-isolation.md#private-package-registries)), [Agent hooks](#agent-notification-hooks), [Automations](docs/automations.md#pause-all-automations)                          |
| Integrations      | [Jira](docs/jira.md) (Connections, Comments, Attachments), [GitHub](docs/github-pr-review.md), [GitLab](docs/gitlab-mr-review.md), [Gitea](docs/gitea-pr-review.md), [Azure DevOps](docs/azure-devops-review.md), [Telegram](docs/telegram.md) |
| Access & security | [SSH](docs/ssh.md) (Settings, Hosts, Keys), [Remote access](#remote-access), [Credentials](docs/ssh.md#protect-saved-credentials)                                                                                                              |
| Application       | **Diagnostics** for logs and notification metrics, [About](docs/updating.md) for version details, updates and project links                                                                                                                    |

Preferences save as you edit. **Saved** appears briefly after a successful change. Switching pages or returning to the workspace waits for pending changes. If a write fails, your edit stays on the page and you can choose **Retry**. For a new [SSH host](docs/ssh.md), open **Settings → SSH → Hosts**, choose **+ Add host**, enter the connection details and select **Save host** at the bottom of the form.

To add a [GitHub](docs/github-pr-review.md#connect-github), [GitLab](docs/gitlab-mr-review.md#connect-gitlab), [Gitea](docs/gitea-pr-review.md#connect-gitea) or [Azure DevOps](docs/azure-devops-review.md#connect-azure-devops) connection, choose the provider under **Settings → Integrations** and select **Add connection**. You can also manage connections in the provider's workspace. To change a stored token, open **Settings → Credentials** and choose **Change** on the matching entry.

On a paired phone, **Appearance** applies to that WebView. **Git**, **Tab templates** and **Notifications** change settings on the host. **Agent hooks** shows the installation status of each provider. Configure hooks on the desktop. The picker also includes **Terminal**, **About** and, when supported, **Automations**. Browsers and phones connected to the same desktop share its remote terminal font size.

For GitHub builds, strIDEterm checks for new releases on startup and shows a sidebar notification when one is available.

### Multiple Instances (Custom Data Directory)

You can run multiple strIDEterm instances side by side (e.g. a packaged EXE and a dev build) by giving each its own data directory:

```bash
# Packaged app
strideterm.exe --data-dir C:\Users\me\.strideterm-dev

# Dev mode
STRIDETERM_DATA_DIR=~/.strideterm-dev npm run dev:electron

# Or pass it directly to Electron
npx electron . --data-dir ~/.strideterm-dev
```

Each data directory gets its own state file, logs, credentials, and single-instance lock. The window title shows the directory name as a suffix so you can tell instances apart. `--data-dir` takes precedence over the `STRIDETERM_DATA_DIR` environment variable.

### Terminal Renderer (WebGL)

Click or tap a Kitty PNG or Sixel image in the terminal to open a full-window preview. Use **←** and **→** or the on-screen arrows to browse images in terminal order. The gallery keeps the images available when you opened it, even if the program clears the screen. Zoom with the wheel, a pinch or **+** and **−**. Drag to pan, or use **Shift+←** and **Shift+→** horizontally and **↑** and **↓** vertically. Press **1** for actual size, **0** to fit the image to the window and **Esc** to close. The preview uses the pixels sent by the terminal program and leaves the terminal font size unchanged.

**Copy image** (**Ctrl/Cmd+C**) and **Save PNG** (**Ctrl/Cmd+S**) use the original image resolution at any zoom. Copy requires a secure connection and a browser with image clipboard support. In the phone app, **Share PNG** opens the system share sheet on devices that support file sharing.

The terminal pane uses a WebGL renderer by default — it draws the whole viewport in a single GPU call, which keeps scrolling smooth under heavy TUI traffic (Claude Code, htop, tig, lazygit, etc.). On startup strIDEterm probes WebGL2 support: it creates a test context with `failIfMajorPerformanceCaveat`, blacklists known software rasterizers (SwiftShader, llvmpipe, Microsoft Basic Render), and compiles a trivial shader. If any step fails, the terminal silently falls back to the built-in DOM renderer. Every probe result and load attempt is written to `logs/strideterm.log` under the `[renderer]` label so you can see why a fallback happened.

If WebGL renders incorrectly on your device (giant glyphs, blank canvas, or visual glitches — occasionally observed on older Macs and certain Intel iGPUs) you can force the DOM renderer:

```bash
# Per-launch (CLI flag — wins over the env var)
strideterm --no-webgl

# Globally (environment variable)
STRIDETERM_DISABLE_WEBGL=1 strideterm
```

`--no-webgl` is the recommended fix when one desktop installation is affected — add it to your shortcut, `.desktop` file, or launch command. The env var is convenient when you want the same behavior across every shell and shortcut on a host. Remote web/mobile clients also try the WebGL renderer now; unsupported implementations stay on the DOM renderer, and a lost context is disposed and retried with a bounded fallback policy.

## Remote Access

For remote access, we recommend installing strIDEterm using the pre-built installers above. In **Settings → Remote access**, choose **Open** next to the connection you want to manage.

- **Mobile** — pair the [strIDEterm mobile app](https://strideterm.com/mobile/) with your desktop. Sessions through the managed relay are end-to-end encrypted between your phone and desktop.
- **Desktops — hosting** — let another computer [attach profiles](docs/attach-profiles.md) from this one.
- **Browser** — choose **LAN** for the same trusted local network, **Cloudflare** for a temporary Quick Tunnel, or **VPS / Custom** for your own server or domain. If strIDEterm cannot find cloudflared, select **Cloudflare**, enter the **cloudflared path** and choose **Use path**.

The branch indicator in a remote terminal shows the number of uncommitted files. The host checks the repository when you open the workspace and follows local edits and commits while you work, even with the Git tab closed.

For a LAN QR code, open **Browser**, select **LAN** and choose **Enable browser sharing** if sharing is off. Check **Allow access from other devices on the network**. The QR code appears when the server is running and has a LAN address. If the port is in use, [choose a different port](docs/development.md#browser-sharing-port) and restart strIDEterm.

Keep shared links and QR codes private because they include your access token. If you expose one, select **Regenerate token** and use the new link. LAN connections are not encrypted.

## Telegram Bot

strIDEterm can forward workspace alerts to a Telegram chat and let you reply to act on them — start a task, pause / resume agents, capture screenshots, fetch task files, open a PR review. The whole feature uses Telegram's `getUpdates` long-polling API, so the strIDEterm machine only needs outbound HTTPS to `api.telegram.org` (no public webhook, no Cloudflare tunnel).

1. Talk to **[@BotFather](https://t.me/BotFather)** in Telegram → `/newbot` → copy the token
2. Send `/start` to your new bot from your account
3. Open **Settings → Telegram**, choose **+ Add connection**, paste the token, select **Detect chat**, then **Verify and add connection**.

The Telegram tab in the notification panel shows each connection's status, poll interval, and forward filter at a glance, with a one-click **Configure** shortcut. From the bot, `/menu` is the recommended entry point on mobile — it gives one-tap access to status, new task, screenshot, workspaces, and help.

The bot token is stored securely by the operating system, and the bot only responds to the configured chat.

## Agent Task Runner

strIDEterm can run a supervised coding loop where a **Worker** agent implements your task while a **Judge** agent independently verifies the results. Worker and Judge can each be **Claude Code**, **Codex CLI**, **Gemini CLI**, **GitHub Copilot**, or **OpenCode** — mix and match (e.g. Claude worker + Copilot judge). Between rounds, the runner uses git diffs to give the judge full context of what changed.

1. Create a task workspace from the sidebar context menu
2. Pick the Worker and Judge providers and models (or use a custom CLI command)
3. Describe what you want built. The runner pre-fills a generic verification block — concrete commands belong in your brief
4. Press Start — the Worker codes, the Judge reviews, repeat until done

Key features: editable `TASK.md` brief and `WORKER.md` rules, TODO/WORK_LOCK file protocol, periodic context refresh (shower mode) for long tasks, and a Dashboard tab showing round-by-round progress with judge feedback.

Use any supported AI coding tool installed on your computer to run Worker and Judge agents.

## Internal MCP

strIDEterm's built-in MCP servers give supported AI agents access to app capabilities:

- **Task orchestration** — supported AI agents can prepare and monitor coding tasks; strIDEterm asks you to approve the task before it starts.
- **Automations** — agents with task tools enabled can manage automations belonging to their current workspace; their changes appear in Notification Center.
- **Pull-request review** — AI agents can help inspect and respond to pull requests and merge requests in Azure DevOps, GitHub, GitLab and Gitea review workspaces.
- **Gitea** — with workspace opt-in, agents can read and update issues, pull requests and Actions through the profile's Gitea connections. See the [Gitea agent tools](docs/gitea-pr-review.md#agent-tools).
- **SSH commands** — supported AI agents can run commands on saved SSH hosts from a terminal.
- **Jira** — in workspaces where you allow it, AI agents can read Jira issues and boards and propose comments for you to post.

## Agent Notification Hooks

Tabs and the workspace list show live status from programs that send OSC 7501, including Codex. This display is on by default. Turn it off in **Settings → Notifications → Show program status (OSC 7501)**. Status reports alone never trigger notifications, approve requests or finish tasks. Keep agent hooks enabled for those workflows.

Claude Code, Codex and OpenCode tabs also show what the conversation is about, in the tab name, in notifications and in Telegram and phone messages. A tab you named yourself keeps its name and adds the topic in brackets, for example `Backend (Fix the login)`. A tab with a default name shows the topic first, for example `Fix the login (Claude Code)`. `/clear` removes the topic until your next prompt. Gemini CLI and GitHub Copilot tabs keep their name. Turn this off in **Settings → Notifications → Show the agent's topic in tab names and notifications**.

strIDEterm integrates with each supported agent CLI's hook system to capture finished turns and input requests as they happen. New requests and finished agent turns both trigger alerts. Find results in **Ready to review**. Enable **Also notify me about background activity** for routine updates. In **Settings → Agent hooks**, enable **Agent notification hook** and choose **Configure** for each provider you use.

| Provider       | Config location                                                             | Events registered                                                                                                                                                                                                                                                     | Notes                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code    | `~/.claude/settings.json`                                                   | SessionStart, Notification, UserPromptSubmit, Stop, Interrupt, StopFailure, SessionEnd, SubagentStart, SubagentStop, TaskCreated, TaskCompleted, TeammateIdle, PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, PostToolBatch, ElicitationResult | If the status shows **Partial**, choose **Configure Claude Code** to move answered permissions to Activity when the tool reports its result.                                                                                                                                                                                                             |
| Gemini CLI     | `~/.gemini/settings.json`                                                   | AfterAgent, Notification, BeforeAgent                                                                                                                                                                                                                                 | Event names auto-mapped to Claude aliases                                                                                                                                                                                                                                                                                                                |
| Codex CLI      | `~/.codex/hooks.json` + `[features] hooks = true` in `~/.codex/config.toml` | SessionStart, UserPromptSubmit, Stop, Interrupt, SessionEnd, SubagentStart, SubagentStop, PermissionRequest, PostToolUse, PreModelRequest, PostModelRequest                                                                                                           | Requires Codex CLI **0.121.0+** on Windows ([PR #17268](https://github.com/openai/codex/pull/17268)); first run may require approving strIDEterm hooks via `/hooks`. strIDEterm starts Codex tabs with `--no-daemon` (Codex 0.157+) so hooks and the running status stay bound to the tab; the shared background server is still used outside strIDEterm |
| GitHub Copilot | `~/.copilot/config.json` (top-level `hooks` key)                            | agentStop, sessionEnd, userPromptSubmitted                                                                                                                                                                                                                            | Requires Copilot CLI **1.0.32+**. Respects `COPILOT_HOME` env var override                                                                                                                                                                                                                                                                               |
| OpenCode       | `~/.config/opencode/plugins/strideterm-notify.js` (same path on Windows)    | session.idle, chat.message                                                                                                                                                                                                                                            | Native OpenCode plugin, not a hook entry — OpenCode's config has no `hooks` key and refuses to start if one is present. Honors `XDG_CONFIG_HOME`                                                                                                                                                                                                         |

**After an upgrade**, the desktop sidebar offers **Review in Settings** if an agent you already configured is missing hooks. Select **Configure** for each affected agent to add the listed hooks. In Codex, open `/hooks` to review new or changed commands. Opening or dismissing the reminder leaves your CLI settings unchanged. It can appear again when the set of supported hooks changes.

An interruption pauses the active task or stops an automation. A Claude API failure or unexpected session end pauses the task or marks the automation as failed. If Claude needs you to press Enter after a quota reset, strIDEterm shows the request. When Claude resumes on its own, the Task Runner cancels its scheduled retry. Automatic resumption, Claude task updates and idle teammates appear quietly in Activity when the tab has no pending alert.

In **Settings → Diagnostics → Notification metrics**, each Codex model request counts as one attempt, including retries. A failed attempt can still lead to a successful turn. The counters exclude prompts and responses.

The four hook-based providers share a single notification script (`~/.strideterm/hooks/notify.mjs`) that posts events to a local HTTP endpoint embedded in strIDEterm. The script is written automatically on startup, so you never need to edit it by hand. OpenCode reaches the same endpoint from inside its own process — its plugin reads the `STRIDETERM_NOTIFY_URL` that strIDEterm injects into every terminal session, so an `opencode` started outside strIDEterm sends nothing. Settings also exposes a **Test hook** button that runs an end-to-end probe and reports delivery latency.

**Without hooks** the Task Runner falls back to a silence-based heuristic (8 s default) for all five providers. OSC 133 shell integration only fires when a _shell_ returns to its prompt, so for interactive agent sessions (which never return to a prompt between turns) it doesn't help — hooks carry the primary signal. Hooks are optional but strongly recommended for long Judge reasoning passes where silence timers add up. Use a current CLI for the full event list. Codex handles its own approvals. strIDEterm moves answered requests to Activity when it receives a matching tool result. If you decline a request and the CLI sends no matching outcome, the question can remain visible until the turn ends.

## Search files, sessions and issues

Press **Ctrl twice** to open **Sessions**. You see **Running** first. If nothing is running, you see **Needs action** when something needs your attention, or **All** otherwise. Start typing to search all sessions. Clear the query to return to the initial filter. A filter you pick with **Tab** or a click stays active while you type.

Use **↑** and **↓** to select a row, **Enter** to open it and **Esc** to cancel. Search by type or role, such as `automation`, `worker`, `judge`, `agent` or `ssh`. Automation runs show their automation name. The original tab title is still searchable.

Press **→** at the end of the search field or tap the eye beside a terminal to preview its last 80 rows of text. **Refresh** updates the snapshot. **←** or **Esc** returns to the list with your search intact. **Enter** opens the terminal.

Choose **Recently viewed** to see up to ten open tabs in the order you last visited them, newest first. Times show when you visited each tab. Previewing a terminal leaves this history unchanged.

To switch back, press **Ctrl twice**, then **←** with the search field empty, or click **Previous**. Repeat to toggle between the two tabs, even across workspaces. This works when the previous tab is outside the current filter. Each window tracks its own recent tabs and clears them when you change profiles.

Press **Shift+Tab** to move from Sessions to **Files** and then through connected issue trackers (Jira, GitHub, GitLab or Gitea). On mobile, tap the magnifying glass in the project header to open **Sessions**. On desktop, the same button opens **Files** if the workspace has a project folder and **Sessions** otherwise. Switching away from Files stops the scan. The file query stays private to the project and is never copied into an issue search.

**Sessions** searches the current profile by workspace, folder, branch, agent or tab title. Enter opens the selected session. Choose **Review task result** to [check completed work and integrate local worktree branches](docs/agent-task-runner.md#find-a-session-and-check-its-result).

### Find and open files

The shortcut uses **Ctrl** on macOS as well. You can also click the magnifying glass in Files. On mobile, tap the current tab name and choose **Find file in project**, then tap a result to open it. Try `qod` for `QuickOpenDialog.vue`, add a folder name to narrow the results, or append `:108:4` to jump to line 108, column 4. Use **↑** and **↓** to select a result. Press **→** at the end of the input to fill in its path and a colon. Type a line number, optionally press **→** again and type a column. **Enter** opens the file and **Esc** cancels. A Files tab opens automatically if needed.

The picker shows recent files from memory. If the list is empty, press **↓** to show all files. Choose **All files** to browse the workspace in pages of 60 with the arrow buttons or **Page Up** and **Page Down**. Return to **Recent files** to stop browsing. Typing starts a search on the host. Results arrive in batches and only the best 60 matches are shown. The host uses ripgrep when available, otherwise Git or a built-in folder walk. Ignore rules depend on the tool. Use **Refresh files** to pick up changes during a search. Clearing the query, choosing a file or closing the picker stops the scan and discards the temporary list. There is no background indexing.

- In Git Changes, select a line on the new side of a diff and choose **Open file** to visit that line in the working copy. Line numbers can differ if you have additional unstaged edits.
- Right-click a folder on desktop to open a terminal or agent there. Commander uses the last selected agent.
- Drag a file over an agent tab, wait for the tab to open, then drop it in the terminal. The path is inserted without submitting the prompt.
- In Commander, select a file and choose **Compare with worktree** to compare its saved contents at the same relative path in a sibling worktree. The button appears when a sibling is registered as a workspace in the same profile.

## Files Commander

Click **◫** beside **Split** (in the sidebar on mobile) or choose **+ Tab → Files → ◫ Commander**. On desktop, **Ctrl/Cmd+Shift+J** opens Commander in the current workspace. **Ctrl/Cmd+Alt+J** or the arrow beside Commander in the Files toolbar opens another local window on the same workspace. The **File** menu also offers both commands and the **Commander** actions. On Mac keyboards with media keys, hold **Fn** to use F2–F8.

On macOS, **⌘↑** goes up, **⌘↓** opens the current item and **⌘Y** toggles Quick View. **⇧⌘N** creates a folder in Commander and opens the window picker elsewhere on desktop. **⌘C** remembers the selection inside Commander. Navigate to the destination and press **⌘V** to copy or **⌥⌘V** to move. Confirm the transfer or press **Escape** to cancel. Neither **Backspace** nor **⌘Backspace** deletes files.

Right-click the empty area of either panel to create a file or folder, paste, upload, open a terminal or refresh that folder.

On a paired phone, open **Files** or **Commander** to create, edit, rename, copy, move or delete items in a workspace. Tap **⋯** beside an item to open its menu. **Add to .gitignore** ignores the selected path. In **Files**, choose **Upload files here…** in a folder menu to select files on the phone. Choose **Save to phone…** in a file menu to save a copy with the system picker. Android streams files up to 1 GiB. On iOS the picker holds the file in memory, so the limit is 64 MiB. Both transfers require an up-to-date phone app and desktop.

In Files or Commander, click **Upload** to choose files, or drop files from your computer onto a folder or panel. The picker uses the active folder. Each file can be up to 1 GiB. Uploads require a destination that supports hard links and leave existing names untouched. Choose individual files when uploading a folder’s contents.

Both panels start in the current workspace. On a local desktop without workspace isolation, use **Backspace** or **..** at the top to request access to the parent folder. Confirm the folder in the native dialog to allow reading and changing its contents in this window. Select **Always allow this workspace to access the entire drive** to read and change files anywhere on that drive without further prompts when moving up. This applies across windows and restarts for the same workspace and profile. To revoke access, right-click empty space in Commander and choose **Forget folder access**. The other panel stays in place. **Ctrl+\\** returns the active panel to the workspace. Select **Local drive** in the panel source menu to request access to the drive root. This option is hidden for isolated or remote workspaces. Protected system paths stay blocked. Each keeps its own folder and filter. In a narrow window, switch with **Left** and **Right**. The arrow at the bottom shows the destination even when a preview or terminal covers the other panel.

- **Tab** switches sides. **Space** or **Insert** marks an item and advances the cursor. Use **Shift+click** for a range or **Select** to mark items by tapping them. **Clear** removes the marks. If a filter hides a marked item, reveal it or clear the selection first.
- **F3** previews the cursor file and **F4** edits it. **Ctrl/Cmd+Shift+D** compares two marked files or the cursor file with its namesake on the other side. **Ctrl/Cmd+O** hides or restores a running terminal.
- **F5** copies and **F6** moves the marked items, or the cursor item when nothing is marked. You can also drag onto the other list or a folder inside it. Hold **Shift** while dropping to move. Confirm the destination before starting. For matching names, choose **Keep both** or **Skip** when copying. Moves skip detected matches.
- Expand the progress row to see actual destination names and errors. **Stop after this item** leaves the rest untouched. The batch runs in the current window while you switch tabs. Keep the window open and connected until it finishes.
- **F2** renames the cursor item. **F7** or **Ctrl/Cmd+Shift+K** creates a folder. **F8** or **Delete** asks before permanently removing a single marked item or, with no marks, the cursor item. Deleting a folder includes its contents. Save or discard affected drafts in Files first.

### SFTP in Commander

In a local desktop workspace without isolation, open the source menu above either panel with the mouse or **Alt+F1** (left) or **Alt+F2** (right). Choose a saved **Built-in SSH** host, an open SSH session or **New SSH connection…**. Enter the server and username, select authentication and set a custom port under **Advanced connection options** if needed. Enable **Save to host book** to reuse the connection in other workspaces. Commander reuses a matching SSH session or adds an SFTP tab in the background.

Use **F5** or drag files and folders between local and SFTP panels. Confirm the destination and choose how to handle conflicts. For transfers between two servers, copy through a local folder. **F6** moves are local only. Remote **F3** previews UTF-8 text up to 1 MiB and supported raster images up to 8 MiB. **F4** edits remote UTF-8 text up to 1 MiB, and **Shift+F4** creates a file. Replacing an existing file requires the OpenSSH atomic rename extension. **F2**, **F7** and **F8** rename, create folders and delete on the server.

### Commander keyboard controls

On macOS, **⌘Y**, **⇧⌘E** and **⇧⌘N** work without the function row for View, Edit and New folder. On Windows and Linux use **Ctrl+Shift+Y**, **Ctrl+Shift+E** and **Ctrl+Shift+K**.

| Keys                                                   | Action                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| **Enter**, **Backspace**, **Alt+←/→**                  | Open, go up, or move through folder history                           |
| **Ctrl+L**                                             | Edit the path                                                         |
| **Ctrl+←/→**, **Ctrl+U**                               | Open a folder in the opposite panel or swap panels                    |
| **Shift+↑/↓**, **Shift+Home/End**, **Shift+PgUp/PgDn** | Extend selection                                                      |
| **Ctrl/Cmd+A**, **Ctrl/Cmd+Shift+A**                   | Select visible entries or clear the selection                         |
| **+**, **−**, **\***                                   | Select or deselect by mask (e.g. `*.jpg`) or invert visible marks     |
| **Shift+F4**, **Shift+F6**                             | Create a file for editing or rename the cursor entry                  |
| **Ctrl+F3/F4/F5/F6**                                   | Sort by name, extension, modification time or size. Repeat to reverse |
| **Ctrl/Cmd+R**                                         | Refresh both panels                                                   |

Type a name prefix to jump to a file. **Escape** clears the prefix. The numeric keypad also works for selection masks and inversion.

### Pictures

Press **F3** on an image and use the arrow keys to browse. Quick View reuses recent previews until the listing changes. Large photos can use native thumbnails on macOS and Windows. A remote host without native thumbnails can inline images up to 2 MiB.

Press **F4** on a browser-readable image up to 64 MiB to annotate the original resolution. Choose rectangle (**R**), ellipse (**E**), arrow (**A**), line (**L**), pen (**P**), highlighter (**H**) or text (**T**). **Ctrl/Cmd+Z** undoes a change, **Ctrl/Cmd+Shift+Z** redoes it. **Save PNG file** (**Ctrl/Cmd+S**) writes a new PNG beside the original. **Copy to clipboard** (**Ctrl/Cmd+C**) puts the annotated PNG on the clipboard.

## Keyboard Shortcuts

| Shortcut                      | Action                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `Ctrl+1` … `Ctrl+9`           | Switch to the Nth workspace in the current profile                                                      |
| `Ctrl+PgUp` / `Ctrl+PgDown`   | Cycle through tabs in the active workspace                                                              |
| `Ctrl+Shift+PgUp` / `PgDown`  | Cycle through workspaces in the current profile                                                         |
| `Ctrl+N`                      | Create a new workspace                                                                                  |
| `Ctrl+W`                      | Cascading close: active tab → workspace (navigate to next) → window                                     |
| `Ctrl+R`                      | Restart the active terminal session                                                                     |
| `Ctrl+F`                      | Open the per-pane search bar (find text in the terminal scrollback)                                     |
| `Ctrl+Shift+N`                | Open a new window (desktop) — picks a profile to pin. In the remote web UI: focus the notification dock |
| `Ctrl+Shift+W`                | Close the current window (multi-window only)                                                            |
| `Ctrl+Shift+G`                | Toggle the workspace grid (split panes across workspaces)                                               |
| `Ctrl+\`                      | Cycle through grid layouts (cols → rows → grid → top-split → left-split)                                |
| `Alt+1` … `Alt+4`             | Focus the Nth cell of the workspace grid                                                                |
| `Alt+Shift+1` … `Alt+Shift+4` | Open the workspace picker for the Nth grid cell                                                         |

On macOS, substitute `Cmd` for `Ctrl`. Shortcuts inside the terminal pane are intercepted before xterm consumes them so they always work regardless of which TUI is focused.

## Plugins

Built-in plugins (under `plugins/`):

- **Azure DevOps** — workspace template for the Azure DevOps PR inbox
- **GitHub** — workspace template for the GitHub PR inbox
- **GitLab** — workspace template for merge requests, issues and project pipelines
- **Gitea** — workspace template for the Gitea pull request and issue inbox
- **Docker Ops** — container management workspace
- **System Monitor** — system dashboard

User plugins: `~/.strideterm/plugins/`

Plugins can add workspace templates to strIDEterm. See the [Plugin Development guide](docs/plugin-development.md).

## Development

For an overview of how the desktop, browser, and mobile companion work together, see [How strIDEterm works](docs/architecture.md). Contributors can start with the [Development Guide](docs/development.md).

## License

[MIT](LICENSE)
