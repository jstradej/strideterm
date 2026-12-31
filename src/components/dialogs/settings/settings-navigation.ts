import { REVIEW_PROVIDERS } from "../../../../electron/shared/review-providers.js";
import type { Transport } from "../../../transport.js";

interface Page {
  id: string;
  label: string;
  title: string;
}

interface Section extends Page {
  children?: Page[];
}

interface Group {
  label: string;
  tabs: Section[];
}

// A branch and its first page share an ID so existing shortcuts still work.
const terminal = {
  id: "terminal",
  label: "Terminal",
  title: "Font size, file links and pasted images.",
  children: [
    { id: "terminal", label: "Font size", title: "Adjust text size in terminal windows." },
    { id: "terminal-links", label: "File links", title: "Choose how to open files and folders from terminal output." },
    {
      id: "terminal-paste",
      label: "Image paste",
      title: "Choose what happens when you paste a screenshot into a terminal.",
    },
  ],
};
const remoteTerminal = { id: "terminal", label: "Terminal", title: "Adjust text size in remote terminals." };
const isolation = { id: "isolation", label: "Isolation", title: "Choose the default for agents in new workspaces." };
const isolationWithRegistries = {
  ...isolation,
  title: "Workspace isolation and private package registries.",
  children: [
    { ...isolation, label: "Settings" },
    {
      id: "registry",
      label: "Registries",
      title: "Give isolated builds access to private Maven, npm, pip and Gradle registries.",
    },
  ],
};
const automations = { id: "automations", label: "Automations", title: "Control new runs across all profiles." };
const about = { id: "about", label: "About", title: "Version, updates and project resources." };
const jira = {
  id: "jira",
  label: "Jira",
  title: "Connections, comments and attachments.",
  children: [
    { id: "jira", label: "Connections", title: "Manage Jira Cloud, Data Center, and API gateway connections." },
    { id: "jira-comments", label: "Comments", title: "Choose how technical accounts credit the author of a comment." },
    {
      id: "jira-attachments",
      label: "Attachments",
      title: "Limit the space used by attachments downloaded by agents.",
    },
  ],
};
const ssh = {
  id: "ssh",
  label: "SSH",
  title: "Connection defaults, saved hosts and keys.",
  children: [
    { id: "ssh", label: "Settings", title: "Choose the default connection method for SSH hosts." },
    { id: "ssh-hosts", label: "Hosts", title: "Add, edit and test saved SSH connections." },
    { id: "ssh-keys", label: "Keys", title: "Import or generate private keys and manage certificates." },
  ],
};

export function settingsGroups(api: Transport | undefined, mobileSession: boolean): Group[] {
  const hostPreferences = [
    { id: "git", label: "Git", title: "Choose which actions appear in the Git pane." },
    { id: "templates", label: "Tab templates", title: "Reusable tab presets shown in the “New tab” menu." },
    { id: "notifications", label: "Notifications", title: "Choose which events send alerts and when." },
  ];
  const automationPages = api?.setAutomationsPaused ? [automations] : [];
  if (mobileSession)
    return [
      {
        label: "This device",
        tabs: [
          {
            id: "general",
            label: "Appearance",
            title: "Choose the theme, color palette and sidebar sections on this device.",
          },
        ],
      },
      {
        label: "Host",
        tabs: [
          remoteTerminal,
          ...hostPreferences,
          { id: "agents", label: "Agent hooks", title: "Check installed hooks on the host." },
          ...automationPages,
          about,
        ],
      },
    ];

  const agents: Section[] = [];
  if (!api?.isRemote) agents.push(api?.saveRegistryConnection ? isolationWithRegistries : isolation);
  agents.push(
    {
      id: "agents",
      label: "Agent hooks",
      title: "Connect your agents to notifications and manage Claude Code approvals.",
    },
    ...automationPages,
  );

  const access: Section[] = [ssh];
  if (api?.createMobilePairingInvitation || api?.getPeerHostState || api?.listRemoteSessions)
    access.push({
      id: "remote-access",
      label: "Remote access",
      title: "Manage browser sharing, phone pairing and access from other desktops.",
    });
  if (api?.listCredentials)
    access.push({
      id: "credentials",
      label: "Credentials",
      title: "Review and remove tokens, passwords and keys stored across profiles.",
    });

  return [
    {
      label: "Preferences",
      tabs: [
        { id: "general", label: "Appearance", title: "Choose the app theme, color palette and sidebar sections." },
        api?.isRemote ? remoteTerminal : terminal,
        ...hostPreferences,
      ],
    },
    { label: "Agents", tabs: agents },
    {
      label: "Integrations",
      tabs: [
        jira,
        ...[
          REVIEW_PROVIDERS.github,
          REVIEW_PROVIDERS.gitlab,
          REVIEW_PROVIDERS.gitea,
          REVIEW_PROVIDERS["azure-devops"],
        ].map(({ id, label }) => ({
          id,
          label,
          title: `Manage ${label} connections for the current profile.`,
        })),
        { id: "telegram", label: "Telegram", title: "Receive alerts and respond to tasks through a Telegram bot." },
      ],
    },
    { label: "Access & security", tabs: access },
    {
      label: "Application",
      tabs: [
        {
          id: "diagnostics",
          label: "Diagnostics",
          title: "Troubleshoot with application logs and notification metrics.",
        },
        about,
      ],
    },
  ];
}
