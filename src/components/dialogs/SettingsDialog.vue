<template>
  <div
    class="settings-dialog"
    :style="keyboardViewportTop ? { '--settings-viewport-top': keyboardViewportTop + 'px' } : undefined"
    role="region"
    aria-label="Settings"
    :inert="nestedDialogOpen"
    :aria-hidden="nestedDialogOpen"
  >
    <aside
      class="settings-sidebar"
      aria-label="Settings navigation"
      :inert="cancelChoiceOpen"
      :aria-hidden="cancelChoiceOpen"
    >
      <button ref="backButton" type="button" class="settings-sidebar__back" @click="requestCancel">
        ← Back to workspace
      </button>
      <CustomSelect
        class="settings-mobile-picker"
        aria-label="Settings section"
        :model-value="activePage"
        :options="sectionOptions"
        @update:model-value="switchTab(String($event))"
      />
      <h2 class="settings-sidebar__title">Settings</h2>
      <nav ref="sidebarNav" class="settings-sidebar__nav" aria-label="Settings sections">
        <section v-for="group in tabGroups" :key="group.label" class="settings-nav-group">
          <h3>{{ group.label }}</h3>
          <template v-for="tab in group.tabs" :key="tab.id">
            <button
              type="button"
              class="settings-tab-btn"
              :class="{
                'settings-tab-btn--active': activeTab === tab.id && !expanded(tab.id),
                'settings-tab-btn--open': expanded(tab.id),
              }"
              :aria-current="activeTab === tab.id && !expanded(tab.id) ? 'page' : undefined"
              :aria-expanded="subpages[tab.id] ? expanded(tab.id) : undefined"
              :title="tab.title"
              @click="selectSection(tab.id)"
            >
              <SettingsSectionIcon :section="tab.id" />
              <span>{{ tab.label }}</span>
              <svg v-if="subpages[tab.id]" class="settings-nav-chevron" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m6 3.5 4.5 4.5L6 12.5" />
              </svg>
            </button>
            <div v-if="expanded(tab.id)" class="settings-subnav" role="group" :aria-label="tab.label">
              <button
                v-for="page in subpages[tab.id]"
                :key="page.id"
                type="button"
                class="settings-tab-btn settings-subnav__item"
                :class="{ 'settings-tab-btn--active': activePage === page.id }"
                :aria-current="activePage === page.id ? 'page' : undefined"
                :data-page="page.id"
                :title="page.title"
                @click="switchTab(page.id)"
              >
                {{ page.label }}
              </button>
            </div>
          </template>
        </section>
      </nav>
    </aside>
    <main class="settings-main" :inert="cancelChoiceOpen" :aria-hidden="cancelChoiceOpen">
      <div ref="mainScrollArea" class="settings-main__inner">
        <header class="settings-page-header">
          <div class="settings-page-heading">
            <h1>{{ activeSection.label }}</h1>
            <span v-if="saveLabel" class="settings-save-status" role="status" aria-live="polite">{{ saveLabel }}</span>
          </div>
          <p class="settings-page-description">{{ activeSection.title }}</p>
        </header>
        <div ref="pageBody" :key="activeTab" class="settings-page-body">
          <div
            v-if="
              activeTab === 'general' ||
              activeTab === 'terminal' ||
              activeTab === 'agents' ||
              activeTab === 'notifications' ||
              activeTab === 'diagnostics'
            "
            class="settings-tab-content"
          >
            <SettingsGeneralTab
              v-if="activeTab !== 'agents' || !mobileSession"
              :page="activeTab"
              :api="api"
              :themes="THEMES"
              :log-levels="LOG_LEVELS"
              :hook-settings="hookSettings"
            />
            <section v-if="activeTab === 'agents'" class="automation-settings">
              <div v-if="!mobileSession" class="automation-settings__heading">
                <h2 class="settings-section-heading">Automations</h2>
                <HelpTooltip
                  label="Global automation pause help"
                  text="Pause blocks new scheduled, event and manual starts across all profiles. Active runs continue. Pending events remain queued, and schedules follow Missed runs after resume."
                />
              </div>
              <p>
                Pause new scheduled, event-driven and manual starts across all profiles. Runs already in progress
                continue.
              </p>
              <button
                type="button"
                class="button button--ghost"
                :disabled="automationPauseBusy"
                :aria-pressed="automationPaused"
                :title="
                  automationPaused
                    ? 'Resume starts in all profiles and process queued work.'
                    : 'Pause new starts in all profiles; active runs continue.'
                "
                @click="toggleAutomationPause"
              >
                {{ automationPaused ? "Resume automations" : "Pause automations" }}
              </button>
            </section>
          </div>
          <div v-else-if="activeTab === 'git'" class="settings-tab-content"><SettingsGitTab /></div>
          <div v-else-if="activeTab === 'templates'" class="form settings-tab-content"><SettingsTemplatesTab /></div>
          <section
            v-else-if="activePage === 'jira'"
            class="settings-tab-content settings-tab-content--jira"
            data-testid="jira-settings-connections"
          >
            <JiraInboxPane ref="sectionEditor" connections-only :edit-connection-id="credentialTarget?.ownerId" />
          </section>
          <div v-else-if="activePage === 'jira-comments'" class="settings-tab-content">
            <SettingsJiraCommentAttribution
              :value="liveSettings.integrations?.jira?.commentAttribution"
              :connections="liveSettings.integrations?.jira?.connections"
            />
          </div>
          <div v-else-if="activePage === 'jira-attachments'" class="settings-tab-content">
            <SettingsJiraAgentAttachments :value="liveSettings.integrations?.jira?.agentAttachments" />
          </div>
          <div v-else-if="activeTab === 'registry'" class="settings-tab-content">
            <SettingsRegistryTab
              ref="sectionEditor"
              :edit-connection-id="credentialTarget?.ownerId"
              :connections="liveSettings.integrations?.registry?.connections"
            />
          </div>
          <div v-else-if="activeTab === 'credentials'" class="settings-tab-content">
            <SettingsCredentialsTab @change="changeCredential" />
          </div>
          <div v-else-if="activeTab === 'ssh'" class="settings-tab-content">
            <SettingsSshTab
              ref="sectionEditor"
              :page="activePage === 'ssh-hosts' ? 'hosts' : activePage === 'ssh-keys' ? 'keys' : 'default'"
              :storage-policy-migration-notice="liveSettings.ssh?.storagePolicyMigrationNotice"
            />
          </div>
          <div v-else-if="activeTab === 'telegram'" class="settings-tab-content">
            <SettingsTelegramTab
              ref="sectionEditor"
              :edit-connection-id="credentialTarget?.ownerId"
              :telegram-settings="liveSettings.integrations?.telegram"
              :profiles="profiles"
            />
          </div>
          <div v-else-if="activeTab === 'remote-access'" class="settings-tab-content">
            <SettingsRemoteTab />
          </div>
          <div v-else-if="activeTab === 'about'" class="settings-tab-content">
            <SettingsAboutTab
              :api="api"
              :app-version="appVersion"
              :repository-url="repositoryUrl"
              :checking-update="checkingUpdate"
              :can-check-updates="canCheckForUpdates"
              :update-info="updateInfo"
              :app-update="appUpdate"
              :has-newer-version="Boolean(versionCheck?.versionsBehind)"
              @check-updates="handleCheckForUpdates"
              @download-update="downloadAppUpdate"
              @restart-for-update="restartForAppUpdate"
            />
          </div>
        </div>
        <footer v-if="saveGroup.error.value" class="settings-save-error" role="alert">
          <span>{{ saveGroup.error.value }}</span>
          <button
            v-if="saveGroup.status.value === 'error'"
            type="button"
            class="button button--ghost"
            @click="saveGroup.flush()"
          >
            Retry
          </button>
        </footer>
      </div>
    </main>
    <div v-if="cancelChoiceOpen" class="settings-discard-backdrop" role="presentation">
      <section
        class="settings-discard-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="settings-discard-title"
      >
        <h3 id="settings-discard-title">Some changes haven’t been saved</h3>
        <p>{{ saveGroup.error.value }}</p>
        <div class="settings-discard-actions">
          <button ref="stayButton" type="button" class="button" @click="cancelChoiceOpen = false">Keep editing</button>
          <button type="button" class="button button--ghost" @click="leaveWithoutSaving">Leave without saving</button>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../common/CustomSelect.vue";
import HelpTooltip from "../common/HelpTooltip.vue";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, watch } from "vue";
import { applyAppearance, normalizePalette, readMobileAppearance, saveMobileAppearance } from "../../app/appearance.js";
import { apiKey, appUpdateStatusKey } from "../../types/keys.js";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  readTerminalFontSize,
  writeTerminalFontSize,
} from "../../lib/terminal-font-size.js";
import {
  changedSettingsFields,
  provideSettingsAutosave,
  useSettingsAutosave,
} from "../../composables/useSettingsAutosave.js";
import { isPeerWindow } from "../../window-backend.js";
import type { Transport } from "../../transport.js";
import SettingsAboutTab from "./settings/SettingsAboutTab.vue";
import SettingsSectionIcon from "./settings/SettingsSectionIcon.vue";
import SettingsGeneralTab from "./settings/SettingsGeneralTab.vue";
import SettingsGitTab from "./settings/SettingsGitTab.vue";
import SettingsRegistryTab from "./settings/SettingsRegistryTab.vue";
import SettingsCredentialsTab from "./settings/SettingsCredentialsTab.vue";
import { useAppStore } from "../../stores/app.js";
import { useSshStore } from "../../stores/ssh.js";
import type { CredentialRow } from "../../../electron/shared/credential-overview.js";
import type { RegistryConnection } from "../../../electron/shared/registry.js";
import SettingsSshTab from "./settings/SettingsSshTab.vue";
import SettingsTelegramTab from "./settings/SettingsTelegramTab.vue";
import SettingsRemoteTab from "./settings/SettingsRemoteTab.vue";
import { useNotificationStore } from "../../stores/notifications.js";
import type { AppDistribution } from "../../../electron/shared/app-distribution.js";
import SettingsTemplatesTab from "./settings/SettingsTemplatesTab.vue";
import JiraInboxPane from "../workspace/JiraInboxPane.vue";
import SettingsJiraCommentAttribution from "./settings/SettingsJiraCommentAttribution.vue";
import SettingsJiraAgentAttachments from "./settings/SettingsJiraAgentAttachments.vue";
import { useAgentHookSettings } from "./settings/useAgentHookSettings.js";
import { assertNever, providerFromCredentialSystem } from "../../../electron/shared/review-providers.js";

const PREFERENCES = [
  { id: "general", label: "Appearance", title: "Choose the app theme and color palette." },
  { id: "terminal", label: "Terminal", title: "Font size, file links and pasted images." },
  { id: "git", label: "Git", title: "Choose which actions appear in the Git pane." },
  { id: "templates", label: "Tab templates", title: "Reusable tab presets shown in the “New tab” menu." },
];
const AGENT_ALERTS = [
  {
    id: "agents",
    label: "Agents & automations",
    title: "Set workspace isolation, agent hooks, and automation starts.",
  },
  { id: "notifications", label: "Notifications", title: "Choose which events send alerts and when." },
];
// The first child keeps the section ID so existing shortcuts land on its default page.
const subpages: Partial<Record<string, { id: string; label: string; title: string }[]>> = {
  jira: [
    { id: "jira", label: "Connections", title: "Manage Jira Cloud, Data Center, and API gateway connections." },
    { id: "jira-comments", label: "Comments", title: "Choose how technical accounts credit the author of a comment." },
    {
      id: "jira-attachments",
      label: "Attachments",
      title: "Limit the space used by attachments downloaded by agents.",
    },
  ],
  ssh: [
    { id: "ssh", label: "Settings", title: "Choose the default connection method for SSH hosts." },
    { id: "ssh-hosts", label: "Hosts", title: "Add, edit and test saved SSH connections." },
    { id: "ssh-keys", label: "Keys", title: "Import or generate private keys and manage certificates." },
  ],
};
const CONNECTIONS = [
  { id: "jira", label: "Jira", title: "Connections, comments and attachments." },
  { id: "ssh", label: "SSH", title: "Connection defaults, saved hosts and keys." },
  {
    id: "telegram",
    label: "Telegram",
    title: "Receive alerts and respond to tasks through a Telegram bot.",
  },
];
// Registry connections hold a sign-in the host presents for sandboxed agents: desktop only, like Mobile.
const REGISTRY_TAB = {
  id: "registry",
  label: "Registries",
  title: "Private Maven, npm, pip and Gradle registries that isolated agents may read through strIDEterm.",
};
// The credentials overview lists secrets held for other systems across all profiles: desktop only, like the registries.
const CREDENTIALS_TAB = {
  id: "credentials",
  label: "Credentials",
  title: "Tokens, passwords and keys strIDEterm stores for other systems. Review and remove them.",
};
const ABOUT_TAB = { id: "about", label: "About", title: "Version, repository link, and update check." };
const DIAGNOSTICS_TAB = {
  id: "diagnostics",
  label: "Diagnostics",
  title: "Troubleshoot with application logs and notification metrics.",
};
const REMOTE_TAB = {
  id: "remote-access",
  label: "Remote access",
  title: "Manage browser sharing, phone pairing and access from other desktops.",
};

const THEMES = ["dark", "light", "system"];
const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"];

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

interface ProfileSetting {
  id: string;
  name: string;
  color?: string;
}

interface SettingsObj {
  automations?: { paused?: boolean };
  theme?: string;
  palette?: string;
  logLevel?: string;
  externalEditor?: string;
  clipboardImagePasteEnabled?: boolean;
  clipboardImagePasteDir?: string;
  isolateNewWorkspaces?: boolean;
  notifications?: {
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

interface TabTemplate {
  id?: string;
  title?: string;
  command?: string;
  icon?: string;
}

interface Props {
  settings?: SettingsObj;
  tabTemplates?: TabTemplate[];
  profiles?: ProfileSetting[];
  appVersion?: string;
  repositoryUrl?: string;
  distribution?: AppDistribution | "";
  microsoftStoreUrl?: string;
  versionCheck?: { versionsBehind: number; latestVersion: string; latestUrl: string } | null;
  /** Tab to open on mount. Defaults to `"general"`. */
  initialTab?: string;
}

const props = withDefaults(defineProps<Props>(), {
  settings: () => ({}),
  tabTemplates: () => [],
  profiles: () => [],
  appVersion: "",
  repositoryUrl: "",
  distribution: "",
  microsoftStoreUrl: "",
  initialTab: "general",
  versionCheck: null,
});

const emit = defineEmits<{
  cancel: [];
}>();

const api = inject<Transport>(apiKey);
const appUpdate = inject(appUpdateStatusKey, undefined);
const app = useAppStore();
const mobileSession = app.isMobileSession();
const liveSettings = computed<SettingsObj>(() => app.payload?.appState?.settings ?? props.settings);
const hookSettings = reactive(useAgentHookSettings(api, !mobileSession));
const automationPaused = ref(liveSettings.value.automations?.paused === true);
watch(
  () => liveSettings.value.automations?.paused,
  (value) => {
    if (typeof value === "boolean") automationPaused.value = value;
  },
);
const automationPauseBusy = ref(false);
async function toggleAutomationPause() {
  if (!api?.setAutomationsPaused || automationPauseBusy.value) return;
  automationPauseBusy.value = true;
  try {
    const paused = !automationPaused.value;
    const result = await api.setAutomationsPaused({ paused });
    automationPaused.value = paused;
    if (result && typeof result === "object" && "appState" in result)
      useAppStore().handleBroadcastPayload(result as never);
  } catch (error) {
    useNotificationStore().showError("Could not change automation pause", error);
  } finally {
    automationPauseBusy.value = false;
  }
}

const REMOTE_TERMINAL_TAB = { id: "terminal", label: "Terminal", title: "Adjust text size in remote terminals." };
const tabGroups = computed(() =>
  mobileSession
    ? [
        {
          label: "This device",
          tabs: [{ id: "general", label: "Appearance", title: "Choose the theme and color palette on this device." }],
        },
        {
          label: "Host",
          tabs: [
            REMOTE_TERMINAL_TAB,
            ...(api?.setAutomationsPaused
              ? [{ id: "agents", label: "Automations", title: "Control automation starts on the connected desktop." }]
              : []),
            ABOUT_TAB,
          ],
        },
      ]
    : [
        {
          label: "Preferences",
          tabs: api?.isRemote
            ? PREFERENCES.map((tab) => (tab.id === "terminal" ? REMOTE_TERMINAL_TAB : tab))
            : PREFERENCES,
        },
        { label: "Agents & alerts", tabs: AGENT_ALERTS },
        {
          label: "Connections",
          tabs: [
            ...CONNECTIONS,
            ...(api?.saveRegistryConnection ? [REGISTRY_TAB] : []),
            ...(api?.createMobilePairingInvitation || api?.getPeerHostState || api?.listRemoteSessions
              ? [REMOTE_TAB]
              : []),
            ...(api?.listCredentials ? [CREDENTIALS_TAB] : []),
          ],
        },
        { label: "Application", tabs: [DIAGNOSTICS_TAB, ABOUT_TAB] },
      ],
);
const tabs = computed(() => tabGroups.value.flatMap((group) => group.tabs));
const pages = computed(() =>
  tabs.value.flatMap((tab) =>
    (subpages[tab.id] ?? [tab]).map((page) => ({
      ...page,
      section: tab.id,
      label: subpages[tab.id] ? `${tab.label} ${page.label.toLowerCase()}` : tab.label,
    })),
  ),
);
const sectionOptions = computed(() => pages.value.map(({ id, label }) => ({ value: id, label })));
const activePage = ref(pages.value.some((page) => page.id === props.initialTab) ? props.initialTab : "general");
const activeSection = computed(() => pages.value.find((page) => page.id === activePage.value)!);
const activeTab = computed(() => activeSection.value.section);
const collapsed = ref(false);
const sidebarNav = ref<HTMLElement | null>(null);
const pageBody = ref<HTMLElement | null>(null);
function expanded(id: string) {
  return Boolean(subpages[id] && activeTab.value === id && !collapsed.value);
}
function selectSection(id: string) {
  if (subpages[id] && activeTab.value === id) {
    navigationId++;
    collapsed.value = !collapsed.value;
    return;
  }
  void switchTab(id);
}
watch(
  [sidebarNav, activePage, collapsed],
  () => {
    const nav = sidebarNav.value;
    const target = nav?.querySelector(".settings-subnav") ?? nav?.querySelector('[aria-current="page"]');
    target?.scrollIntoView?.({ block: "nearest" });
  },
  { flush: "post" },
);
const sshStore = useSshStore();
const nestedDialogOpen = computed(() =>
  Boolean((app.overlay && app.overlay !== "SettingsDialog") || sshStore.authPrompt || sshStore.hostKeyWarning),
);
const notifications = computed(() => useNotificationStore());
const sectionEditor = ref<{ requestClose?: () => Promise<boolean>; backFromEditor?: () => boolean } | null>(null);
function formFromSettings(settings: SettingsObj) {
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
    terminalFontSize: readTerminalFontSize(settings, api?.isRemote) ?? DEFAULT_TERMINAL_FONT_SIZE,
  };
}
const form = reactive(formFromSettings(props.settings));

// -- Version check --
const checkingUpdate = ref(false);
const manualCheckResult = ref<unknown>(null);
const storeCheckAnswered = ref(false);
// A Store install answers without the desktop; anything else needs the desktop's checker, which a
// remote client's transport does not have — a button there would do nothing.
const canCheckForUpdates = computed(() => props.distribution === "microsoft-store" || Boolean(api?.checkForUpdates));

const updateInfo = computed(() => {
  if (props.distribution === "microsoft-store") {
    return {
      kind: "update-banner--store",
      message: storeCheckAnswered.value
        ? "Updates for this copy come only through the Microsoft Store, which strIDEterm cannot query. Open its Store page to see whether one is waiting."
        : "Updates are delivered through the Microsoft Store, automatically unless app updates are turned off in the Store's settings.",
      url: props.microsoftStoreUrl,
      linkLabel: "Open in Microsoft Store",
    };
  }
  const check = (manualCheckResult.value || props.versionCheck) as
    { versionsBehind: number; latestVersion: string; latestUrl: string } | null | undefined;
  if (!check) return null;
  if (check.versionsBehind === 0) {
    return { kind: "update-banner--current", message: "You are on the latest version.", url: "" };
  }
  const label = check.versionsBehind === 1 ? "1 version" : `${check.versionsBehind} versions`;
  return {
    kind: "update-banner--behind",
    message: `You are ${label} behind. Latest: v${check.latestVersion}`,
    url: check.latestUrl,
  };
});

async function handleCheckForUpdates() {
  if (props.distribution === "microsoft-store") {
    storeCheckAnswered.value = true;
    return;
  }
  if (!api?.checkForUpdates) return;
  checkingUpdate.value = true;
  try {
    manualCheckResult.value = await api.checkForUpdates();
    // The checker answers null when GitHub could not be read and nothing was cached before.
    if (!manualCheckResult.value) {
      notifications.value.showError(
        "Update check failed",
        "GitHub did not return the release list, and there is no earlier result. Check the network connection and try again.",
      );
    }
  } catch (err) {
    manualCheckResult.value = null;
    notifications.value.showError("Update check failed", err);
  } finally {
    checkingUpdate.value = false;
  }
}

async function downloadAppUpdate(): Promise<void> {
  try {
    await api?.downloadAppUpdate?.();
  } catch (error) {
    notifications.value.showError("Could not start the update", error);
  }
}

async function restartForAppUpdate(): Promise<void> {
  try {
    await api?.restartForAppUpdate?.();
  } catch (error) {
    notifications.value.showError("Could not restart for the update", error);
  }
}
const templates = reactive((Array.isArray(props.tabTemplates) ? props.tabTemplates : []).map((t) => ({ ...t })));
const cancelChoiceOpen = ref(false);
const backButton = ref<HTMLButtonElement | null>(null);
const stayButton = ref<HTMLButtonElement | null>(null);
let confirmationOpener: HTMLElement | null = null;
watch(cancelChoiceOpen, async (open) => {
  if (open) confirmationOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  await nextTick();
  if (open) stayButton.value?.focus({ preventScroll: true });
  else if (confirmationOpener?.isConnected) confirmationOpener.focus({ preventScroll: true });
});
const saveGroup = provideSettingsAutosave();
const saveLabel = computed(() => {
  const mixed = activeTab.value === "telegram";
  switch (saveGroup.status.value) {
    case "idle":
      if (
        mixed ||
        ["jira", "ssh-hosts", "ssh-keys", "credentials", "remote-access", "registry", "about"].includes(
          activePage.value,
        )
      )
        return "";
      if (mobileSession && activeTab.value === "agents") return "";
      return "Changes save automatically";
    case "pending":
    case "saving":
      return mixed ? "Saving preferences…" : "Saving…";
    case "saved":
      return mixed ? "Preferences saved" : "Saved";
    case "invalid":
    case "error":
      return "Changes not saved";
  }
});
provide("settingsForm", form);

watch(
  () => [form.theme, form.palette] as const,
  ([theme, palette]) => applyAppearance({ theme, palette }),
);
onBeforeUnmount(() => {
  navigationId++;
  window.removeEventListener("keydown", handleSettingsEscape);
  document.removeEventListener("visibilitychange", saveOnHide);
});
provide("settingsTemplates", templates);

// A second navigation gesture or an incoming dialog takes precedence over a delayed write.
let navigationId = 0;
async function navigate(action: () => void, leaving = false) {
  const id = ++navigationId;
  if (sectionEditor.value?.requestClose && !(await sectionEditor.value.requestClose())) return;
  if (id !== navigationId || nestedDialogOpen.value) return;
  const saved = await saveGroup.flush();
  if (id !== navigationId || nestedDialogOpen.value) return;
  if (saved) action();
  else if (leaving) cancelChoiceOpen.value = true;
}

const credentialTarget = ref<CredentialRow>();
async function switchTab(tabId: string, credential?: CredentialRow) {
  if (!pages.value.some((page) => page.id === tabId)) return;
  if (tabId === activePage.value) {
    navigationId++;
    return;
  }
  await navigate(() => {
    preferences.dismissSaved();
    credentialTarget.value = credential;
    activePage.value = tabId;
    collapsed.value = false;
    if (pageBody.value) pageBody.value.scrollTop = 0;
  });
}

const CREDENTIAL_CHANGE_TABS: Partial<Record<CredentialRow["system"], string>> = {
  jira: "jira",
  registry: "registry",
  telegram: "telegram",
};

async function changeCredential(row: CredentialRow) {
  const tab =
    row.system === "ssh"
      ? row.kind === "ssh-password"
        ? "ssh-hosts"
        : "ssh-keys"
      : CREDENTIAL_CHANGE_TABS[row.system];
  if (tab) {
    await switchTab(tab, row);
    return;
  }
  const provider = providerFromCredentialSystem(row.system);
  if (!provider) return;
  await navigate(() => {
    switch (provider) {
      case "azure-devops":
        app.openAzureConnectionDialog(row.ownerId);
        break;
      case "github":
        app.openGitHubConnectionDialog(row.ownerId);
        break;
      case "gitlab":
        app.openGitLabConnectionDialog(row.ownerId);
        break;
      default:
        assertNever(provider, "Unhandled connection provider");
    }
  });
}

// The runtime merges these branches per key. Send only fields edited in this window so an
// unrelated preference or a change from another client survives the autosave.
function readPreferences() {
  return {
    ...form,
    tabTemplates: templates.filter((item) => item.title || item.command),
  };
}
const preferences = useSettingsAutosave(
  readPreferences,
  async (next, previous) => {
    const patch: Record<string, unknown> = changedSettingsFields(next, previous);
    if ("externalPathOpener" in patch) {
      patch.externalPathOpener = changedSettingsFields(next.externalPathOpener, previous.externalPathOpener);
    }
    if ("tabTemplates" in patch) {
      // The runtime rebases this editor's per-template changes onto the latest
      // list; a full stale snapshot would erase rows another window just added.
      patch.tabTemplatesBase = previous.tabTemplates;
    }
    if (mobileSession && ("theme" in patch || "palette" in patch)) {
      saveMobileAppearance("theme" in patch ? next.theme : undefined, "palette" in patch ? next.palette : undefined);
      delete patch.theme;
      delete patch.palette;
    }
    if ("notifications" in patch) {
      const notifications = changedSettingsFields(next.notifications, previous.notifications);
      if (api?.isRemote) delete notifications.autoApprovePermissions;
      patch.notifications = notifications;
    }
    if ("ssh" in patch) {
      const ssh = changedSettingsFields(next.ssh, previous.ssh);
      if ("wslSshExec" in ssh && !next.ssh.wslSshExec.trim()) ssh.wslSshExec = "ssh";
      patch.ssh = ssh;
    }
    if (api?.isRemote) delete patch.isolateNewWorkspaces;
    if ("terminalFontSize" in patch) {
      delete patch.terminalFontSize;
      if (isPeerWindow()) await writeTerminalFontSize(next.terminalFontSize, true, undefined);
      else patch[api?.isRemote ? "terminalFontSizeRemote" : "terminalFontSizeLocal"] = next.terminalFontSize;
    }
    if (Object.keys(patch).length) await app.persistSettings(patch);
  },
  {
    validate(next) {
      if (!Number.isInteger(next.terminalFontSize) || next.terminalFontSize < 8 || next.terminalFontSize > 32)
        return "Enter a terminal font size from 8 to 32 px.";
      const { promptQuietMs, agentQuietMs, agentQuietFastMs, alertCooldownMs } = next.notifications;
      for (const [label, value, minimum] of [
        ["Prompt quiet", promptQuietMs, 1],
        ["Agent idle", agentQuietMs, 1],
        ["Agent idle fast", agentQuietFastMs, 1],
        ["Alert cooldown", alertCooldownMs, 0],
      ] as const) {
        if (!Number.isInteger(value) || value < minimum)
          return `Enter a whole number of at least ${minimum} ms for ${label}.`;
      }
    },
  },
);
saveGroup.register(preferences);

watch(
  () => app.payload?.appState?.settings,
  (settings) => {
    if (settings) preferences.adopt(() => Object.assign(form, formFromSettings(settings)));
  },
);
watch(
  () => app.payload?.appState?.tabTemplates,
  (saved) => {
    if (!saved) return;
    preferences.adopt(() => {
      // A just-added blank row is local until the user enters a title or a command.
      const blankRows = templates.filter((item) => !item.title && !item.command);
      templates.splice(0, templates.length, ...saved.map((item) => ({ ...item })), ...blankRows);
    });
  },
);
watch(
  () => preferences.status.value,
  (status) => {
    if (status !== "saved") return;
    preferences.adopt(() => {
      const settings = app.payload?.appState?.settings;
      if (settings) Object.assign(form, formFromSettings(settings));
      const saved = app.payload?.appState?.tabTemplates;
      if (Array.isArray(saved)) {
        const blankRows = templates.filter((item) => !item.title && !item.command);
        templates.splice(0, templates.length, ...saved.map((item) => ({ ...item })), ...blankRows);
      }
    });
  },
);
watch(
  () => form.notifications.agentHook,
  (enabled) => {
    // Turning the listener off also disarms auto-approval at the host. Reflect that immediately.
    if (!enabled) form.notifications.autoApprovePermissions = false;
  },
  { flush: "sync" },
);

async function requestCancel() {
  await navigate(() => emit("cancel"), true);
}

async function requestClose() {
  await requestCancel();
}

function handleSettingsEscape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || app.overlay !== "SettingsDialog") return;
  if (nestedDialogOpen.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (cancelChoiceOpen.value) {
    cancelChoiceOpen.value = false;
    return;
  }
  if (sectionEditor.value?.backFromEditor?.()) return;
  void requestClose();
}
function saveOnHide() {
  if (document.visibilityState === "hidden" && saveGroup.status.value === "pending") void saveGroup.flush();
}
const mainScrollArea = ref<HTMLElement | null>(null);
const keyboardViewportTop = ref(0);
let keyboardResize: ResizeObserver | undefined;
function updateKeyboardViewportTop() {
  // WKWebView pans the document to the focused input even after the host has made room for the keyboard.
  keyboardViewportTop.value = Math.max(0, window.visualViewport?.pageTop ?? window.scrollY);
}
onMounted(() => {
  const area = mainScrollArea.value;
  if (area && document.documentElement.classList.contains("native-keyboard-viewport")) {
    updateKeyboardViewportTop();
    window.visualViewport?.addEventListener("scroll", updateKeyboardViewportTop);
    window.visualViewport?.addEventListener("resize", updateKeyboardViewportTop);
    window.addEventListener("scroll", updateKeyboardViewportTop);
    // The native keyboard changes the scroll area after the WebView has already focused the field.
    keyboardResize = new ResizeObserver(() => {
      const field = document.activeElement;
      if (
        field instanceof HTMLElement &&
        area.contains(field) &&
        field.matches("input, textarea, [contenteditable=true]")
      ) {
        field.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    keyboardResize.observe(area);
  }
  window.addEventListener("keydown", handleSettingsEscape);
  document.addEventListener("visibilitychange", saveOnHide);
  if (!nestedDialogOpen.value) backButton.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  keyboardResize?.disconnect();
  window.visualViewport?.removeEventListener("scroll", updateKeyboardViewportTop);
  window.visualViewport?.removeEventListener("resize", updateKeyboardViewportTop);
  window.removeEventListener("scroll", updateKeyboardViewportTop);
});

function leaveWithoutSaving() {
  const saved = liveSettings.value;
  applyAppearance({ theme: saved.theme, palette: saved.palette, ...(mobileSession ? readMobileAppearance() : {}) });
  emit("cancel");
}
defineExpose({ requestClose });
</script>

<style scoped>
.settings-dialog {
  position: relative;
  grid-column: 1 / -1;
  grid-row: 1;
  display: grid;
  grid-template-columns: clamp(190px, var(--sidebar-width), 300px) minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface-pane);
  color: var(--text);
}
.settings-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 18px 12px 12px;
  overflow-y: auto;
  border-right: 1px solid var(--border);
  background: var(--base-fill);
}
.settings-sidebar__back {
  align-self: flex-start;
  margin: 0 0 18px;
  padding: 6px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.settings-sidebar__back:hover {
  background: rgba(var(--tint), 0.08);
  color: var(--text);
}
.settings-sidebar__title {
  margin: 0 8px 20px;
  font-size: 21px;
  line-height: 1.2;
}
.settings-sidebar__nav {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.settings-nav-group h3 {
  margin: 0 8px 4px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.settings-tab-btn {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 36px;
  padding: 7px 9px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.settings-tab-btn:hover {
  background: rgba(var(--tint), 0.07);
  color: var(--text);
}
.settings-tab-btn--active {
  box-shadow: inset 3px 0 var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--text);
  font-weight: 600;
}
.settings-tab-btn--open {
  font-weight: 600;
}
.settings-nav-chevron {
  width: 14px;
  height: 14px;
  margin-left: auto;
  fill: none;
  stroke: var(--muted);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.settings-tab-btn--open .settings-nav-chevron {
  transform: rotate(90deg);
}
.settings-subnav {
  margin: 0 0 4px 17px;
  padding-left: 8px;
  border-left: 1px solid var(--border);
}
.settings-subnav__item {
  min-height: 32px;
  padding: 6px 9px 6px 19px;
}
.settings-mobile-picker {
  display: none;
}
.settings-main {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}
.settings-main__inner {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  padding: 28px clamp(18px, 5vw, 72px) 18px;
  overflow: hidden;
}
.settings-page-header,
.settings-page-body,
.settings-save-error {
  width: min(100%, 860px);
  margin-right: auto;
  margin-left: auto;
}
.settings-page-header {
  flex: none;
  margin-bottom: 18px;
}
.settings-page-header h1 {
  margin: 4px 0;
  font-size: clamp(22px, 3vw, 30px);
  font-weight: 700;
  line-height: 1.2;
}
.settings-page-body :deep(.settings-section-heading) {
  margin: 0 0 8px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--text);
}
.automation-settings__heading {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.automation-settings p {
  margin: 0 0 10px;
  color: var(--muted);
  font-size: 13px;
}
.settings-page-body :deep(select) {
  font-family: inherit;
}
.settings-page-body :deep(label > span) {
  color: inherit;
  font-size: 13px;
  letter-spacing: normal;
  text-transform: none;
}
.settings-page-body :deep(:is(code, kbd, samp, pre, .settings-code)) {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
.settings-page-description {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 13px;
}
.settings-page-body {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: 0 4px 12px 0;
}
.settings-tab-content {
  padding-bottom: 8px;
}
.settings-tab-content--jira {
  display: grid;
  gap: 14px;
}
.settings-tab-content--jira :deep(.workspace-pane__body.workspace-pane__body--git.jira-inbox--connections-only) {
  display: block;
  height: auto;
  min-height: 0;
  overflow: visible;
  padding: 0;
}
.settings-page-heading,
.settings-save-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.settings-save-status {
  color: var(--muted);
  font-size: 12px;
}
.settings-save-error {
  margin-top: 8px;
  padding: 8px 0;
  color: var(--danger);
  font-size: 13px;
}
.settings-discard-backdrop {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.65);
}
.settings-discard-dialog {
  width: min(420px, 100%);
  padding: 18px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-elevated);
  box-shadow: 0 12px 34px #0009;
}
.settings-discard-dialog h3 {
  margin: 0 0 8px;
}
.settings-discard-dialog p {
  color: var(--muted);
}
.settings-discard-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
body.platform-darwin .settings-sidebar {
  padding-top: 40px;
}
.settings-sidebar__back,
.settings-sidebar__nav,
.settings-mobile-picker {
  -webkit-app-region: no-drag;
}
.settings-sidebar,
.settings-page-header {
  -webkit-app-region: drag;
}
@media (min-width: 769px) and (min-height: 501px) and (max-height: 780px) {
  .settings-tab-btn {
    min-height: 32px;
    padding-block: 5px;
  }
}
@media (max-width: 768px), (max-height: 500px) {
  .settings-dialog {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .settings-sidebar {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    overflow: visible;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .settings-sidebar__back {
    margin: 0;
    align-self: center;
    font-size: 13px;
  }
  .settings-sidebar__title,
  .settings-sidebar__nav {
    display: none;
  }
  .settings-mobile-picker {
    display: block;
    min-width: 0;
    width: min(45%, 220px);
  }
  .settings-main__inner {
    padding: 16px 14px 12px;
  }
  .settings-page-header {
    margin-bottom: 14px;
  }
  body.platform-win32 .settings-sidebar,
  body.platform-linux .settings-sidebar {
    padding-top: 36px;
  }
}
html.native-keyboard-viewport .settings-dialog {
  top: min(var(--settings-viewport-top, 0px), var(--strideterm-keyboard-bottom, 0px));
  margin-bottom: var(--strideterm-keyboard-bottom, 0px);
}
/* In a landscape WebView the keyboard can leave room for just a few lines.
   The heading and fields must share one scroll area for the input to stay reachable. */
html.native-keyboard-viewport .settings-main__inner {
  overflow-y: auto;
  scroll-padding-block: 12px;
}
html.native-keyboard-viewport .settings-page-body {
  flex: none;
  overflow: visible;
}
@media (pointer: coarse) {
  .settings-sidebar__back,
  .settings-mobile-picker :deep(.custom-select__button) {
    min-height: 44px;
  }
  .settings-page-body :deep(input[type="number"]),
  .settings-page-body :deep(input[type="text"]),
  .settings-page-body :deep(textarea) {
    font-size: 16px;
  }
}
</style>
