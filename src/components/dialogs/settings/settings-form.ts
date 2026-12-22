import { inject } from "vue";
import type { RegistryConnection } from "../../../../electron/shared/registry.js";
import { normalizePalette, readMobileAppearance } from "../../../app/appearance.js";
import { DEFAULT_TERMINAL_FONT_SIZE, readTerminalFontSize } from "../../../lib/terminal-font-size.js";

interface TelegramConnectionSetting {
  id: string;
  label: string;
  botTokenRef: string;
  chatId: string;
  enabled: boolean;
  notificationsEnabled?: boolean;
  pollSeconds: number;
  profileId?: string;
  forwardKinds: string[];
}

export interface SettingsObj {
  automations?: { paused?: boolean };
  theme?: string;
  palette?: string;
  logLevel?: string;
  externalEditor?: string;
  clipboardImagePasteEnabled?: boolean;
  clipboardImagePasteDir?: string;
  isolateNewWorkspaces?: boolean;
  notifications?: {
    programStatus?: boolean;
    agentTopic?: boolean;
    notifyOnActivity?: boolean;
    promptQuietMs?: number;
    agentQuietMs?: number;
    agentQuietFastMs?: number;
    alertCooldownMs?: number;
    shellIntegration?: boolean;
    agentHook?: boolean;
    debug?: boolean;
    agentsOnly?: boolean;
    subagentCompletion?: boolean;
    autoApprovePermissions?: boolean;
  };
  git?: { ui?: { showAllActions?: boolean } };
  externalPathOpener?: { mode?: string; command?: string };
  ssh?: {
    preferAgent?: boolean;
    agentPath?: string;
    certExpiryWarnHours?: number;
    defaultLaunchVia?: string;
    wslDefaultDistro?: string;
    wslSshExec?: string;
    systemSshPath?: string;
    defaultAgentMode?: string;
    requireEncryptedStorage?: boolean;
    storagePolicyMigrationNotice?: boolean;
  };
  integrations?: {
    registry?: { connections?: RegistryConnection[] };
    jira?: {
      commentAttribution?: { enabled: boolean; text: string; position: "before" | "after" };
      agentAttachments?: { maxFiles: number; maxMegabytes: number };
      connections?: Array<{
        accountPurpose?: string;
        ownIdentity?: { displayName?: string };
        verifiedIdentity?: { displayName?: string };
      }>;
    };
    telegram?: {
      enabled?: boolean;
      defaultPollSeconds?: number;
      connections?: TelegramConnectionSetting[];
    };
  };
}

export function createSettingsForm(settings: SettingsObj, mobileSession: boolean, remote: boolean) {
  return {
    theme: settings.theme || "dark",
    palette: normalizePalette(settings.palette),
    ...(mobileSession ? readMobileAppearance() : {}),
    logLevel: settings.logLevel || "warn",
    externalEditor: settings.externalEditor || "",
    clipboardImagePasteEnabled: settings.clipboardImagePasteEnabled !== false,
    clipboardImagePasteDir: settings.clipboardImagePasteDir || "",
    isolateNewWorkspaces: settings.isolateNewWorkspaces === true,
    notifications: {
      programStatus: settings.notifications?.programStatus ?? true,
      agentTopic: settings.notifications?.agentTopic ?? true,
      notifyOnActivity: settings.notifications?.notifyOnActivity === true,
      promptQuietMs: settings.notifications?.promptQuietMs ?? 2500,
      agentQuietMs: settings.notifications?.agentQuietMs ?? 45000,
      agentQuietFastMs: settings.notifications?.agentQuietFastMs ?? 25000,
      alertCooldownMs: settings.notifications?.alertCooldownMs ?? 15000,
      shellIntegration: settings.notifications?.shellIntegration ?? true,
      agentHook: settings.notifications?.agentHook ?? true,
      debug: settings.notifications?.debug ?? false,
      agentsOnly: settings.notifications?.agentsOnly ?? true,
      subagentCompletion: settings.notifications?.subagentCompletion ?? false,
      autoApprovePermissions: settings.notifications?.autoApprovePermissions ?? false,
    },
    git: {
      ui: {
        showAllActions: settings.git?.ui?.showAllActions ?? false,
      },
    },
    externalPathOpener: {
      mode:
        settings.externalPathOpener?.mode === "command" || settings.externalPathOpener?.mode === "internal"
          ? settings.externalPathOpener.mode
          : "system",
      command: settings.externalPathOpener?.command || "",
    },
    ssh: {
      preferAgent: settings.ssh?.preferAgent ?? true,
      agentPath: settings.ssh?.agentPath ?? "",
      certExpiryWarnHours: settings.ssh?.certExpiryWarnHours ?? 2,
      defaultLaunchVia: settings.ssh?.defaultLaunchVia || "system-ssh",
      wslDefaultDistro: settings.ssh?.wslDefaultDistro || "",
      wslSshExec: settings.ssh?.wslSshExec || "",
      defaultAgentMode: settings.ssh?.defaultAgentMode || "auto",
      systemSshPath: settings.ssh?.systemSshPath || "",
      requireEncryptedStorage: settings.ssh?.requireEncryptedStorage ?? true,
    },
    terminalFontSize: readTerminalFontSize(settings, remote) ?? DEFAULT_TERMINAL_FONT_SIZE,
  };
}

export function useSettingsForm() {
  return inject<ReturnType<typeof createSettingsForm>>("settingsForm")!;
}

export const notificationTimers = [
  {
    key: "promptQuietMs",
    label: "Prompt quiet",
    minimum: 1,
    help: "Wait after a shell prompt appears before reporting that a command finished.",
  },
  {
    key: "agentQuietMs",
    label: "Agent idle",
    minimum: 1,
    help: "Wait for silence when the agent has no active notification hook.",
  },
  {
    key: "agentQuietFastMs",
    label: "Agent idle fast",
    minimum: 1,
    help: "Use this wait after a burst of agent output. A shorter wait gives you an earlier alert.",
  },
  {
    key: "alertCooldownMs",
    label: "Alert cooldown",
    minimum: 0,
    help: "Space out alerts from the same session. Enter 0 to remove the delay.",
  },
] as const;
