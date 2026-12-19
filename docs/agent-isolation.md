# Working in isolation

**Work in isolation** runs the AI agents of a workspace in an isolated environment. The agent works on your project as usual, while the rest of your computer stays out of its reach.

## What it is for

Use it when you let an agent work on its own, for example with permission prompts turned off, or when you work on code you do not fully trust. An isolated agent:

- sees only the workspace folder, not your home folder or other drives,
- can write only to the workspace and its own working folders,
- cannot change Git hooks, editor settings or your agent configuration,
- reaches the network only through strIDEterm, which asks you before it lets the agent go anywhere new,
- never gets tokens or passwords for other services; strIDEterm signs in to private package registries for it (unless you let it read the Keychain, see [Passwords and sign-ins of your own tools](#passwords-and-sign-ins-of-your-own-tools)).

## Turn it on

1. Open the workspace settings and tick **Work in isolation**.
2. strIDEterm checks what your computer needs and shows the result. If something is missing, **Install missing parts** installs it; where it needs your password, it shows the commands to run yourself.
3. Save. New agent tabs start isolated and show an **isolated** label. A tab that was already running shows **restart to isolate** until you restart it.

To enable isolation by default for new workspaces, open **Settings → Isolation → Settings** under **Agents** and select **Run agents of new workspaces in isolation**. Existing workspaces keep their settings.

A workspace in isolation needs a project folder that excludes your home directory and the strIDEterm data directory.

### Tasks

A task created in an isolated workspace is isolated too. In a workspace that is not, tick **Run in isolation** when you create the task.

[Automations](automations.md) inherit isolation from their parent and can add isolation. Their unattended agents can encounter the same one-time directory trust and network permission prompts as other isolated agents.

### Shell tabs

A shell tab in an isolated workspace can run isolated as well: tick **Run this shell isolated** in the tab's settings. Use it for builds and scripts; start agents in their own agent tabs.

## When the agent wants to reach the network

When an isolated agent tries to connect somewhere new, strIDEterm shows a notification and adds an entry to the **Notification Center**. In **Alerts → Needs you**, check the tab, destination and response deadline. These requests expire automatically and cannot be snoozed. Choose one of the following options.

- **Always allow** – allowed for this workspace now and in the future,
- **Allow now** – allowed until the tab restarts,
- **Deny now** – refused until the tab restarts,
- **Always deny** – refused for this workspace now and in the future, without asking again.

A tab remembers every answer until it restarts, so it asks about a destination at most once. If you do not answer in time, the connection is refused. The entry stays in the Notification Center, so you can still allow or deny the destination for the workspace later.

The workspace settings list the destinations under **Network destinations**: the ones you allowed or denied for the workspace, and the ones tabs asked about since strIDEterm started, with how many times they asked. Each row's **Allow**, **Deny** and **Ask** buttons change the rule at once, without Save; the current rule is highlighted. A tab that already has an answer keeps it until it restarts, and a destination you stop allowing is refused only after agent tabs restart.

## Private package registries

On the desktop, open **Settings → Isolation → Registries**. Enter the details for your Maven, npm, pip or Gradle registry and select **Add registry**. Use **Test registry** on the saved entry to check the connection. For registries that require a token, use a read-only token. It stays on the host while the isolated build downloads packages.

## Passwords and sign-ins of your own tools

An isolated agent cannot reach your password store. When a tool it runs needs one, for example a CLI that keeps its passwords in the Keychain, use **Host commands** in the workspace settings. Keychain reading is only a fallback for a tool that cannot run that way.

**Host commands** (recommended) run a command outside isolation, on your computer, with your full rights and your environment. List the command under **Host commands** with the name the agent types, the program, optional fixed arguments placed before the agent's, and optional blocked arguments. The agent calls it by name as usual; strIDEterm runs the program for it and passes back only what it prints, so the passwords never enter the isolation.

- Anything the command can do, the agent can make it do. Never list a shell or a launcher; an interpreter such as `node` or `python` only with a fixed script as its first argument.
- Blocked arguments (such as `secret`) refuse a run whose arguments contain them. They are a convenience, not a security boundary: block what would print a password, but do not rely on it to contain a command.
- The command runs in the folder the agent is in, which must be inside the workspace. It gets no input from a terminal, only what is piped to it. It is stopped when the tab closes, after 15 minutes, or after 64 MiB of output.
- Tasks and automations of the workspace get the same commands, so an unattended agent can run them too.
- Works on Windows, macOS and Linux. On Windows point at the program itself (for example `node.exe` and the script), not at a `.cmd` or `.bat` file.

**Let isolated agents read the Keychain** (fallback, macOS only) lets the isolated agents read your Keychain, read-only. Use it only for a tool that cannot run as a host command. Tools that use it then work unchanged, but the agent can read every Keychain item macOS gives out without asking, including items saved by Node.js tools and your own Claude sign-in; macOS asks you about the rest. Saving a new password from inside isolation does not work. It is not offered on Linux, where the password store is reached over D-Bus, which would let agents leave the isolation, or on Windows, where WSL cannot reach the Windows Credential Manager.

Both are set only in the desktop app. A browser, phone or paired desktop cannot change host commands, and can turn Keychain reading off but not on. Agent tabs pick a change up when they restart.

## Windows, macOS and Linux

|                  | Windows                                                        | macOS                                                                 | Linux                                      |
| ---------------- | -------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------ |
| Where agents run | Inside WSL2                                                    | On your Mac                                                           | On your computer                           |
| What it needs    | WSL2 with a Linux distribution, Node.js 22.12+ in it           | Node.js 22.12+                                                        | Node.js 22.12+, bubblewrap, socat, ripgrep |
| Agent CLIs       | Installed inside WSL (the settings show which ones were found) | Your installed agents                                                 | Your installed agents                      |
| Agent sign-in    | Your Windows sign-in is used, no second login                  | Your existing sign-in; Claude signs in once per workspace (see below) | Your existing sign-in                      |
| Project tools    | Linux build tools inside WSL                                   | Your usual tools                                                      | Your usual tools                           |

**macOS: signing in the isolated Claude**

On a Mac, Claude normally keeps its sign-in in the Keychain, and the sign-in file in `~/.claude` can be an old leftover. The isolated Claude of each workspace therefore has a sign-in of its own. strIDEterm never copies your sign-in into it and never copies its sign-in back. A workspace that lets isolated agents read the Keychain is the exception: there the isolated Claude can read your own sign-in from the Keychain.

When an isolated Claude tab stops at start because it is not signed in, or with _"Your organization requires remote managed settings to load"_, right-click the tab and choose **Sign in to Claude**. The tab runs `claude auth login` inside its isolation. Sign in in the browser, then choose **Restart**. Each workspace signs in separately, and again when your organization's sign-in time limit ends it. An automation in such a workspace fails until someone signs it in this way.

**Windows tips**

- If WSL is missing or the distribution runs as WSL1, the settings show how to install or convert it.
- A workspace on a Windows drive (`C:`) is slower in WSL. **Choose a folder inside WSL…** in the workspace settings switches the workspace to a folder in your Linux home; your files are not moved.
- To update an agent, update it inside WSL from a normal terminal, then press **Check again** in the workspace settings.
